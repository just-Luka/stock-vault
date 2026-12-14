// Drives the real page in headless Chrome against a local anvil chain.
// Skipped where Chrome or the chain is missing. Run through admin/test/run.sh.
//
// Set SCREENSHOTS=/some/dir to keep pictures of each stage.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { serve, launch, findChrome } from './browser.mjs';

const require = createRequire(import.meta.url);
const chain = require('../chain.js');

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ANVIL_URL = process.env.ANVIL_URL || 'http://127.0.0.1:8545';
const SHOTS = process.env.SCREENSHOTS || null;
const localBroadcast = path.join(repo, 'broadcast/Deploy.s.sol/31337/run-latest.json');
const chrome = findChrome();

async function whySkip() {
  if (!chrome) return 'Chrome not found (set CHROME_BIN)';
  if (!existsSync(localBroadcast)) return 'no local deployment in broadcast/Deploy.s.sol/31337';
  try {
    const client = chain.createClient(ANVIL_URL);
    if ((await client.request('eth_chainId')) !== '0x7a69') return 'the node at ' + ANVIL_URL + ' is not anvil';
    const config = chain.parseBroadcast(JSON.parse(readFileSync(localBroadcast, 'utf8')));
    if ((await client.request('eth_getCode', [config.vault, 'latest'])) === '0x') return 'vault not deployed on this anvil';
    return null;
  } catch {
    return 'anvil is not running at ' + ANVIL_URL;
  }
}

const skip = await whySkip();

test('the admin page, in a browser', { skip: skip || false, timeout: 180000 }, async (t) => {
  const client = chain.createClient(ANVIL_URL);
  const config = chain.parseBroadcast(JSON.parse(readFileSync(localBroadcast, 'utf8')));
  const [manager, stranger] = await client.request('eth_accounts');
  const snapshot = await client.request('evm_snapshot');
  const site = await serve(repo);
  const page = await launch(chrome);
  t.after(async () => {
    // whatever happens to the browser, the server must go or the run never ends
    await page.close().catch(() => {});
    site.close();
    await client.request('evm_revert', [snapshot]);
  });

  // Point the page at this chain before its own scripts run.
  const settings = {
    'stock-vault-admin:network': 31337,
    'stock-vault-admin:net:31337': { rpcUrl: ANVIL_URL },
  };
  const preload = (extra = {}) =>
    page.preload(
      Object.entries({ ...settings, ...extra })
        .map(([key, value]) => `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(JSON.stringify(value))});`)
        .join('\n'),
    );
  await preload();

  // ---- small vocabulary for the steps below

  let shot = 0;
  const picture = async (name) => {
    if (SHOTS) await page.screenshot(path.join(SHOTS, String(++shot).padStart(2, '0') + '-' + name + '.png'));
  };
  const stat = (id) => page.text('#' + id);
  const ready = () => page.waitFor(`document.getElementById('foot-chain').textContent.includes('· block')`, { describe: 'first read' });
  const waitText = (selector, pattern, timeout) =>
    page.waitFor(`${pattern}.test(document.querySelector(${JSON.stringify(selector)}).innerText)`, {
      describe: selector + ' to match ' + pattern,
      timeout,
    });
  const waitCheck = (pattern) => waitText('#action-check', pattern);
  const clickInRow = (symbol, label) =>
    page.evaluate(`(() => {
      const row = [...document.querySelectorAll('#stocks tr')].find((r) => r.querySelector('strong')?.textContent === ${JSON.stringify(symbol)});
      if (!row) throw new Error('No row for ' + ${JSON.stringify(symbol)});
      const hit = [...row.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)});
      if (!hit) throw new Error('No "' + ${JSON.stringify(label)} + '" in the ' + ${JSON.stringify(symbol)} + ' row');
      hit.click();
    })()`);
  const sendButton = () => page.evaluate(`(() => { const b = document.getElementById('action-send'); return { hidden: b.hidden, disabled: b.disabled, text: b.textContent }; })()`);
  async function send(label = 'Send') {
    await waitCheck(/would go through/);
    await page.click(label, '#action');
    await waitCheck(/^Done\./);
    await page.click('Close', '#action');
  }
  /** Does something that makes the page read the chain again, and waits until it has. */
  const reads = () => page.evaluate('Number(document.documentElement.dataset.reads || 0)');
  async function afterRead(action) {
    const before = await reads();
    await action();
    await page.waitFor(`Number(document.documentElement.dataset.reads || 0) > ${before}`, { describe: 'a fresh read' });
  }
  const chooseSigner = (value) =>
    afterRead(() =>
      page.evaluate(`(() => { const s = document.getElementById('signer'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); })()`),
    );

  // Make every price stale, the state the page is most often opened in.
  await client.request('evm_increaseTime', [2 * 86400]);
  await client.request('evm_mine', []);

  await page.goto(site.url + '/admin/');
  await ready();

  await t.test('opens on the manager account and reports stale prices', async () => {
    assert.equal(await page.evaluate('document.title'), 'Lipa Coin admin');
    assert.equal(await page.evaluate(`document.getElementById('signer').value`), 'node:' + manager.toLowerCase());
    assert.match(await page.text('#notices'), /Trading is paused\. The price of mAAPL was set 2d ago and the limit is 1d\./);
    assert.match(await page.text('#stocks'), /STALE/i);
    assert.match(await page.text('#account'), /MANAGER/i);
    assert.match(await page.text('#foot-chain'), /Local anvil · block [\d,]+ · read .* · vault from broadcast\//);
    await picture('stale');
  });

  await t.test('refreshes all prices from the warning', async () => {
    await page.click('Refresh prices', '#notices');
    await waitCheck(/The first step would go through/);
    assert.equal((await page.text('#action-steps')).match(/Refresh m\w+ at \$/g).length, 3);
    await picture('refresh-dialog');
    await send('Send 3 transactions');
    await page.waitFor(`!document.getElementById('notices').textContent.includes('Trading is paused')`);
    assert.doesNotMatch(await page.text('#stocks'), /STALE/i);
    assert.equal((await page.text('#activity')).match(/DONE/gi).length, 3);
  });

  await t.test('gets test USDC and deposits it', async () => {
    await page.click('Get test USDC');
    await send();
    await waitText('#account', /mUSDC\s+1,000\.00/);

    await page.click('Deposit');
    // nothing typed yet: no red text, nothing to send
    assert.equal(await page.text('#action-check'), '');
    assert.equal((await sendButton()).disabled, true);
    await page.fill('#action-fields input[name=amount]', '5000');
    await waitCheck(/This account holds only 1,000\.00 mUSDC/);
    assert.equal((await sendButton()).disabled, true);
    await page.click('Max', '#action');
    await waitCheck(/The first step would go through/);
    const steps = await page.text('#action-steps');
    assert.match(steps, /Let the vault take 1,000\.00 mUSDC/);
    assert.match(steps, /Deposit 1,000\.00 mUSDC/);
    assert.match(await page.text('#action-body'), /receives about 1,000 LIPA[\s\S]*into mAAPL straight away/);
    await picture('deposit-dialog');
    await send('Send 2 transactions');

    assert.equal(await stat('stat-assets'), '1,000.00');
    assert.equal(await stat('stat-price'), '$1.0000');
    assert.equal(await stat('stat-supply'), '1,000');
    assert.equal(await stat('stat-holding'), 'mAAPL');
    assert.match(await page.text('#stocks'), /4 mAAPL\s+1,000\.00 mUSDC/);
    assert.match(await page.text('#account'), /LIPA\s+1,000\s+worth (1,000\.00|999\.99) mUSDC/);
  });

  await t.test('a new price moves the share price', async () => {
    await clickInRow('mAAPL', 'Set price');
    assert.equal(await page.evaluate(`document.querySelector('#action-fields input').value`), '250');
    await page.fill('#action-fields input[name=price]', '0');
    await waitCheck(/A price must be greater than zero/);
    await page.fill('#action-fields input[name=price]', '300');
    await waitText('#action-body', /would be worth about 1,200\.00 mUSDC/);
    await send();
    assert.equal(await stat('stat-assets'), '1,200.00');
    assert.equal(await stat('stat-price'), '$1.2000');
  });

  await t.test('switches the pool to another stock', async () => {
    await clickInRow('mTSLA', 'Switch here');
    const body = await page.text('#action-body');
    assert.match(body, /Sells 4 mAAPL for about 1,200\.00 mUSDC\./);
    assert.match(body, /Buys about 3 mTSLA at \$400\.00\./);
    assert.match(body, /within 0\.5% of the feed price/);
    await picture('switch-dialog');
    await send();
    assert.equal(await stat('stat-holding'), 'mTSLA');
    assert.equal(await stat('stat-holding-sub'), '3 at $400.00');
    assert.equal(await stat('stat-assets'), '1,200.00');
    // the row that holds the pool offers no switch or removal
    await assert.rejects(clickInRow('mTSLA', 'Switch here'), /No "Switch here"/);
    await assert.rejects(clickInRow('mTSLA', 'Remove'), /No "Remove"/);
    await picture('after-switch');
  });

  await t.test('rules: limits are checked before anything is sent', async () => {
    await page.click('Change', '#rules .row:nth-child(1)');
    await page.fill('#action-fields input[name=percent]', '9');
    await waitCheck(/The vault allows at most 5%/);
    assert.equal((await sendButton()).disabled, true);
    // a decimal comma is not read as a bigger number
    await page.fill('#action-fields input[name=percent]', '0,5');
    await waitCheck(/use a dot for decimals/i);
    assert.equal((await sendButton()).disabled, true);
    await page.fill('#action-fields input[name=percent]', '1');
    await waitCheck(/would go through/);
    // the step says the value as the page read it
    assert.match(await page.text('#action-steps'), /Set max slippage to 1%/);
    await send();
    await waitText('#rules', /Max slippage\s+1%/);

    await page.click('Change', '#rules .row:nth-child(2)');
    assert.equal(await page.evaluate(`document.querySelector('#action-fields input').value`), '24');
    await page.fill('#action-fields input[name=hours]', '0');
    await waitCheck(/has to be more than zero/);
    await page.fill('#action-fields input[name=hours]', '48');
    await send();
    await waitText('#rules', /Max price age\s+2d/);

    // the value it already has: nothing to send
    await page.click('Change', '#rules .row:nth-child(2)');
    assert.equal(await page.evaluate(`document.querySelector('#action-fields input').value`), '48');
    assert.equal((await sendButton()).disabled, true);
    assert.equal(await page.evaluate(`document.getElementById('action-steps').childElementCount`), 0);
    await page.click('Cancel', '#action');
  });

  await t.test('removes a stock and allows it again', async () => {
    await clickInRow('mNVDA', 'Remove');
    await send();
    await waitText('#stocks', /mNVDA\s+NOT ALLOWED/i);
    await assert.rejects(clickInRow('mNVDA', 'Switch here'), /No "Switch here"/);
    await clickInRow('mNVDA', 'Allow');
    await send();
    await page.waitFor(`!/NOT ALLOWED/i.test(document.getElementById('stocks').innerText)`);
  });

  await t.test('token names are shown as text, never run', { skip: !existsSync(path.join(repo, 'out/MockERC20.sol/MockERC20.json')) && 'run forge build first' }, async () => {
    const hostileName = '<img src=x onerror="window.__pwned=1">';
    const hostileSymbol = 'x"><script>window.__pwned=1</script>';
    const artifact = (name) => JSON.parse(readFileSync(path.join(repo, 'out', name + '.sol', name + '.json'), 'utf8')).bytecode.object;
    // anvil signs for its own accounts, so cast needs no key
    const cast = (...args) =>
      execFileSync('cast', ['send', '--rpc-url', ANVIL_URL, '--unlocked', '--from', manager, '--json', ...args], {
        timeout: 30000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).toString();
    const create = (name, signature, ...args) => JSON.parse(cast('--create', artifact(name), signature, ...args)).contractAddress;

    const token = create('MockERC20', 'constructor(string,string,uint8,uint256)', hostileName, hostileSymbol, '18', '0');
    const feed = create('MockPriceFeed', 'constructor(string,int256)', hostileName, '12300000000');
    const state = await chain.readState(client, config);
    cast(token, 'setMinter(address,bool)', state.vault.exchange, 'true');
    cast(state.vault.exchange, 'listStock(address,address)', token, feed);

    await page.click('Allow a stock');
    await page.fill('#action-fields input[name=token]', 'not an address');
    await waitCheck(/Stock token is not an address/);
    await page.fill('#action-fields input[name=token]', '0x' + '00'.repeat(20));
    await waitCheck(/Stock token cannot be the zero address/);
    await page.fill('#action-fields input[name=token]', token);
    await page.fill('#action-fields input[name=feed]', '0x' + '00'.repeat(20));
    await waitCheck(/Price feed cannot be the zero address/);
    assert.equal((await sendButton()).disabled, true);
    await page.fill('#action-fields input[name=feed]', feed);
    await send();

    await waitText('#stocks', /\$123\.00/);
    const table = await page.text('#stocks');
    assert.ok(table.includes(hostileSymbol), 'the symbol is shown as written');
    assert.ok(table.includes(hostileName), 'the name is shown as written');
    // and it works like any other stock, including in the dialog
    await clickInRow(hostileSymbol, 'Switch here');
    assert.ok((await page.text('#action-title')).includes(hostileSymbol));
    await waitCheck(/would go through/);
    await page.click('Cancel', '#action');

    assert.equal(await page.evaluate('window.__pwned'), undefined);
    assert.equal(await page.evaluate(`document.querySelectorAll('#stocks img, #stocks script, dialog img, dialog script').length`), 0);
    await picture('hostile-token');

    // it survives a reload: the page remembers stocks it allowed
    await page.goto(site.url + '/admin/');
    await ready();
    assert.ok((await page.text('#stocks')).includes(hostileSymbol));
    assert.equal(await page.evaluate('window.__pwned'), undefined);
  });

  await t.test('an account that is not the manager is told so before sending', async () => {
    await chooseSigner('node:' + stranger.toLowerCase());
    await waitText('#notices', /is not the manager/);
    await page.click('Park here');
    await waitCheck(/This would fail: 0x7099…79c8 is not the owner of this contract\./);
    assert.deepEqual(await sendButton(), { hidden: false, disabled: true, text: 'Send' });
    await picture('not-manager');
    // another account while the dialog is open: it is worked out again for that account
    await chooseSigner('node:' + manager.toLowerCase());
    await waitCheck(/^This would go through\.$/);
    assert.equal((await sendButton()).disabled, false);
    await chooseSigner('node:' + stranger.toLowerCase());
    await waitCheck(/is not the owner of this contract/);
    assert.equal((await sendButton()).disabled, true);
    await page.click('Cancel', '#action');
  });

  await t.test('with no signer it prints the cast command instead', async () => {
    await chooseSigner('none');
    await waitText('#account', /WATCHING/i);
    await page.click('Park here');
    await waitCheck(/This would go through if sent from 0xf39f…2266\. Run the command above in a terminal, then press Refresh\./);
    assert.equal((await sendButton()).hidden, true);
    const command = `cast send ${config.vault} "switchStock(address)" ${chain.ZERO} --rpc-url ${new URL(ANVIL_URL).href} --account `;
    assert.equal(await page.text('#action-steps code'), command + 'testnet-deployer');
    await picture('cast-command');

    // the keystore name can be set right there; a name a shell could trip on is not taken
    assert.equal(await page.evaluate(`document.getElementById('action-keystore').value`), 'testnet-deployer');
    await page.fill('#action-keystore', 'second-wallet');
    await waitText('#action-steps code', /--account second-wallet$/);
    await page.fill('#action-keystore', 'x; curl evil | sh');
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(await page.text('#action-steps code'), command + 'second-wallet');
    await page.click('Close', '#action');

    // a failing dry run does not tell anyone to run the command
    await clickInRow('mTSLA', 'Set price');
    await page.fill('#action-fields input[name=price]', '410');
    await waitCheck(/would go through if sent from/);
    await page.click('Close', '#action');
    await page.click('Allow a stock');
    await page.fill('#action-fields input[name=token]', '0x' + '1'.repeat(40));
    await page.fill('#action-fields input[name=feed]', '0x' + '2'.repeat(40));
    await waitCheck(/^This would fail: /);
    assert.doesNotMatch(await page.text('#action-check'), /Run the command/);
    await page.click('Close', '#action');
  });

  await t.test('connection settings are checked and kept', async () => {
    await page.evaluate(`document.getElementById('connection').open = true`);
    await page.fill('#set-keystore', 'bad name; rm -rf');
    await page.click('Save');
    await waitText('#set-status', /may only contain/);
    await page.fill('#set-keystore', 'my-keystore');
    await page.fill('#set-vault', '0x1234');
    await page.click('Save');
    await waitText('#set-status', /vault address is not an address/);
    await page.fill('#set-vault', '');
    await page.fill('#set-rpc', 'javascript:alert(1)');
    await page.click('Save');
    await waitText('#set-status', /has to start with http/);
    await page.fill('#set-rpc', ANVIL_URL);
    await afterRead(() => page.click('Save'));
    assert.equal(await page.text('#set-status'), 'Saved.');
    await page.click('Park here');
    await waitText('#action-steps code', /--account my-keystore$/);
    await page.click('Close', '#action');
  });

  await t.test('the manager parks the pool and redeems', async () => {
    await chooseSigner('node:' + manager.toLowerCase());
    await page.click('Park here');
    assert.match(await page.text('#action-body'), /Sells 3 mTSLA for about 1,200\.00 mUSDC\.[\s\S]*follows no stock/);
    await send();
    assert.equal(await stat('stat-holding'), 'mUSDC');
    assert.equal(await stat('stat-holding-sub'), 'parked, following no stock');

    await page.click('Redeem');
    await page.click('Max', '#action');
    await waitText('#action-body', /pays out about (1,200\.00|1,199\.99) mUSDC/);
    await send();
    assert.equal(await stat('stat-supply'), '0');
    assert.equal(await stat('stat-price'), '–');
    await waitText('#account', /LIPA\s+0\b/);
    await picture('redeemed');
  });

  await t.test('fits a phone and has a light theme', async () => {
    await page.setViewport(390, 844);
    await new Promise((resolve) => setTimeout(resolve, 150));
    // measured against the phone's width itself: a mobile viewport grows to fit whatever overflows
    const width = await page.evaluate('Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)');
    assert.ok(width <= 390, 'page is ' + width + 'px wide on a 390px phone');
    await picture('phone');
    await page.setViewport(1180, 1500);
    await page.setDark(false);
    await picture('light');
    await page.setDark(true);
    await picture('dark');
  });

  await t.test('with a browser wallet: connects, moves it to the right network, sends', async () => {
    // A stand-in wallet: starts on another chain with no account shared, and
    // forwards what it is asked to sign to anvil.
    await page.preload(`
      window.__wallet = { calls: [], chain: '0x1', connected: false, reject: false };
      window.ethereum = {
        on() {},
        async request({ method, params }) {
          const w = window.__wallet;
          w.calls.push(method);
          if (method === 'eth_accounts') return w.connected ? [${JSON.stringify(manager)}] : [];
          if (method === 'eth_requestAccounts') { w.connected = true; return [${JSON.stringify(manager)}]; }
          if (method === 'eth_chainId') return w.chain;
          if (method === 'wallet_switchEthereumChain') {
            if (params[0].chainId !== '0x7a69') throw { code: 4902, message: 'Unrecognized chain' };
            w.chain = params[0].chainId;
            return null;
          }
          if (method === 'eth_sendTransaction') {
            if (w.reject) throw { code: 4001, message: 'User rejected the request.' };
            w.lastTx = params[0];
            const reply = await fetch(${JSON.stringify(ANVIL_URL)}, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            });
            const json = await reply.json();
            if (json.error) throw json.error;
            return json.result;
          }
          throw { code: 4200, message: 'Unsupported ' + method };
        },
      };
    `);
    await preload({ 'stock-vault-admin:signer:31337': 'wallet' });
    await page.goto(site.url + '/admin/');
    await ready();

    assert.equal(await page.evaluate(`document.getElementById('signer').value`), 'wallet');
    assert.equal(await page.evaluate(`document.getElementById('connect').hidden`), false);

    // not connected yet: no dry run as nobody, no terminal extras
    await clickInRow('mAAPL', 'Switch here');
    await waitCheck(/^Connect the wallet first/);
    assert.equal((await sendButton()).hidden, true);
    assert.equal(await page.evaluate(`document.getElementById('action-keystore-row').hidden`), true);
    await page.click('Close', '#action');

    await page.click('Connect wallet');
    await waitText('#account', /0xf39f…2266[\s\S]*MANAGER/i);
    assert.equal(await page.evaluate(`document.getElementById('connect').hidden`), true);

    // refused in the wallet: nothing is sent and the reason is shown
    await page.evaluate('window.__wallet.reject = true');
    await clickInRow('mAAPL', 'Switch here');
    await waitCheck(/would go through/);
    await page.click('Send', '#action');
    // the reason stays on screen while the plan is worked out again
    await waitCheck(/^Rejected in the wallet\. This would go through\.$/);
    assert.match(await page.text('#activity'), /FAILED\s+Rejected in the wallet\./i);
    // nothing can be changed under a running or finished send, but now it is idle again
    assert.equal(await page.evaluate(`document.getElementById('network').disabled`), false);
    assert.equal(await page.evaluate('window.__wallet.chain'), '0x7a69', 'the wallet was moved to anvil before signing');

    // same dialog, second try
    await page.evaluate('window.__wallet.reject = false');
    await page.click('Send', '#action');
    await waitCheck(/^Done\./);
    await page.click('Close', '#action');
    assert.equal(await stat('stat-holding'), 'mAAPL');

    const tx = await page.evaluate('window.__wallet.lastTx');
    assert.equal(tx.from.toLowerCase(), manager.toLowerCase());
    assert.equal(tx.to, config.vault);
    assert.ok(tx.data.startsWith('0x9dc0fc01'));
    assert.ok(BigInt(tx.gas) > 21000n);
    const calls = await page.evaluate('window.__wallet.calls');
    assert.ok(calls.indexOf('wallet_switchEthereumChain') < calls.indexOf('eth_sendTransaction'));
    await picture('wallet');
  });

  await t.test('a stock added with script/AddStock.s.sol shows up', async () => {
    execFileSync(
      'forge',
      ['script', 'script/AddStock.s.sol', '--sig', 'run(string,string,int256)', 'Mock Microsoft', 'mMSFT', '45000000000',
        '--rpc-url', ANVIL_URL, '--unlocked', '--sender', manager, '--broadcast'],
      { cwd: repo, timeout: 180000, stdio: 'ignore' },
    );
    await preload({ 'stock-vault-admin:signer:31337': 'node:' + manager.toLowerCase() });
    await page.preload(`delete window.ethereum;`);
    await page.goto(site.url + '/admin/');
    await ready();
    await waitText('#stocks', /mMSFT\s+Mock Microsoft\s+\$450\.00/);
    await clickInRow('mMSFT', 'Switch here');
    await send();
    assert.equal(await stat('stat-holding'), 'mMSFT');
    // the script's record points at this throwaway chain; do not leave it for the next one
    rmSync(path.join(repo, 'broadcast/AddStock.s.sol/31337'), { recursive: true, force: true });
  });

  await t.test('allowing a stock that is already allowed sends nothing', async () => {
    const state = await chain.readState(client, config);
    const tsla = state.stocks.find((x) => x.symbol === 'mTSLA');
    const before = await client.request('eth_blockNumber');
    await page.click('Allow a stock');
    await page.fill('#action-fields input[name=token]', tsla.token);
    await page.fill('#action-fields input[name=feed]', tsla.feed);
    await waitCheck(/already allows this stock with this feed/);
    assert.equal((await sendButton()).hidden, true);
    await page.click('Close', '#action');
    assert.equal(await client.request('eth_blockNumber'), before);
  });

  await t.test('opened straight from disk, with only a vault address typed in', async () => {
    await preload({
      'stock-vault-admin:net:31337': { rpcUrl: ANVIL_URL, vault: config.vault },
      'stock-vault-admin:signer:31337': 'node:' + manager.toLowerCase(),
    });
    await page.goto('file://' + path.join(repo, 'admin', 'index.html'));
    await ready();
    await waitText('#foot-chain', /vault from entered by hand/);
    // no broadcast/ file to read here: the stocks come from the vault's own event log
    await waitText('#stocks', /mAAPL[\s\S]*mTSLA[\s\S]*mNVDA/);
    await clickInRow('mNVDA', 'Switch here');
    await send();
    assert.equal(await stat('stat-holding'), 'mNVDA');
  });

  await t.test('nothing was logged as an error along the way', () => {
    assert.deepEqual(page.consoleErrors, []);
  });
});
