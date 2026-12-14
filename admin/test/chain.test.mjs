// Tests for admin/chain.js. No dependencies: Node's own test runner and fetch.
//
//   node --test admin/test/
//
// The on-chain part needs a local anvil with the prototype deployed
// (see admin/test/run.sh). Without one those tests are skipped.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const chain = require('../chain.js');

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ANVIL_URL = process.env.ANVIL_URL || 'http://127.0.0.1:8545';

function castAvailable() {
  try {
    execFileSync('cast', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ pure

test('selectors match cast sig', { skip: !castAvailable() && 'cast not installed' }, () => {
  for (const [signature, selector] of Object.entries(chain.SELECTORS)) {
    const expected = execFileSync('cast', ['sig', signature], { timeout: 10000 }).toString().trim();
    assert.equal(selector, expected, signature);
  }
});

test('error selectors match cast sig', { skip: !castAvailable() && 'cast not installed' }, () => {
  for (const [selector, error] of Object.entries(chain.ERRORS)) {
    const name = error.name === 'InvalidFeedPrice' ? 'InvalidPrice' : error.name;
    const signature = `${name}(${error.types.join(',')})`;
    const expected = execFileSync('cast', ['sig', signature], { timeout: 10000 }).toString().trim();
    assert.equal(selector, expected, signature);
  }
});

test('encodeCall encodes addresses and numbers', () => {
  const stock = '0xBa0C44028fc238A9caB2bd88a414C2267659Df4e';
  assert.equal(
    chain.encodeCall('switchStock(address)', [stock]),
    '0x9dc0fc01000000000000000000000000ba0c44028fc238a9cab2bd88a414c2267659df4e',
  );
  assert.equal(chain.encodeCall('setMaxSlippageBps(uint256)', [50n]), '0x25fc1b3d' + '32'.padStart(64, '0'));
  assert.equal(chain.encodeCall('acceptOwnership()', []), '0x79ba5097');
});

test('encodeCall rejects bad input', () => {
  assert.throws(() => chain.encodeCall('switchStock(address)', ['0x1234']), /Not an address/);
  assert.throws(() => chain.encodeCall('switchStock(address)', ['$(rm -rf ~)']), /Not an address/);
  assert.throws(() => chain.encodeCall('setPrice(int256)', [-1n]), /out of range/);
  assert.throws(() => chain.encodeCall('setPrice(int256)', ['1; ls']), SyntaxError);
  assert.throws(() => chain.encodeCall('selfdestruct()', []), /Unknown function/);
  assert.throws(() => chain.encodeCall('switchStock(address)', []), /Wrong number/);
});

test('aggregate3 encoding and decoding match cast', { skip: !castAvailable() && 'cast not installed' }, () => {
  const a = '0x1565287cbcb2fdcf55b3ee91b8c509a3b4bb5f50';
  const b = '0xba0c44028fc238a9cab2bd88a414c2267659df4e';
  const calls = [
    { to: a, data: '0x01e1d114' },
    { to: b, data: chain.encodeCall('balanceOf(address)', [a]) },
    { to: b, data: '0x' },
  ];
  const expected = execFileSync('cast', [
    'calldata',
    'aggregate3((address,bool,bytes)[])',
    '[' + calls.map((c) => `(${c.to},true,${c.data})`).join(',') + ']',
  ]).toString().trim();
  assert.equal(chain.encodeAggregate3(calls), expected);

  const stale = '0xeb1fe96e' + b.slice(2).padStart(64, '0') + '5'.padStart(64, '0');
  const reply = execFileSync('cast', [
    'abi-encode',
    'f((bool,bytes)[])',
    `[(true,0x${'7'.padStart(64, '0')}),(false,${stale}),(true,0x)]`,
  ]).toString().trim();
  assert.deepEqual(chain.decodeAggregate3(reply), [
    { success: true, data: '0x' + '7'.padStart(64, '0') },
    { success: false, data: stale },
    { success: true, data: '0x' },
  ]);
  assert.throws(() => chain.decodeAggregate3('0x'), /Unexpected reply/);
  assert.throws(() => chain.decodeAggregate3(reply.slice(0, -64)), /Unexpected reply/);
});

test('parseUnits and formatUnits', () => {
  assert.equal(chain.parseUnits('1,234.5', 6), 1234500000n);
  assert.equal(chain.parseUnits('.5', 6), 500000n);
  assert.equal(chain.parseUnits('250', 8), 25000000000n);
  assert.throws(() => chain.parseUnits('1.1234567', 6), /At most 6/);
  assert.throws(() => chain.parseUnits('abc', 6), /Enter a number/);
  assert.throws(() => chain.parseUnits('-5', 6), /Enter a number/);
  assert.throws(() => chain.parseUnits('', 6), /Enter a number/);
  assert.throws(() => chain.parseUnits('1e9', 6), /Enter a number/);
  // a decimal comma is refused, not read as ten times the amount
  for (const text of ['0,5', '250,50', '1,5', '1,23', ',5', '1,2345']) assert.throws(() => chain.parseUnits(text, 6), /Use a dot for decimals/, text);
  assert.equal(chain.parseUnits('1,234,567', 0), 1234567n);

  assert.equal(chain.formatUnits(1234500000n, 6), '1,234.5');
  assert.equal(chain.formatUnits(1234500000n, 6, { minFraction: 2 }), '1,234.50');
  assert.equal(chain.formatUnits(1n, 6, { maxFraction: 6 }), '0.000001');
  assert.equal(chain.formatUnits(0n, 18), '0');
  assert.equal(chain.formatUnits(25000000000n, 8, { minFraction: 2, maxFraction: 2 }), '250.00');
  // cut by default, rounded on request
  assert.equal(chain.formatUnits(1_199_999n, 6, { maxFraction: 4 }), '1.1999');
  assert.equal(chain.formatUnits(1_199_999n, 6, { maxFraction: 4, minFraction: 4, round: true }), '1.2000');
  assert.equal(chain.formatUnits(999_999n, 6, { maxFraction: 2, round: true }), '1');
  assert.equal(chain.formatUnits(-1_500_000n, 6, { maxFraction: 0, round: true }), '-2');
});

test('formatDuration', () => {
  assert.equal(chain.formatDuration(42), '42s');
  assert.equal(chain.formatDuration(3600), '1h');
  assert.equal(chain.formatDuration(93784), '1d 2h');
  assert.equal(chain.formatDuration(86400 * 6 + 120), '6d 2m');
  assert.equal(chain.formatDuration(90), '1m 30s');
  assert.equal(chain.formatDuration(3599), '59m 59s');
});

test('stock and USDC conversions match the vault', () => {
  // 4 mAAPL at $250 = 1,000 USDC
  assert.equal(chain.stockToUsdc(4n * 10n ** 18n, 250n * 10n ** 8n, 18, 8, 6), 1000n * 10n ** 6n);
  assert.equal(chain.usdcToStock(1000n * 10n ** 6n, 250n * 10n ** 8n, 18, 8, 6), 4n * 10n ** 18n);
});

test('castCommand quotes what a shell would act on', () => {
  const tx = chain.step('Switch', '0x1565287cBcb2fdcf55B3Ee91B8c509a3B4BB5F50', 'switchStock(address)', [
    '0xBa0C44028fc238A9caB2bd88a414C2267659Df4e',
  ]);
  assert.equal(
    chain.castCommand(tx, { rpcUrl: 'https://sepolia.base.org', account: 'testnet-deployer' }),
    'cast send 0x1565287cbcb2fdcf55b3ee91b8c509a3b4bb5f50 "switchStock(address)" ' +
      '0xba0c44028fc238a9cab2bd88a414c2267659df4e --rpc-url https://sepolia.base.org --account testnet-deployer',
  );
  const hostile = chain.castCommand(tx, { rpcUrl: 'http://x/$(id)', account: "a'; rm -rf ~ #" });
  assert.ok(hostile.includes("--rpc-url 'http://x/$(id)'"));
  assert.ok(hostile.includes(`--account 'a'\\''; rm -rf ~ #'`));
  assert.throws(() => chain.step('x', 'not-an-address', 'acceptOwnership()', []), /Not an address/);
  // numbers are stored in one canonical spelling
  assert.deepEqual(chain.step('x', tx.to, 'setMaxSlippageBps(uint256)', [' 0x32 ']).args, ['50']);
});

test('explainError reads custom errors', () => {
  const stale =
    '0xeb1fe96e000000000000000000000000ba0c44028fc238a9cab2bd88a414c2267659df4e' + '5'.padStart(64, '0');
  assert.equal(
    chain.explainError({ code: 3, data: stale }, () => 'mAAPL'),
    'The price of mAAPL is stale. Refresh it first.',
  );
  // wallets nest the node's error
  assert.match(chain.explainError({ code: -32603, data: { originalError: { data: stale } } }), /is stale/);
  assert.equal(chain.explainError({ data: '0xeddb0f12' }), 'The pool is already there.');
  assert.equal(chain.explainError({ code: 4001, message: 'User rejected' }), 'Rejected in the wallet.');
  assert.equal(chain.explainError({ data: '0xdeadbeef' }), 'The transaction would revert (0xdeadbeef).');
  assert.equal(chain.explainError(new Error('boom')), 'boom');
  // revert data cut short, or nothing sensible at all: still a sentence, never a throw
  assert.equal(chain.explainError({ data: stale.slice(0, 10) }), 'The transaction would revert.');
  for (const odd of [null, undefined, 'text', 7, {}, { data: 12 }, { data: { data: {} } }, { data: stale.slice(0, 30) }]) assert.equal(typeof chain.explainError(odd), 'string');
});

test('decodeString refuses replies that do not add up', () => {
  const word = (n) => n.toString(16).padStart(64, '0');
  const text = (value) => Buffer.from(value, 'utf8').toString('hex').padEnd(Math.ceil(value.length / 32) * 64, '0');
  assert.equal(chain.decodeString('0x' + word(32) + word(5) + text('mAAPL')), 'mAAPL');
  assert.throws(() => chain.decodeString('0x' + word(32) + word(500) + text('mAAPL')), /Unexpected reply/);
  assert.throws(() => chain.decodeString('0x' + word(3200) + word(5) + text('mAAPL')), /Unexpected reply/);
  assert.throws(() => chain.decodeString('0x' + word(2n ** 255n) + word(5) + text('mAAPL')), /Unexpected reply/);
  // a very long name is cut, not put on the page whole
  const long = 'a'.repeat(1000);
  assert.equal(chain.decodeString('0x' + word(32) + word(1000) + text(long)).length, 256);
});

test('broadcast files of any shape are read without throwing', () => {
  for (const junk of [null, 7, 'text', [], {}, { transactions: 'no' }, { transactions: [null, 3, 'x', {}, { arguments: 'no' }, { function: 'allowStock(address,address)', arguments: null }] }]) {
    assert.equal(chain.parseBroadcast(junk), null);
    assert.deepEqual(chain.parseAllowedStocks(junk, '0x' + '11'.repeat(20)), []);
  }
  assert.deepEqual(chain.mergeStocks('no', null, [null, { token: 'x' }, { token: '0x' + '00'.repeat(20), feed: '0x' + '22'.repeat(20) }]), []);
});

test('waitForReceipt keeps asking through failed polls and says when it does not know', async () => {
  let asked = 0;
  const flaky = {
    async request() {
      asked++;
      if (asked < 3) throw new Error('network down');
      return asked < 4 ? null : { status: '0x1', blockNumber: '0x5' };
    },
  };
  assert.equal((await chain.waitForReceipt(flaky, '0xabc', { intervalMs: 1 })).ok, true);
  assert.equal(asked, 4);

  const silent = { request: async () => null };
  await assert.rejects(chain.waitForReceipt(silent, '0xabc', { intervalMs: 1, timeoutMs: 20 }), (error) => error.code === 'UNCONFIRMED');
});

test('parseBroadcast finds the Base Sepolia deployment the page falls back to', () => {
  const file = path.join(repo, 'broadcast/Deploy.s.sol/84532/run-latest.json');
  const parsed = chain.parseBroadcast(JSON.parse(readFileSync(file, 'utf8')));
  // If this fails after a redeploy, update NETWORKS[84532].deployment in admin/chain.js.
  assert.deepEqual(parsed, chain.NETWORKS[84532].deployment);
  assert.equal(chain.parseBroadcast({ transactions: [] }), null);
  assert.equal(chain.parseBroadcast(null), null);
});

test('parseAllowedStocks reads what script/AddStock.s.sol leaves behind', () => {
  const vault = '0x1565287cBcb2fdcf55B3Ee91B8c509a3B4BB5F50';
  const token = '0x' + 'Ab'.repeat(20);
  const feed = '0x' + 'cd'.repeat(20);
  const run = {
    transactions: [
      { transactionType: 'CREATE', contractName: 'MockERC20', contractAddress: token },
      { transactionType: 'CALL', function: 'listStock(address,address)', contractAddress: '0x' + '11'.repeat(20), arguments: [token, feed] },
      { transactionType: 'CALL', function: 'allowStock(address,address)', contractAddress: vault.toLowerCase(), arguments: [token, feed] },
      // another vault's allowlist is not ours
      { transactionType: 'CALL', function: 'allowStock(address,address)', contractAddress: '0x' + '22'.repeat(20), arguments: [feed, token] },
      { transactionType: 'CALL', function: 'allowStock(address,address)', contractAddress: vault, arguments: ['<script>', feed] },
    ],
  };
  assert.deepEqual(chain.parseAllowedStocks(run, vault), [{ token: token.toLowerCase(), feed }]);
  assert.deepEqual(chain.parseAllowedStocks(null, vault), []);
});

test('mergeStocks keeps the first mention of a token', () => {
  const a = '0x' + 'a'.repeat(40);
  const f1 = '0x' + '1'.repeat(40);
  const f2 = '0x' + '2'.repeat(40);
  assert.deepEqual(chain.mergeStocks([{ token: a, feed: f1 }], [{ token: a.toUpperCase().replace('0X', '0x'), feed: f2 }, { token: 'junk' }]), [
    { token: a, feed: f1 },
  ]);
});

// ------------------------------------------------------------- live read

// Reads the real deployment, through Multicall3. Opt in by naming an RPC:
//   BASE_SEPOLIA_RPC_URL=https://sepolia.base.org node --test admin/test/*.test.mjs
test('reads the Base Sepolia deployment in two requests', { skip: !process.env.BASE_SEPOLIA_RPC_URL && 'BASE_SEPOLIA_RPC_URL not set' }, async () => {
  let posts = 0;
  const counting = (...args) => {
    posts++;
    return fetch(...args);
  };
  const client = chain.createClient(process.env.BASE_SEPOLIA_RPC_URL, counting);
  const net = chain.NETWORKS[84532];
  assert.equal(await client.hasMulticall(), true);
  posts = 0;

  const state = await chain.readState(client, net.deployment);
  assert.equal(posts, 2);
  assert.equal(state.chainId, 84532);
  assert.equal(state.vault.name, 'Lipa Coin');
  assert.equal(state.usdc.symbol, 'mUSDC');
  assert.deepEqual(state.stocks.map((s) => s.symbol), ['mAAPL', 'mTSLA', 'mNVDA']);
  assert.ok(state.stocks.every((s) => s.allowed && s.listed && s.price > 0n));
  assert.ok(state.block.number > 0 && state.block.timestamp > 0);
  // A stale price makes the vault refuse to value itself; the page must still show something.
  assert.equal(state.vault.blocked, state.vault.totalAssets === null);
  if (state.vault.blocked) assert.match(chain.explainError(state.vault.blockedReason, () => 'the stock'), /is stale/);

  const withAccount = await chain.readState(client, net.deployment, state.vault.owner);
  assert.equal(withAccount.account.isOwner, true);
  assert.ok(withAccount.account.eth >= 0n);
});

// -------------------------------------------------------------- on chain

const localBroadcast = path.join(repo, 'broadcast/Deploy.s.sol/31337/run-latest.json');

async function anvilReady() {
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

const skipChain = await anvilReady();

test('against anvil', { skip: skipChain || false }, async (t) => {
  const client = chain.createClient(ANVIL_URL);
  const config = chain.parseBroadcast(JSON.parse(readFileSync(localBroadcast, 'utf8')));
  const [manager, user] = await client.request('eth_accounts');
  const signer = { request: (method, params) => client.request(method, params) };

  // Leave the chain as it was found, so the page can be tried on it afterwards.
  const snapshot = await client.request('evm_snapshot');
  t.after(() => client.request('evm_revert', [snapshot]));

  async function send(from, tx) {
    const check = await chain.simulate(client, from, tx);
    assert.ok(check.ok, tx.label + ': ' + (check.ok ? '' : chain.explainError(check.error)));
    const hash = await chain.sendTransaction(signer, client, from, tx);
    const { ok } = await chain.waitForReceipt(client, hash, { intervalMs: 50 });
    assert.ok(ok, tx.label + ' reverted');
  }
  const read = (account) => chain.readState(client, config, account);
  const bySymbol = (state, symbol) => state.stocks.find((s) => s.symbol === symbol);

  // Prices may have gone stale since the deploy; start from fresh ones.
  {
    const state = await read(manager);
    for (const s of state.stocks) await send(manager, chain.step('Refresh', s.feed, 'setPrice(int256)', [s.price]));
  }

  await t.test('reads the deployment', async () => {
    const state = await read(manager);
    assert.equal(state.chainId, 31337);
    assert.equal(state.vault.name, 'Lipa Coin');
    assert.equal(state.vault.symbol, 'LIPA');
    assert.equal(state.vault.decimals, 18);
    assert.equal(state.usdc.symbol, 'mUSDC');
    assert.equal(state.usdc.decimals, 6);
    assert.equal(state.usdc.faucetMax, 100_000n * 10n ** 6n);
    assert.ok(chain.sameAddress(state.vault.owner, manager));
    assert.ok(state.account.isOwner);
    assert.equal(state.vault.maxPriceAge, 86400n);
    assert.equal(state.vault.maxSlippageBps, 50n);
    assert.equal(state.vault.slippageCapBps, 500n);
    assert.equal(state.vault.blocked, false);
    assert.deepEqual(state.stocks.map((s) => s.symbol), ['mAAPL', 'mTSLA', 'mNVDA']);
    const aapl = bySymbol(state, 'mAAPL');
    assert.equal(aapl.current, true);
    assert.equal(aapl.allowed, true);
    assert.equal(aapl.listed, true);
    assert.equal(aapl.price, 250n * 10n ** 8n);
    assert.equal(aapl.feedName, 'mAAPL / USD');
    assert.equal(aapl.stale, false);
    assert.ok(chain.sameAddress(aapl.feedOwner, manager));
    assert.equal(bySymbol(state, 'mTSLA').current, false);
  });

  await t.test('finds the allowed stocks from the event log', async () => {
    assert.deepEqual(await chain.discoverStocks(client, config.vault), config.stocks);
    assert.deepEqual(await chain.discoverStocks(client, '0x' + '9'.repeat(40)), []);
    // a node that refuses the search is not an error
    const refusing = { request: async () => { throw new chain.RpcError({ code: -32614, message: 'eth_getLogs is limited to a 200 range' }); } };
    assert.deepEqual(await chain.discoverStocks(refusing, config.vault), []);
  });

  await t.test('a user deposits and the pool follows the price', async () => {
    let state = await read(user);
    const usdc = state.usdc.address;
    const amount = chain.parseUnits('1000', 6);
    await send(user, chain.step('Faucet', usdc, 'faucet(uint256)', [amount]));
    await send(user, chain.step('Approve', usdc, 'approve(address,uint256)', [config.vault, amount]));
    await send(user, chain.step('Deposit', config.vault, 'deposit(uint256,address)', [amount, user]));

    state = await read(user);
    assert.equal(state.vault.totalAssets, amount);
    assert.equal(state.vault.lastKnownAssets, amount);
    assert.equal(state.vault.idle, 0n);
    assert.equal(bySymbol(state, 'mAAPL').held, 4n * 10n ** 18n);
    assert.equal(bySymbol(state, 'mAAPL').heldValue, amount);
    assert.equal(state.account.shares, 1000n * 10n ** 18n);
    assert.equal(state.vault.sharePrice, 1_000_000n);
    assert.equal(state.vault.lastKnownSharePrice, state.vault.sharePrice);
    assert.ok(state.account.redeemable <= amount && state.account.redeemable >= amount - 1n);

    // +20% on the stock is +20% on the share
    const aapl = bySymbol(state, 'mAAPL');
    await send(manager, chain.step('Set price', aapl.feed, 'setPrice(int256)', [chain.parseUnits('300', 8)]));
    state = await read(user);
    assert.equal(state.vault.totalAssets, 1200n * 10n ** 6n);
    // one unit under 1.2: ERC-4626 rounds down, in the pool's favour
    assert.equal(state.vault.sharePrice, 1_199_999n);
    assert.equal(state.vault.lastKnownSharePrice, state.vault.sharePrice);
  });

  await t.test('the manager switches stock, a stranger cannot', async () => {
    let state = await read(manager);
    const tsla = bySymbol(state, 'mTSLA');
    const tx = chain.step('Switch to mTSLA', config.vault, 'switchStock(address)', [tsla.token]);

    const denied = await chain.simulate(client, user, tx);
    assert.equal(denied.ok, false);
    assert.match(chain.explainError(denied.error), /is not the owner of this contract/);

    await send(manager, tx);
    state = await read(manager);
    assert.ok(chain.sameAddress(state.vault.currentStock, tsla.token));
    assert.equal(bySymbol(state, 'mAAPL').held, 0n);
    assert.equal(bySymbol(state, 'mTSLA').held, 3n * 10n ** 18n); // 1,200 USDC at $400
    assert.equal(state.vault.totalAssets, 1200n * 10n ** 6n);

    const again = await chain.simulate(client, manager, tx);
    assert.equal(chain.explainError(again.error), 'The pool is already there.');

    await send(manager, chain.step('Park', config.vault, 'switchStock(address)', [chain.ZERO]));
    state = await read(manager);
    assert.equal(state.vault.parked, true);
    assert.equal(state.vault.currentStock, null);
    assert.equal(state.vault.idle, 1200n * 10n ** 6n);

    await send(manager, tx);
  });

  await t.test('a stale price blocks the vault until it is refreshed', async () => {
    await client.request('evm_increaseTime', [86400 + 60]);
    await client.request('evm_mine', []);

    let state = await read(manager);
    const tsla = bySymbol(state, 'mTSLA');
    assert.equal(state.vault.blocked, true);
    assert.equal(state.vault.totalAssets, null);
    assert.equal(state.vault.sharePrice, null);
    assert.equal(tsla.stale, true);
    assert.ok(tsla.age > 86400);
    // the page can still show what the pool was last worth
    assert.equal(state.vault.lastKnownAssets, 1200n * 10n ** 6n);
    assert.equal(state.vault.lastKnownSharePrice, 1_199_999n);

    const aapl = bySymbol(state, 'mAAPL');
    const blocked = await chain.simulate(
      client,
      manager,
      chain.step('Switch', config.vault, 'switchStock(address)', [aapl.token]),
    );
    assert.equal(blocked.ok, false);
    assert.match(chain.explainError(blocked.error, (a) => bySymbol(state, 'mTSLA').token === a ? 'mTSLA' : null), /The price of mTSLA is stale/);

    for (const s of state.stocks) await send(manager, chain.step('Refresh', s.feed, 'setPrice(int256)', [s.price]));
    state = await read(manager);
    assert.equal(state.vault.blocked, false);
    assert.equal(bySymbol(state, 'mTSLA').stale, false);
    assert.equal(state.vault.totalAssets, 1200n * 10n ** 6n);
  });

  await t.test('settings and the allowlist', async () => {
    await send(manager, chain.step('Slippage', config.vault, 'setMaxSlippageBps(uint256)', [100n]));
    await send(manager, chain.step('Price age', config.vault, 'setMaxPriceAge(uint256)', [7200n]));
    let state = await read(manager);
    assert.equal(state.vault.maxSlippageBps, 100n);
    assert.equal(state.vault.maxPriceAge, 7200n);

    const tooHigh = await chain.simulate(client, manager, chain.step('x', config.vault, 'setMaxSlippageBps(uint256)', [501n]));
    assert.equal(chain.explainError(tooHigh.error), 'Slippage cannot be set above the 5% cap.');

    const nvda = bySymbol(state, 'mNVDA');
    const tsla = bySymbol(state, 'mTSLA');
    const inUse = await chain.simulate(client, manager, chain.step('x', config.vault, 'removeStock(address)', [tsla.token]));
    assert.match(chain.explainError(inUse.error, () => 'mTSLA'), /mTSLA is what the pool holds now/);

    await send(manager, chain.step('Remove', config.vault, 'removeStock(address)', [nvda.token]));
    state = await read(manager);
    // still listed on the page, with the feed it is known by, so it can be allowed again
    assert.equal(bySymbol(state, 'mNVDA').allowed, false);
    assert.ok(chain.sameAddress(bySymbol(state, 'mNVDA').feed, nvda.feed));
    const notAllowed = await chain.simulate(client, manager, chain.step('x', config.vault, 'switchStock(address)', [nvda.token]));
    assert.match(chain.explainError(notAllowed.error, () => 'mNVDA'), /mNVDA is not on the allowlist/);

    await send(manager, chain.step('Allow', config.vault, 'allowStock(address,address)', [nvda.token, nvda.feed]));
    state = await read(manager);
    assert.equal(bySymbol(state, 'mNVDA').allowed, true);
  });

  await t.test('the user redeems everything', async () => {
    let state = await read(user);
    await send(user, chain.step('Redeem', config.vault, 'redeem(uint256,address,address)', [state.account.shares, user, user]));
    state = await read(user);
    assert.equal(state.account.shares, 0n);
    assert.equal(state.vault.totalSupply, 0n);
    assert.ok(state.account.usdc >= 1200n * 10n ** 6n - 1n);
  });

  await t.test('an address that is not a token is left out', async () => {
    const ghost = { token: '0x' + '7'.repeat(40), feed: '0x' + '8'.repeat(40) };
    const state = await chain.readState(client, { vault: config.vault, stocks: [...config.stocks, ghost] });
    assert.deepEqual(state.stocks.map((s) => s.symbol), ['mAAPL', 'mTSLA', 'mNVDA']);
  });

  await t.test('a wrong vault address is reported, not shown as zeros', async () => {
    await assert.rejects(chain.readState(client, { vault: '0x' + '9'.repeat(40), stocks: [] }), /No StockVault found/);
  });
});
