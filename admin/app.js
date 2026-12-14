/*
 * The admin page itself: reads the vault through chain.js and turns buttons
 * into transactions.
 *
 * Everything that comes from the chain, from broadcast/ or from saved
 * settings is written to the page as text (textContent), never as HTML.
 * Who may do what is decided by the contracts; the page only asks them
 * first (a dry run) so a refusal is shown before anything is sent.
 */
(function () {
  'use strict';

  const C = window.StockVaultChain;
  const STORE = 'stock-vault-admin:';
  const REFRESH_MS = 15000;
  const $ = (id) => document.getElementById(id);

  // ------------------------------------------------------------------ dom

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child); // strings become text nodes
    }
    return node;
  }

  const pill = (text, kind) => el('span', { class: 'pill' + (kind ? ' ' + kind : ''), text });

  function button(text, onclick, kind) {
    return el('button', { class: 'btn small' + (kind ? ' ' + kind : ''), type: 'button', text, onclick });
  }

  async function copyText(text, trigger) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      const area = el('textarea', { style: 'position:fixed;opacity:0' });
      area.value = text;
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    if (trigger) {
      const before = trigger.textContent;
      trigger.textContent = 'Copied';
      setTimeout(() => (trigger.textContent = before), 1200);
    }
  }

  /** An address: short, full on hover, linked to the explorer when there is one, with a copy button. */
  function addressNode(address) {
    if (!C.isAddress(address)) return el('span', { class: 'muted', text: '–' });
    const explorer = state.net.explorer;
    const text = C.shortAddress(address);
    const label = explorer
      ? el('a', { class: 'addr', href: explorer + '/address/' + address, target: '_blank', rel: 'noopener noreferrer', title: address, text })
      : el('span', { class: 'addr', title: address, text });
    const copy = el('button', { class: 'btn quiet small', type: 'button', text: 'Copy', 'aria-label': 'Copy address ' + address });
    copy.addEventListener('click', () => copyText(address, copy));
    return el('span', null, label, ' ', copy);
  }

  /** Re-render a part of the page only when what it shows has changed, so buttons are not swapped under the pointer. */
  const shown = {};
  function changed(part, data) {
    const key = JSON.stringify(data, (k, v) => (typeof v === 'bigint' ? v.toString() + 'n' : v));
    if (shown[part] === key) return false;
    shown[part] = key;
    return true;
  }

  // -------------------------------------------------------------- storage

  function load(key, fallback) {
    try {
      const raw = localStorage.getItem(STORE + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch (e) {
      return fallback;
    }
  }

  function save(key, value) {
    try {
      if (value === null || value === undefined) localStorage.removeItem(STORE + key);
      else localStorage.setItem(STORE + key, JSON.stringify(value));
    } catch (e) {
      /* private mode: settings just do not persist */
    }
  }

  function validRpcUrl(text) {
    try {
      const url = new URL(text);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
    } catch (e) {
      return null;
    }
  }

  const validKeystoreName = (text) => typeof text === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(text);

  /** Saved values are re-checked on every load: they are just text someone typed once. */
  function netSettings(chainId) {
    const raw = load('net:' + chainId, {}) || {};
    return {
      rpcUrl: typeof raw.rpcUrl === 'string' ? validRpcUrl(raw.rpcUrl) : null,
      vault: C.isAddress(raw.vault) ? raw.vault.toLowerCase() : null,
      watch: C.isAddress(raw.watch) ? raw.watch.toLowerCase() : null,
    };
  }

  const trackedKey = (chainId, vault) => 'stocks:' + chainId + ':' + String(vault).toLowerCase();

  function trackStock(token, feed) {
    if (!C.isAddress(token) || !state.cfg.vault) return;
    const key = trackedKey(state.net.chainId, state.cfg.vault);
    const next = C.mergeStocks([{ token, feed }], load(key, []));
    save(key, next);
    state.cfg.stocks = C.mergeStocks(state.cfg.stocks, next);
  }

  function keystoreName() {
    const name = load('keystore', null);
    return validKeystoreName(name) ? name : 'testnet-deployer';
  }

  // ---------------------------------------------------------------- state

  const state = {
    net: null,
    cfg: { rpcUrl: null, vault: null, stocks: [], watch: null, source: null },
    client: null,
    snap: null,
    snapAt: 0,
    error: null,
    signer: 'none', // 'none' | 'wallet' | 'node:<address>'
    signerChosen: false,
    nodeAccounts: [],
    walletAccounts: [],
    log: [],
    readSeq: 0,
    startSeq: 0,
    reads: 0,
  };

  function pickNetwork(chainId) {
    // The id comes from a saved setting or the select: only a listed network counts.
    state.net = Object.hasOwn(C.NETWORKS, String(chainId)) ? C.NETWORKS[chainId] : C.NETWORKS[84532];
    save('network', state.net.chainId);
  }

  /** A Foundry broadcast file of this repository, when the page is served over http from its root. */
  async function readBroadcast(script, chainId) {
    if (!/^https?:$/.test(location.protocol)) return null;
    try {
      const reply = await fetch('../broadcast/' + script + '/' + chainId + '/run-latest.json', { cache: 'no-store' });
      return reply.ok ? await reply.json() : null;
    } catch (e) {
      return null; // not served from the repository root
    }
  }

  /** Where the vault is: saved by hand, else broadcast/ (when served over http), else the built-in addresses. */
  async function resolveConfig(net) {
    const saved = netSettings(net.chainId);
    const recorded = C.parseBroadcast(await readBroadcast('Deploy.s.sol', net.chainId));
    const base = recorded || net.deployment;
    const vault = saved.vault || (base && base.vault) || null;
    const baseStocks = base && vault && C.sameAddress(vault, base.vault) ? base.stocks : [];
    if (vault) {
      // script/AddStock.s.sol only leaves its latest run behind, so remember what it added.
      const added = C.parseAllowedStocks(await readBroadcast('AddStock.s.sol', net.chainId), vault);
      const key = trackedKey(net.chainId, vault);
      if (added.length) save(key, C.mergeStocks(added, load(key, [])));
    }
    return {
      rpcUrl: saved.rpcUrl || net.rpcUrl,
      vault,
      stocks: C.mergeStocks(baseStocks, vault ? load(trackedKey(net.chainId, vault), []) : []),
      watch: saved.watch,
      source: !vault ? null : saved.vault ? 'entered by hand' : recorded ? 'broadcast/' : 'built-in addresses',
    };
  }

  // -------------------------------------------------------------- signers

  async function detectSigners() {
    state.nodeAccounts = [];
    if (state.net.nodeAccounts) {
      try {
        state.nodeAccounts = (await state.client.request('eth_accounts')).filter(C.isAddress).map((a) => a.toLowerCase());
      } catch (e) {
        /* node not running yet */
      }
    }
    state.walletAccounts = [];
    if (window.ethereum) {
      try {
        state.walletAccounts = (await window.ethereum.request({ method: 'eth_accounts' })).filter(C.isAddress);
      } catch (e) {
        /* wallet locked */
      }
    }
    const options = signerOptions().map((o) => o.value);
    const savedChoice = load('signer:' + state.net.chainId, null);
    state.signerChosen = options.includes(savedChoice);
    if (state.signerChosen) state.signer = savedChoice;
    else if (state.nodeAccounts.length) state.signer = 'node:' + state.nodeAccounts[0];
    else if (state.walletAccounts.length) state.signer = 'wallet';
    else state.signer = 'none';
    renderSignerSelect();
  }

  function signerOptions() {
    const options = [{ value: 'none', label: 'Terminal (cast commands)' }];
    if (window.ethereum) options.push({ value: 'wallet', label: 'Browser wallet' });
    state.nodeAccounts.forEach((address, i) => {
      const owner = state.snap && C.sameAddress(address, state.snap.vault.owner);
      options.push({ value: 'node:' + address, label: 'anvil #' + i + ' ' + C.shortAddress(address) + (owner ? ' (manager)' : '') });
    });
    return options;
  }

  function renderSignerSelect() {
    const select = $('signer');
    const options = signerOptions();
    if (!changed('signer', [options, state.signer, state.walletAccounts])) return;
    select.replaceChildren(...options.map((o) => el('option', { value: o.value, text: o.label })));
    select.value = state.signer;
    $('connect').hidden = !(state.signer === 'wallet' && state.walletAccounts.length === 0);
  }

  /** The address actions are sent from, or (with no signer) the one being watched. */
  function currentAccount() {
    if (state.signer === 'wallet') return state.walletAccounts[0] || null;
    if (state.signer.startsWith('node:')) return state.signer.slice(5);
    return state.cfg.watch || (state.snap && state.snap.vault.owner) || null;
  }

  function canSend() {
    return state.signer !== 'none' && !!currentAccount();
  }

  function signerTransport() {
    if (state.signer === 'wallet') return { request: (method, params) => window.ethereum.request({ method, params }) };
    return { request: (method, params) => state.client.request(method, params) };
  }

  async function ensureWalletReady(account) {
    const net = state.net;
    const accounts = await window.ethereum.request({ method: 'eth_accounts' });
    if (!C.sameAddress(accounts[0], account)) throw new Error('The wallet switched to another account. Press Refresh and try again.');
    const want = '0x' + net.chainId.toString(16);
    if (Number(BigInt(await window.ethereum.request({ method: 'eth_chainId' }))) !== net.chainId) {
      try {
        await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: want }] });
      } catch (error) {
        if (!error || error.code !== 4902) throw error;
        await window.ethereum.request({
          method: 'wallet_addEthereumChain',
          params: [
            {
              chainId: want,
              chainName: net.name,
              rpcUrls: [net.rpcUrl],
              nativeCurrency: net.currency,
              blockExplorerUrls: net.explorer ? [net.explorer] : [],
            },
          ],
        });
      }
    }
    // Never send unless the wallet is on the chosen test network.
    if (Number(BigInt(await window.ethereum.request({ method: 'eth_chainId' }))) !== net.chainId) {
      throw new Error('The wallet is not on ' + net.name + '.');
    }
  }

  // -------------------------------------------------------------- reading

  async function refresh() {
    const seq = ++state.readSeq;
    if (!state.cfg.vault) {
      state.snap = null;
      state.error = { code: 'NOT_CONFIGURED' };
      render();
      return;
    }
    try {
      let snap = await C.readState(state.client, state.cfg, currentAccount());
      if (seq !== state.readSeq) return;
      if (snap.chainId !== state.net.chainId) {
        throw new Error('The RPC answers for chain ' + snap.chainId + ', not ' + state.net.name + ' (' + state.net.chainId + ').');
      }
      let again = false;
      // The pool holds a token this page has not heard of: start tracking it.
      if (!snap.vault.currentKnown) {
        trackStock(snap.vault.currentStock, null);
        again = true;
      }
      // First read on a network: now the manager is known, so the default account is too.
      if (!snap.account) {
        state.snap = snap;
        if (!state.signerChosen && state.nodeAccounts.includes(snap.vault.owner.toLowerCase())) {
          state.signer = 'node:' + snap.vault.owner.toLowerCase();
        }
        again = again || !!currentAccount();
      }
      if (again) {
        snap = await C.readState(state.client, state.cfg, currentAccount());
        if (seq !== state.readSeq) return;
      }
      state.snap = snap;
      state.snapAt = Date.now();
      state.error = null;
      // Lets a script (the browser test) tell when a fresh read has landed.
      document.documentElement.dataset.reads = String(++state.reads);
    } catch (error) {
      if (seq !== state.readSeq) return;
      state.error = error;
      if (error && error.code === 'NO_VAULT') state.snap = null;
    }
    render();
  }

  // ----------------------------------------------------------- formatting

  const nameOf = (address) => {
    const s = state.snap;
    if (!s) return null;
    if (C.sameAddress(address, s.usdc.address)) return s.usdc.symbol;
    const stock = s.stocks.find((x) => C.sameAddress(x.token, address));
    return stock ? stock.symbol : null;
  };
  const explain = (error) => C.explainError(error, nameOf);

  const fmtUsdc = (v, s) => C.formatUnits(v, s.usdc.decimals, { minFraction: 2, maxFraction: 2, round: true });
  const fmtPrice = (p, decimals) =>
    '$' + C.formatUnits(p, decimals, { minFraction: 2, maxFraction: p >= 10n ** BigInt(decimals) ? 2 : 6, round: true });
  function fmtAmount(v, decimals) {
    const text = C.formatUnits(v, decimals, { maxFraction: 4 });
    return v > 0n && text === '0' ? 'under 0.0001' : text;
  }
  const fmtAgo = (age) => (age === null ? 'unknown' : age < 60 ? 'just now' : C.formatDuration(age - (age % 60)) + ' ago');
  const fmtPercent = (bps) => C.formatUnits(bps, 2, { maxFraction: 2 }) + '%';
  const plain = (v, decimals) => C.formatUnits(v, decimals, { maxFraction: decimals, group: false });

  // ------------------------------------------------------------ rendering

  function render() {
    renderSignerSelect();
    renderNotices();
    const s = state.snap;
    document.title = (s ? s.vault.name : 'Stock vault') + ' admin';
    $('fund-name').textContent = document.title;
    for (const id of ['allow-stock', 'faucet', 'deposit', 'redeem']) $(id).disabled = !s;
    if (s) $('faucet').disabled = s.usdc.faucetMax === 0n;
    renderStats(s);
    renderStocks(s);
    renderRules(s);
    renderAccount(s);
    renderActivity();
    renderFoot(s);
  }

  function renderNotices() {
    const s = state.snap;
    const items = [];
    const e = state.error;
    if (e && e.code === 'NOT_CONFIGURED') {
      items.push({
        kind: 'warn',
        text:
          'No deployment is known for ' + state.net.name + '. Deploy with script/Deploy.s.sol and open this page over http ' +
          'from the repository root, or enter the vault address under Connection.',
      });
    } else if (e && e.code === 'NO_VAULT') {
      items.push({ kind: 'bad', text: e.message + ' Check the network and the address under Connection.' });
    } else if (e) {
      const since = s ? ' Showing what was read at ' + new Date(state.snapAt).toLocaleTimeString() + '.' : '';
      items.push({ kind: 'bad', text: 'Could not read the chain: ' + explain(e) + since });
    }
    if (s && s.vault.blocked) {
      const current = s.stocks.find((x) => x.current);
      const stale = current && current.stale && current.price !== null && current.price > 0n;
      items.push({
        kind: 'warn',
        text: stale
          ? 'Trading is paused. The price of ' + current.symbol + ' was set ' + fmtAgo(current.age) + ' and the limit is ' +
            C.formatDuration(s.vault.maxPriceAge) + '. Deposits, redemptions and switches fail until it is set again.'
          : 'Trading is paused. ' + explain(s.vault.blockedReason),
        action: refreshableStocks(s).length ? { label: 'Refresh prices', run: () => openAction(actRefreshPrices()) } : null,
      });
    }
    if (s && s.vault.pendingOwner) {
      const mine = s.account && s.account.isPendingOwner;
      items.push({
        kind: 'info',
        text: 'The manager role is being handed to ' + s.vault.pendingOwner + '. Nothing changes until that address accepts.',
        action: mine ? { label: 'Accept', run: () => openAction(actAcceptOwnership()) } : null,
      });
    }
    if (s && s.account && !s.account.isOwner && state.signer !== 'none') {
      items.push({
        kind: 'info',
        text:
          'The selected account ' + C.shortAddress(s.account.address) + ' is not the manager (' +
          C.shortAddress(s.vault.owner) + '). The vault will refuse manager actions from it.',
      });
    }
    if (!changed('notices', items.map((i) => [i.kind, i.text, i.action && i.action.label]))) return;
    $('notices').replaceChildren(
      ...items.map((item) =>
        el(
          'div',
          { class: 'notice ' + (item.kind === 'info' ? '' : item.kind) },
          el('p', { text: item.text }),
          item.action && el('button', { class: 'btn small', type: 'button', text: item.action.label, onclick: item.action.run }),
        ),
      ),
    );
  }

  function renderStats(s) {
    if (!s) {
      for (const id of ['stat-price', 'stat-assets', 'stat-supply', 'stat-holding']) $(id).textContent = '–';
      for (const id of ['stat-price-sub', 'stat-assets-sub', 'stat-supply-sub', 'stat-holding-sub']) $(id).textContent = ' ';
      return;
    }
    const v = s.vault;
    const lastKnown = v.blocked ? 'at the last known price' : null;
    const sharePrice = v.sharePrice !== null ? v.sharePrice : v.lastKnownSharePrice;
    const assets = v.totalAssets !== null ? v.totalAssets : v.lastKnownAssets;
    // With no shares issued the vault's own figure is only rounding dust over virtual shares.
    const issued = v.totalSupply > 0n;
    $('stat-price').textContent = issued ? '$' + C.formatUnits(sharePrice, s.usdc.decimals, { minFraction: 4, maxFraction: 4, round: true }) : '–';
    $('stat-price-sub').textContent = !issued ? 'no shares issued yet' : lastKnown || s.usdc.symbol + ' per ' + v.symbol;
    $('stat-assets').textContent = fmtUsdc(assets, s);
    $('stat-assets-sub').textContent = lastKnown || s.usdc.symbol;
    $('stat-supply').textContent = C.formatUnits(v.totalSupply, v.decimals, { maxFraction: 2 });
    $('stat-supply-sub').textContent = v.symbol;
    const current = s.stocks.find((x) => x.current);
    $('stat-holding').textContent = v.parked ? s.usdc.symbol : current ? current.symbol : C.shortAddress(v.currentStock);
    $('stat-holding-sub').textContent = v.parked
      ? 'parked, following no stock'
      : current && current.price > 0n
        ? fmtAmount(current.held, current.decimals) + ' at ' + fmtPrice(current.price, current.feedDecimals)
        : ' ';
  }

  function renderStocks(s) {
    const body = $('stocks');
    if (!s) {
      if (changed('stocks', null)) body.replaceChildren(el('tr', null, el('td', { colspan: 5, class: 'empty', text: state.error ? 'Nothing to show.' : 'Reading the chain…' })));
      return;
    }
    const view = s.stocks.map((x) => [
      x.token, x.symbol, x.name, x.allowed, x.listed, x.current, x.price, x.feedDecimals, x.feedOwner, x.stale, x.held, x.heldValue,
      x.age === null ? null : Math.floor(x.age / 60),
    ]);
    if (!changed('stocks', [view, s.vault.parked, s.vault.idle, s.usdc.symbol, state.net.chainId])) return;

    const rows = s.stocks.map((x) => {
      const actions = [];
      if (x.feedOwner && x.price !== null) actions.push(button('Set price', () => openAction(actSetPrice(x.token))));
      if (x.allowed && !x.current) {
        actions.push(button('Remove', () => openAction(actRemove(x.token)), 'quiet'));
        actions.push(button('Switch here', () => openAction(actSwitch(x.token)), 'primary'));
      }
      if (!x.allowed) actions.push(button('Allow', () => openAction(actAllow(x.token, x.feed))));
      return el(
        'tr',
        { class: x.current ? 'current' : null },
        el(
          'td',
          null,
          el(
            'div',
            { class: 'asset' },
            el('strong', { text: x.symbol }),
            x.current && pill('Pool is here', 'good'),
            !x.allowed && pill('Not allowed', 'bad'),
            x.allowed && x.listed === false && pill('Not on the exchange', 'warn'),
          ),
          el('div', { class: 'muted small', text: x.name }),
        ),
        el('td', { class: 'num', text: x.price !== null && x.price > 0n ? fmtPrice(x.price, x.feedDecimals) : '–' }),
        el('td', { class: 'when' }, el('span', { class: 'small', text: x.updatedAt ? fmtAgo(x.age) : '–' }), ' ', x.feed && x.stale && pill('Stale', 'warn')),
        el(
          'td',
          { class: 'num' },
          x.held > 0n
            ? [
                el('div', { text: fmtAmount(x.held, x.decimals) + ' ' + x.symbol }),
                el('div', { class: 'muted small', text: fmtUsdc(x.heldValue, s) + ' ' + s.usdc.symbol }),
              ]
            : '–',
        ),
        el('td', { class: 'actions' }, actions),
      );
    });

    rows.push(
      el(
        'tr',
        { class: s.vault.parked ? 'current' : null },
        el(
          'td',
          null,
          el('div', { class: 'asset' }, el('strong', { text: s.usdc.symbol }), s.vault.parked && pill('Pool is here', 'good')),
          el('div', { class: 'muted small', text: 'Parked: follows no stock' }),
        ),
        el('td', { class: 'num', text: '$1.00' }),
        el('td', { class: 'when small muted', text: 'fixed' }),
        el('td', { class: 'num', text: s.vault.idle > 0n ? fmtUsdc(s.vault.idle, s) + ' ' + s.usdc.symbol : '–' }),
        el('td', { class: 'actions' }, !s.vault.parked && button('Park here', () => openAction(actSwitch(null)), 'primary')),
      ),
    );
    body.replaceChildren(...rows);
  }

  function kv(label, value, action) {
    return el('div', { class: 'row' }, el('div', { class: 'k', text: label }), el('div', { class: 'v' }, value), action || null);
  }

  function renderRules(s) {
    if (!s) {
      if (changed('rules', null)) $('rules').replaceChildren(el('p', { class: 'muted', text: '–' }));
      return;
    }
    const v = s.vault;
    const you = s.account && s.account.isOwner && state.signer !== 'none';
    if (!changed('rules', [v.maxSlippageBps, v.slippageCapBps, v.maxPriceAge, v.owner, v.pendingOwner, v.address, v.exchange, s.usdc.address, you, state.net.chainId])) return;
    $('rules').replaceChildren(
      kv(
        'Max slippage',
        [fmtPercent(v.maxSlippageBps), el('span', { class: 'muted small', text: '  cap ' + fmtPercent(v.slippageCapBps) })],
        button('Change', () => openAction(actSlippage())),
      ),
      kv('Max price age', C.formatDuration(v.maxPriceAge), button('Change', () => openAction(actMaxAge()))),
      kv('Manager', [addressNode(v.owner), you && pill('You', 'good')], button('Hand over', () => openAction(actTransfer()))),
      kv('Vault', addressNode(v.address)),
      kv('Exchange', addressNode(v.exchange)),
      kv(s.usdc.symbol, addressNode(s.usdc.address)),
    );
  }

  function renderAccount(s) {
    const a = s && s.account;
    if (!a) {
      if (changed('account', null)) $('account').replaceChildren(el('p', { class: 'muted', text: state.signer === 'wallet' ? 'Connect the wallet to see its balances.' : '–' }));
      return;
    }
    const sending = state.signer !== 'none';
    if (!changed('account', [a, sending, s.usdc.symbol, s.vault.symbol, state.net.chainId])) return;
    const worth =
      a.shares === 0n
        ? null
        : a.redeemable !== null
          ? 'worth ' + fmtUsdc(a.redeemable, s) + ' ' + s.usdc.symbol
          : 'price is stale';
    $('account').replaceChildren(
      kv('Address', [
        addressNode(a.address),
        a.isOwner && pill('Manager', 'good'),
        !sending && pill('Watching'),
      ]),
      kv(s.usdc.symbol, fmtUsdc(a.usdc, s)),
      kv(s.vault.symbol, [
        C.formatUnits(a.shares, s.vault.decimals, { maxFraction: 4 }),
        worth && el('span', { class: 'muted small', text: '  ' + worth }),
      ]),
      kv('Gas (' + state.net.currency.symbol + ')', [
        C.formatUnits(a.eth, 18, { maxFraction: 5 }),
        a.eth === 0n && el('span', null, ' ', pill('None', 'warn')),
      ]),
    );
  }

  function renderActivity() {
    if (!changed('activity', state.log.map((x) => [x.id, x.status, x.hash, x.reason]))) return;
    const list = $('activity');
    if (!state.log.length) {
      list.replaceChildren(el('li', { class: 'muted', text: 'Nothing sent yet.' }));
      return;
    }
    const explorer = state.net.explorer;
    list.replaceChildren(
      ...state.log.map((entry) => {
        const status =
          entry.status === 'ok' ? pill('Done', 'good') : entry.status === 'failed' ? pill('Failed', 'bad') : pill('Pending', 'warn');
        const hashOk = /^0x[0-9a-fA-F]{64}$/.test(entry.hash || '');
        const hash = !hashOk
          ? null
          : explorer
            ? el('a', { class: 'addr', href: explorer + '/tx/' + entry.hash, target: '_blank', rel: 'noopener noreferrer', text: entry.hash.slice(0, 10) + '…' })
            : el('span', { class: 'addr', title: entry.hash, text: entry.hash.slice(0, 10) + '…' });
        return el(
          'li',
          null,
          el('span', { class: 'muted small', text: entry.time }),
          el('span', { class: 'what', text: entry.label }),
          hash,
          status,
          entry.reason && el('span', { class: 'why', text: entry.reason }),
        );
      }),
    );
  }

  function renderFoot(s) {
    $('foot-chain').textContent = s
      ? state.net.name + ' · block ' + s.block.number.toLocaleString('en-US') + ' · read ' + new Date(state.snapAt).toLocaleTimeString() +
        ' · vault from ' + state.cfg.source
      : state.net.name;
  }

  function logEntry(label) {
    const entry = { id: state.log.length + 1, label, status: 'pending', hash: null, reason: null, time: new Date().toLocaleTimeString() };
    state.log.unshift(entry);
    renderActivity();
    return entry;
  }

  // -------------------------------------------------------------- actions
  //
  // An action is { title, fields, plan(values, snapshot, account), done(values) }.
  // plan() returns { body: [text | { caution }], steps: [transaction] } and
  // throws an Error with a message for the person when the input is not usable.

  const stockByToken = (s, token) => s.stocks.find((x) => C.sameAddress(x.token, token));

  class InputError extends Error {}
  function need(condition, message) {
    if (!condition) throw new InputError(message);
  }
  function amountFrom(text, decimals, label) {
    need(String(text).trim() !== '', '');
    try {
      return C.parseUnits(text, decimals);
    } catch (e) {
      throw new InputError(label + ': ' + e.message.toLowerCase() + '.');
    }
  }
  function addressFrom(text, label) {
    const value = String(text).trim();
    need(value !== '', '');
    need(C.isAddress(value), label + ' is not an address (0x and 40 hex characters).');
    need(!C.sameAddress(value, C.ZERO), label + ' cannot be the zero address.');
    return value.toLowerCase();
  }

  function refreshableStocks(s) {
    const mock = s.stocks.filter((x) => x.allowed && x.feedOwner && x.price !== null && x.price > 0n);
    const stale = mock.filter((x) => x.stale);
    return stale.length ? stale : mock;
  }

  function actSwitch(token) {
    const target = token ? stockByToken(state.snap, token) : null;
    const to = target ? target.symbol : state.snap.usdc.symbol;
    return {
      title: target ? 'Switch the pool to ' + to : 'Park the pool in ' + to,
      fields: [],
      plan(values, s) {
        const current = s.stocks.find((x) => x.current);
        const goal = token ? stockByToken(s, token) : null;
        need(!token || goal, 'That stock is no longer listed here. Close this and pick again.');
        const unit = s.usdc.symbol;
        const body = [];
        let cash = s.vault.idle;
        if (current && current.held > 0n) {
          body.push('Sells ' + fmtAmount(current.held, current.decimals) + ' ' + current.symbol + ' for about ' + fmtUsdc(current.heldValue, s) + ' ' + unit + '.');
          cash += current.heldValue;
        }
        if (cash === 0n) {
          body.length = 0;
          body.push('The pool is empty, so nothing is traded. ' + (goal ? 'New deposits will be put into ' + goal.symbol + '.' : 'New deposits will stay in ' + unit + '.'));
        } else if (goal) {
          const out = C.usdcToStock(cash, goal.price || 0n, goal.decimals, goal.feedDecimals, s.usdc.decimals);
          body.push('Buys about ' + fmtAmount(out, goal.decimals) + ' ' + goal.symbol + ' at ' + fmtPrice(goal.price || 0n, goal.feedDecimals) + '.');
        } else {
          body.push('The pool then sits in ' + unit + ' and follows no stock.');
        }
        if (cash > 0n) body.push('Each trade has to fill within ' + fmtPercent(s.vault.maxSlippageBps) + ' of the feed price, or the whole switch is undone.');
        return { body, steps: [C.step(this.title, s.vault.address, 'switchStock(address)', [goal ? goal.token : C.ZERO])] };
      },
    };
  }

  function actSetPrice(token) {
    const stock = stockByToken(state.snap, token);
    return {
      title: 'Set the price of ' + stock.symbol,
      fields: [
        {
          name: 'price',
          label: 'Price in USD',
          value: plain(stock.price, stock.feedDecimals),
          hint: 'This is a mock feed: the price is whatever is typed here. The same number again just renews its timestamp.',
        },
      ],
      plan(values, s) {
        const x = stockByToken(s, token);
        const price = amountFrom(values.price, x.feedDecimals, 'Price');
        need(price > 0n, 'A price must be greater than zero.');
        const body = [];
        if (x.current && x.held > 0n) {
          const worth = C.stockToUsdc(x.held, price, x.decimals, x.feedDecimals, s.usdc.decimals);
          body.push('The pool holds ' + fmtAmount(x.held, x.decimals) + ' ' + x.symbol + ', so it would be worth about ' + fmtUsdc(worth + s.vault.idle, s) + ' ' + s.usdc.symbol + '.');
        }
        return { body, steps: [C.step('Set ' + x.symbol + ' to ' + fmtPrice(price, x.feedDecimals), x.feed, 'setPrice(int256)', [price])] };
      },
    };
  }

  function actRefreshPrices() {
    return {
      title: 'Refresh prices',
      fields: [],
      plan(values, s) {
        const stocks = refreshableStocks(s);
        need(stocks.length > 0, 'No mock feeds to refresh.');
        return {
          body: ['Sets each feed to the price it already has, which renews its timestamp. Prices do not change.'],
          steps: stocks.map((x) => C.step('Refresh ' + x.symbol + ' at ' + fmtPrice(x.price, x.feedDecimals), x.feed, 'setPrice(int256)', [x.price])),
        };
      },
    };
  }

  function actSlippage() {
    const s0 = state.snap;
    return {
      title: 'Change max slippage',
      fields: [{ name: 'percent', label: 'Max slippage', value: plain(s0.vault.maxSlippageBps, 2), suffix: '%' }],
      plan(values, s) {
        const bps = amountFrom(values.percent, 2, 'Slippage');
        need(bps <= s.vault.slippageCapBps, 'The vault allows at most ' + fmtPercent(s.vault.slippageCapBps) + '.');
        need(bps !== s.vault.maxSlippageBps, ''); // nothing to change yet
        return {
          body: ['Every buy and sell has to fill within this distance of the feed price, or it is undone.'],
          steps: [C.step('Set max slippage to ' + fmtPercent(bps), s.vault.address, 'setMaxSlippageBps(uint256)', [bps])],
        };
      },
    };
  }

  function actMaxAge() {
    const s0 = state.snap;
    // Hours to 4 places cannot say every number of seconds, so the field starts rounded up
    // and an untouched field means "as it is", not the rounded figure.
    const shown = plain((s0.vault.maxPriceAge * 10000n + 3599n) / 3600n, 4);
    return {
      title: 'Change max price age',
      fields: [
        {
          name: 'hours',
          label: 'Max price age',
          value: shown,
          suffix: 'hours',
          hint: 'Mock feeds only move when someone sets them, so a short limit means refreshing prices more often.',
        },
      ],
      plan(values, s) {
        const typed = String(values.hours).trim();
        const seconds = typed === shown ? s0.vault.maxPriceAge : (amountFrom(typed, 4, 'Hours') * 3600n) / 10000n;
        need(seconds > 0n, 'The limit has to be more than zero.');
        need(seconds !== s.vault.maxPriceAge, ''); // nothing to change yet
        return {
          body: ['A feed price older than this blocks deposits, redemptions and switches.'],
          steps: [C.step('Set max price age to ' + C.formatDuration(seconds), s.vault.address, 'setMaxPriceAge(uint256)', [seconds])],
        };
      },
    };
  }

  function actAllow(token, feed) {
    const known = token ? stockByToken(state.snap, token) : null;
    return {
      title: known ? 'Allow ' + known.symbol + ' again' : 'Allow a stock',
      fields: [
        { name: 'token', label: 'Stock token address', value: token || '', placeholder: '0x…' },
        { name: 'feed', label: 'Price feed address', value: feed || '', placeholder: '0x…', hint: 'A contract with the Chainlink price feed interface.' },
      ],
      plan(values, s) {
        const t = addressFrom(values.token, 'Stock token');
        const f = addressFrom(values.feed, 'Price feed');
        return {
          body: [
            'The vault accepts the feed only if it answers with a fresh price right now.',
            'The exchange has to list the token as well, or switching to it will fail.',
          ],
          steps: [C.step('Allow ' + (nameOf(t) || C.shortAddress(t)), s.vault.address, 'allowStock(address,address)', [t, f])],
        };
      },
      done(values) {
        trackStock(String(values.token).trim(), String(values.feed).trim());
      },
      // Allowed already, by a script or from a terminal: nothing to send, just start showing it.
      async settled(values) {
        const token = String(values.token).trim();
        const feed = String(values.feed).trim();
        const reply = await state.client.request('eth_call', [
          { to: state.cfg.vault, data: C.encodeCall('feedOf(address)', [token]) },
          'latest',
        ]);
        return C.isAddress(feed) && !C.sameAddress(feed, C.ZERO) && C.sameAddress(C.decodeAddress(reply), feed) ? 'The vault already allows this stock with this feed. It is listed on this page now.' : null;
      },
    };
  }

  function actRemove(token) {
    const stock = stockByToken(state.snap, token);
    return {
      title: 'Remove ' + stock.symbol + ' from the allowlist',
      fields: [],
      plan(values, s) {
        return {
          body: ['The pool can no longer be switched to ' + stock.symbol + '. It stays listed on this page so it can be allowed again.'],
          steps: [C.step('Remove ' + stock.symbol, s.vault.address, 'removeStock(address)', [token])],
        };
      },
    };
  }

  function actTransfer() {
    return {
      title: 'Hand the manager role to another address',
      fields: [{ name: 'to', label: 'New manager address', value: '', placeholder: '0x…' }],
      plan(values, s) {
        const to = addressFrom(values.to, 'New manager');
        return {
          body: [
            'This is the first of two steps. Nothing changes until the new address accepts; until then the current manager stays in charge.',
            { caution: 'Once accepted, only the new address can switch stocks or change rules. The mock feeds and the exchange have their own owner and do not move with this.' },
          ],
          steps: [C.step('Offer the manager role to ' + C.shortAddress(to), s.vault.address, 'transferOwnership(address)', [to])],
        };
      },
    };
  }

  function actAcceptOwnership() {
    return {
      title: 'Accept the manager role',
      fields: [],
      plan(values, s) {
        return {
          body: ['This account becomes the manager of the vault.'],
          steps: [C.step('Accept the manager role', s.vault.address, 'acceptOwnership()', [])],
        };
      },
    };
  }

  function actFaucet() {
    const s0 = state.snap;
    const start = s0.usdc.faucetMax < C.parseUnits('1000', s0.usdc.decimals) ? s0.usdc.faucetMax : C.parseUnits('1000', s0.usdc.decimals);
    return {
      title: 'Get test ' + s0.usdc.symbol,
      fields: [{ name: 'amount', label: 'Amount', value: plain(start, s0.usdc.decimals), suffix: s0.usdc.symbol }],
      plan(values, s) {
        const amount = amountFrom(values.amount, s.usdc.decimals, 'Amount');
        need(amount > 0n, 'Enter an amount above zero.');
        need(amount <= s.usdc.faucetMax, 'The faucet gives at most ' + fmtUsdc(s.usdc.faucetMax, s) + ' per call.');
        return {
          body: ['Mints free test tokens to this account. They are worth nothing.'],
          steps: [C.step('Get ' + fmtUsdc(amount, s) + ' ' + s.usdc.symbol, s.usdc.address, 'faucet(uint256)', [amount])],
        };
      },
    };
  }

  function actDeposit() {
    const s0 = state.snap;
    return {
      title: 'Deposit ' + s0.usdc.symbol,
      fields: [
        {
          name: 'amount',
          label: 'Amount',
          value: '',
          suffix: s0.usdc.symbol,
          max: () => (state.snap.account ? plain(state.snap.account.usdc, state.snap.usdc.decimals) : ''),
        },
      ],
      plan(values, s, account) {
        need(s.account && account, 'Select an account first.');
        const amount = amountFrom(values.amount, s.usdc.decimals, 'Amount');
        need(amount > 0n, 'Enter an amount above zero.');
        need(amount <= s.account.usdc, 'This account holds only ' + fmtUsdc(s.account.usdc, s) + ' ' + s.usdc.symbol + '.');
        const offset = 10n ** BigInt(s.vault.decimals - s.usdc.decimals);
        const shares = (amount * (s.vault.totalSupply + offset)) / (s.vault.lastKnownAssets + 1n);
        const current = s.stocks.find((x) => x.current);
        const steps = [];
        if (s.account.allowance < amount) {
          steps.push(C.step('Let the vault take ' + fmtUsdc(amount, s) + ' ' + s.usdc.symbol, s.usdc.address, 'approve(address,uint256)', [s.vault.address, amount]));
        }
        steps.push(C.step('Deposit ' + fmtUsdc(amount, s) + ' ' + s.usdc.symbol, s.vault.address, 'deposit(uint256,address)', [amount, account]));
        return {
          body: [
            'This account receives about ' + C.formatUnits(shares, s.vault.decimals, { maxFraction: 4 }) + ' ' + s.vault.symbol + '.',
            current ? 'The vault swaps the ' + s.usdc.symbol + ' into ' + current.symbol + ' straight away.' : 'The pool is parked, so the ' + s.usdc.symbol + ' stays as it is.',
          ],
          steps,
        };
      },
    };
  }

  function actRedeem() {
    const s0 = state.snap;
    return {
      title: 'Redeem ' + s0.vault.symbol,
      fields: [
        {
          name: 'shares',
          label: 'Shares',
          value: '',
          suffix: s0.vault.symbol,
          max: () => (state.snap.account ? plain(state.snap.account.shares, state.snap.vault.decimals) : ''),
        },
      ],
      plan(values, s, account) {
        need(s.account && account, 'Select an account first.');
        const shares = amountFrom(values.shares, s.vault.decimals, 'Shares');
        need(shares > 0n, 'Enter an amount above zero.');
        need(shares <= s.account.shares, 'This account holds only ' + C.formatUnits(s.account.shares, s.vault.decimals, { maxFraction: 4 }) + ' ' + s.vault.symbol + '.');
        const offset = 10n ** BigInt(s.vault.decimals - s.usdc.decimals);
        const payout = (shares * (s.vault.lastKnownAssets + 1n)) / (s.vault.totalSupply + offset);
        return {
          body: ['Burns the shares and pays out about ' + fmtUsdc(payout, s) + ' ' + s.usdc.symbol + ' to this account.'],
          steps: [C.step('Redeem ' + C.formatUnits(shares, s.vault.decimals, { maxFraction: 4 }) + ' ' + s.vault.symbol, s.vault.address, 'redeem(uint256,address,address)', [shares, account, account])],
        };
      },
    };
  }

  // --------------------------------------------------------------- dialog

  const dialog = {
    action: null,
    plan: null,
    planAccount: null, // the account the plan was worked out for
    note: '', // why the last attempt stopped, kept on screen while the plan is rebuilt
    commands: [],
    running: false,
    finished: false,
    checkSeq: 0,
    timer: null,
    statusNodes: [],
  };

  const terminalMode = () => state.signer === 'none';
  const dialogIdle = () => $('action').open && !dialog.running && !dialog.finished;

  function fieldValues() {
    const values = {};
    for (const input of $('action-fields').querySelectorAll('input')) values[input.name] = input.value;
    return values;
  }

  function setCheck(text, kind) {
    const node = $('action-check');
    node.textContent = text || '';
    node.className = kind || '';
  }

  function openAction(action) {
    if (!state.snap) return;
    const box = $('action');
    if (dialog.running) {
      if (!box.open) box.showModal();
      return;
    }
    dialog.action = action;
    dialog.finished = false;
    dialog.note = '';
    $('action-title').textContent = action.title;
    $('action-fields').replaceChildren(
      ...action.fields.map((field) => {
        const input = el('input', { type: 'text', name: field.name, value: field.value, placeholder: field.placeholder, spellcheck: 'false', autocomplete: 'off', inputmode: field.suffix ? 'decimal' : null });
        input.addEventListener('input', () => {
          dialog.note = '';
          recompute(true);
        });
        const max = field.max && el('button', { class: 'btn small', type: 'button', text: 'Max' });
        if (max) {
          max.addEventListener('click', () => {
            input.value = field.max();
            dialog.note = '';
            recompute(false);
          });
        }
        return el(
          'label',
          { class: 'field' },
          el('span', { text: field.label }),
          el('span', { class: 'with-suffix' }, input, field.suffix && el('span', { class: 'muted small', text: field.suffix }), max),
          field.hint && el('span', { class: 'hint', text: field.hint }),
        );
      }),
    );
    recompute(false);
    if (!box.open) box.showModal();
    const first = $('action-fields').querySelector('input');
    if (first) {
      first.focus();
      first.select();
    }
  }

  /** Work out the transactions for what is typed, show them, and dry-run the first one. */
  function recompute(debounce) {
    const send = $('action-send');
    const account = currentAccount();
    const note = dialog.note ? dialog.note + ' ' : '';
    clearTimeout(dialog.timer);
    dialog.checkSeq++;
    dialog.planAccount = account;
    try {
      dialog.plan = dialog.action.plan(fieldValues(), state.snap, account);
    } catch (error) {
      dialog.plan = null;
      $('action-body').replaceChildren();
      $('action-steps').replaceChildren();
      setCheck(note + (error instanceof InputError ? error.message : explain(error)), 'bad');
      renderDialogButtons();
      return;
    }
    const plan = dialog.plan;
    $('action-body').replaceChildren(
      ...plan.body.map((line) => (typeof line === 'string' ? el('p', { text: line }) : el('p', { class: 'caution', text: line.caution }))),
    );
    const options = { rpcUrl: state.cfg.rpcUrl, account: keystoreName() };
    dialog.commands = plan.steps.map((tx) => C.castCommand(tx, options));
    dialog.statusNodes = [];
    $('action-steps').replaceChildren(
      ...plan.steps.map((tx) => {
        const status = el('span', { class: 'pill', hidden: true });
        dialog.statusNodes.push(status);
        const command = C.castCommand(tx, options);
        const copy = el('button', { class: 'btn small', type: 'button', text: 'Copy', 'aria-label': 'Copy the command for: ' + tx.label });
        copy.addEventListener('click', () => copyText(command, copy));
        return el(
          'li',
          null,
          // The label spells out the value as the page understood it ("Set max slippage to 0.5%").
          el('div', { class: 'step-head' }, el('span', { class: 'label', text: tx.label }), status),
          el('div', { class: 'cmd' }, el('code', { text: command }), copy),
        );
      }),
    );
    renderDialogButtons();
    send.disabled = true; // until the dry run answers
    if (!account) {
      // "Browser wallet" chosen but not connected: there is nobody to dry-run as.
      setCheck(note + 'Connect the wallet first, with the button in the top bar.', 'bad');
      return;
    }
    setCheck(note + 'Checking with the chain…', note ? 'bad' : '');
    const seq = dialog.checkSeq;
    dialog.timer = setTimeout(async () => {
      if (dialog.action.settled) {
        let message = null;
        try {
          message = await dialog.action.settled(fieldValues());
        } catch (e) {
          /* fall through to the dry run, which reports what is wrong */
        }
        if (seq !== dialog.checkSeq || dialog.running) return;
        if (message) {
          if (dialog.action.done) dialog.action.done(fieldValues());
          dialog.finished = true;
          $('action-steps').replaceChildren();
          renderDialogButtons();
          setCheck(message, 'good');
          refresh();
          return;
        }
      }
      const result = await C.simulate(state.client, account, plan.steps[0]);
      if (seq !== dialog.checkSeq || dialog.running) return;
      const many = plan.steps.length > 1;
      if (result.ok) {
        const who = terminalMode() ? ' if sent from ' + C.shortAddress(account) : '';
        const next = terminalMode() ? ' Run the command' + (many ? 's' : '') + ' above in a terminal, then press Refresh.' : '';
        setCheck(note + (many ? 'The first step would go through' : 'This would go through') + who + '.' + next, note ? 'bad' : 'good');
        send.disabled = false;
      } else {
        setCheck(note + 'This would fail: ' + explain(result.error), 'bad');
      }
    }, debounce ? 300 : 0);
  }

  function renderDialogButtons() {
    const send = $('action-send');
    const cancel = $('action-cancel');
    const steps = dialog.plan ? dialog.plan.steps.length : 0;
    send.hidden = !canSend() || dialog.finished;
    // With no signer the dialog is a list of commands: offer them in one piece, and the name they sign with.
    $('action-copy-all').hidden = !terminalMode() || dialog.finished || steps < 2;
    $('action-keystore-row').hidden = !terminalMode() || dialog.finished || steps === 0;
    if (document.activeElement !== $('action-keystore')) $('action-keystore').value = keystoreName();
    send.textContent = steps > 1 ? 'Send ' + steps + ' transactions' : 'Send';
    send.disabled = !dialog.plan || dialog.running;
    cancel.textContent = dialog.finished || !canSend() ? 'Close' : 'Cancel';
    for (const input of $('action-fields').querySelectorAll('input, button')) input.disabled = dialog.running || dialog.finished;
    // While transactions are going out, the network, the signer and the connection stay as they are.
    for (const id of ['network', 'signer', 'set-save']) $(id).disabled = dialog.running;
  }

  function setStepStatus(index, text, kind) {
    const node = dialog.statusNodes[index];
    if (!node) return;
    node.hidden = false;
    node.textContent = text;
    node.className = 'pill' + (kind ? ' ' + kind : '');
  }

  async function runAction() {
    const plan = dialog.plan;
    const action = dialog.action;
    const account = currentAccount();
    if (!plan || dialog.running || dialog.finished || !canSend()) return;
    // The page only ever sends to the test networks it lists.
    if (!Object.hasOwn(C.NETWORKS, String(state.net.chainId)) || !state.snap || state.snap.chainId !== state.net.chainId) return;
    // The plan (and its dry run) was made for one account. If another is selected now, work it out again first.
    if (!C.sameAddress(account, dialog.planAccount)) {
      dialog.note = 'The account changed, so this was worked out again.';
      recompute(false);
      return;
    }

    const values = fieldValues();
    // Everything below uses the connection as it is now, even if the dialog is closed meanwhile.
    const client = state.client;
    const net = state.net;
    const viaWallet = state.signer === 'wallet';
    const transport = signerTransport();
    dialog.running = true;
    dialog.checkSeq++;
    dialog.note = '';
    renderDialogButtons();
    setCheck('');
    let allDone = true;
    let unconfirmed = false;

    for (let i = 0; i < plan.steps.length; i++) {
      const tx = plan.steps[i];
      let entry = null;
      try {
        setStepStatus(i, 'Checking');
        if (state.client !== client || state.net !== net) throw new Error('The connection changed. Nothing more was sent.');
        if (viaWallet) await ensureWalletReady(account);
        const check = await C.simulate(client, account, tx);
        if (!check.ok) throw check.error;
        setStepStatus(i, viaWallet ? 'Confirm in the wallet' : 'Sending', 'warn');
        const hash = await C.sendTransaction(transport, client, account, tx);
        entry = logEntry(tx.label);
        entry.hash = hash;
        setStepStatus(i, 'Waiting for the chain', 'warn');
        renderActivity();
        const result = await C.waitForReceipt(client, hash);
        if (!result.ok) throw new Error('The transaction was included but reverted.');
        entry.status = 'ok';
        setStepStatus(i, 'Done', 'good');
      } catch (error) {
        const reason = explain(error);
        if (!entry) entry = logEntry(tx.label);
        allDone = false;
        if (error && error.code === 'UNCONFIRMED') {
          // Sent, outcome unknown: it may still be included, so it is not offered again.
          unconfirmed = true;
          entry.reason = reason;
          setStepStatus(i, 'Not confirmed', 'warn');
        } else {
          entry.status = 'failed';
          entry.reason = reason;
          setStepStatus(i, 'Failed', 'bad');
        }
        dialog.note = reason;
        break;
      } finally {
        renderActivity();
      }
    }

    if (allDone && action.done) action.done(values);
    await refresh();
    dialog.running = false;
    dialog.finished = allDone || unconfirmed;
    if (allDone) {
      dialog.note = '';
      setCheck('Done.', 'good');
      renderDialogButtons();
    } else if (unconfirmed) {
      setCheck(dialog.note, 'bad');
      renderDialogButtons();
    } else {
      // Work the plan out again from what the chain says now, so a step that
      // already went through (an approval, one of several prices) is not sent twice.
      recompute(false);
    }
  }

  // --------------------------------------------------------------- wiring

  function fillConnectionForm() {
    const saved = netSettings(state.net.chainId);
    $('set-rpc').value = saved.rpcUrl || '';
    $('set-rpc').placeholder = state.net.rpcUrl;
    $('set-vault').value = saved.vault || '';
    $('set-vault').placeholder = (!saved.vault && state.cfg.vault) || '0x…';
    $('set-keystore').value = keystoreName();
    $('set-watch').value = saved.watch || '';
    $('set-watch').placeholder = '0x…';
    $('set-status').textContent = '';
  }

  async function saveConnectionForm() {
    const status = $('set-status');
    if (dialog.running) return;
    const rpc = $('set-rpc').value.trim();
    const vault = $('set-vault').value.trim();
    const keystore = $('set-keystore').value.trim();
    const watch = $('set-watch').value.trim();
    if (rpc && !validRpcUrl(rpc)) return void (status.textContent = 'The RPC URL has to start with http:// or https://.');
    if (vault && !C.isAddress(vault)) return void (status.textContent = 'The vault address is not an address.');
    if (watch && !C.isAddress(watch)) return void (status.textContent = 'The watch address is not an address.');
    if (keystore && !validKeystoreName(keystore)) return void (status.textContent = 'The keystore name may only contain letters, digits, dots, dashes and underscores.');
    save('net:' + state.net.chainId, { rpcUrl: rpc || null, vault: vault ? vault.toLowerCase() : null, watch: watch ? watch.toLowerCase() : null });
    save('keystore', keystore || null);
    await start();
    status.textContent = 'Saved.';
  }

  /** (Re)loads everything for the chosen network. A later call overtakes an earlier one still in flight. */
  async function start() {
    const seq = ++state.startSeq;
    state.readSeq++; // whatever is being read belongs to the previous configuration
    const net = state.net;
    let config;
    try {
      config = await resolveConfig(net);
    } catch (error) {
      if (seq !== state.startSeq) return;
      state.snap = null;
      state.error = error;
      render();
      return;
    }
    if (seq !== state.startSeq) return;
    state.cfg = config;
    state.client = C.createClient(config.rpcUrl);
    state.snap = null;
    state.error = null;
    for (const part of Object.keys(shown)) delete shown[part];

    await detectSigners();
    if (seq !== state.startSeq) return;
    fillConnectionForm();
    render();
    const found = config.vault ? C.discoverStocks(state.client, config.vault) : Promise.resolve([]);
    await refresh();
    // Stocks allowed outside this page (or a vault typed in by hand) show up where the node can search its logs.
    const merged = C.mergeStocks(config.stocks, await found);
    if (config === state.cfg && merged.length !== config.stocks.length) {
      config.stocks = merged;
      await refresh();
    }
  }

  function init() {
    const select = $('network');
    select.replaceChildren(...Object.values(C.NETWORKS).map((n) => el('option', { value: String(n.chainId), text: n.name })));
    pickNetwork(load('network', 84532));
    select.value = String(state.net.chainId);
    select.addEventListener('change', async () => {
      pickNetwork(Number(select.value));
      await start();
    });

    $('signer').addEventListener('change', async (event) => {
      state.signer = event.target.value;
      state.signerChosen = true;
      save('signer:' + state.net.chainId, state.signer);
      renderSignerSelect();
      await refresh();
      if (dialogIdle()) recompute(false);
    });

    $('connect').addEventListener('click', async () => {
      try {
        state.walletAccounts = (await window.ethereum.request({ method: 'eth_requestAccounts' })).filter(C.isAddress);
      } catch (error) {
        state.error = error;
      }
      await refresh();
      if (dialogIdle()) recompute(false);
    });

    if (window.ethereum && window.ethereum.on) {
      window.ethereum.on('accountsChanged', async (accounts) => {
        state.walletAccounts = (Array.isArray(accounts) ? accounts : []).filter(C.isAddress);
        await refresh();
        // An open dialog was worked out for the previous account.
        if (dialogIdle()) recompute(false);
      });
    }

    $('refresh').addEventListener('click', async () => {
      // A local node started after the page was opened: look for its accounts again.
      if (state.net.nodeAccounts && !state.nodeAccounts.length && !dialog.running) await detectSigners();
      await refresh();
    });
    $('allow-stock').addEventListener('click', () => openAction(actAllow(null, null)));
    $('faucet').addEventListener('click', () => openAction(actFaucet()));
    $('deposit').addEventListener('click', () => openAction(actDeposit()));
    $('redeem').addEventListener('click', () => openAction(actRedeem()));
    $('set-save').addEventListener('click', saveConnectionForm);

    $('action-send').addEventListener('click', runAction);
    $('action-copy-all').addEventListener('click', (event) => copyText(dialog.commands.join(' && \\\n'), event.target));
    $('action-keystore').addEventListener('input', (event) => {
      const name = event.target.value.trim();
      if (!validKeystoreName(name)) return; // keep the last good name until this one is usable
      save('keystore', name);
      $('set-keystore').value = name;
      recompute(true);
    });
    $('action-cancel').addEventListener('click', () => $('action').close());
    // Enter in a field sends, the same as the button.
    $('action').querySelector('form').addEventListener('submit', (event) => {
      event.preventDefault();
      if (!$('action-send').hidden && !$('action-send').disabled) runAction();
    });

    setInterval(() => {
      if (!document.hidden && !dialog.running) refresh();
    }, REFRESH_MS);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !dialog.running) refresh();
    });

    start();
  }

  init();
})();
