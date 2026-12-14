/*
 * Chain access for the StockVault admin page.
 *
 * No dependencies and no build step. In the browser it defines the global
 * `StockVaultChain`; in Node it is a CommonJS module, so admin/test can run
 * the same code against a local anvil chain.
 *
 * Only JSON-RPC is used. Function selectors are written out by hand (there is
 * no keccak here); admin/test/chain.test.mjs checks every one against `cast sig`.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.StockVaultChain = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ------------------------------------------------------------- networks

  // Testnets and local chains only. The page refuses to send anywhere else.
  const NETWORKS = {
    84532: {
      chainId: 84532,
      name: 'Base Sepolia',
      rpcUrl: 'https://sepolia.base.org',
      explorer: 'https://base-sepolia.blockscout.com',
      currency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      nodeAccounts: false,
      // Used when broadcast/ cannot be read (page opened straight from disk).
      // After a redeploy, update these together with the README table.
      deployment: {
        vault: '0x1565287cbcb2fdcf55b3ee91b8c509a3b4bb5f50',
        stocks: [
          { token: '0xba0c44028fc238a9cab2bd88a414c2267659df4e', feed: '0x2afe5f810acbf55c71a5875799fd0a31dcd39f95' },
          { token: '0xa464a0a931b65732f15e0471ac8f12334908f357', feed: '0x0e5f2c9c0f5aa279dd8d559c061b313bf14eab2c' },
          { token: '0x642ee60cbb416f677beb037292ea7dc2bdd82c7d', feed: '0xf8dacf13dd655ebfffac8725da8c2f799308f0bd' },
        ],
      },
    },
    31337: {
      chainId: 31337,
      name: 'Local anvil',
      rpcUrl: 'http://127.0.0.1:8545',
      explorer: null,
      currency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      // anvil signs for its own test accounts, so no wallet is needed locally.
      nodeAccounts: true,
      deployment: null,
    },
  };

  const ZERO = '0x0000000000000000000000000000000000000000';

  // ------------------------------------------------------------ selectors

  const SELECTORS = {
    // vault, read
    'asset()': '0x38d52e0f',
    'EXCHANGE()': '0xb50e44b8',
    'currentStock()': '0xb96660fc',
    'owner()': '0x8da5cb5b',
    'pendingOwner()': '0xe30c3978',
    'maxPriceAge()': '0x1584410a',
    'maxSlippageBps()': '0xc4aa7395',
    'MAX_SLIPPAGE_BPS()': '0xe229cd76',
    'totalAssets()': '0x01e1d114',
    'totalSupply()': '0x18160ddd',
    'sharePrice()': '0x87269729',
    'feedOf(address)': '0x4b45e8a6',
    'previewRedeem(uint256)': '0x4cdad506',
    // vault, manager
    'switchStock(address)': '0x9dc0fc01',
    'allowStock(address,address)': '0x8f6d0ac1',
    'removeStock(address)': '0x1d7dcba7',
    'setMaxPriceAge(uint256)': '0x56447ce8',
    'setMaxSlippageBps(uint256)': '0x25fc1b3d',
    'transferOwnership(address)': '0xf2fde38b',
    'acceptOwnership()': '0x79ba5097',
    // vault, user
    'deposit(uint256,address)': '0x6e553f65',
    'redeem(uint256,address,address)': '0xba087652',
    // tokens
    'name()': '0x06fdde03',
    'symbol()': '0x95d89b41',
    'decimals()': '0x313ce567',
    'balanceOf(address)': '0x70a08231',
    'allowance(address,address)': '0xdd62ed3e',
    'approve(address,uint256)': '0x095ea7b3',
    'FAUCET_MAX()': '0xb21970f9',
    'faucet(uint256)': '0x57915897',
    // feeds
    'description()': '0x7284e416',
    'latestRoundData()': '0xfeaf968c',
    'setPrice(int256)': '0xf7a30806',
    // Multicall3
    'aggregate3((address,bool,bytes)[])': '0x82ad56cb',
    'getChainId()': '0x3408e470',
    'getBlockNumber()': '0x42cbb15c',
    'getCurrentBlockTimestamp()': '0x0f28c97d',
    'getEthBalance(address)': '0x4d2301cc',
  };

  // Multicall3 lives at this address on most public chains (not on a fresh anvil).
  // Where it exists, a whole page refresh is one or two requests instead of
  // dozens, which is what keeps a rate-limited public RPC happy.
  const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';

  // Custom errors the vault, the mocks and OpenZeppelin can revert with.
  const ERRORS = {
    '0xd92e233d': { name: 'ZeroAddress', types: [] },
    '0xcc0d3fe6': { name: 'StockNotAllowed', types: ['address'] },
    '0xe2ac9fb3': { name: 'StockInUse', types: ['address'] },
    '0xeddb0f12': { name: 'SameStock', types: [] },
    '0xcd215006': { name: 'InvalidPrice', types: ['address'] },
    '0xeb1fe96e': { name: 'StalePrice', types: ['address', 'uint256'] },
    '0x850c6f76': { name: 'SlippageTooHigh', types: [] },
    '0x410508c7': { name: 'InvalidMaxPriceAge', types: [] },
    '0x00bfc921': { name: 'InvalidFeedPrice', types: [] }, // MockPriceFeed.InvalidPrice()
    '0xf8d2906c': { name: 'NotMinter', types: [] },
    '0x1a44b296': { name: 'FaucetLimit', types: [] },
    '0x665c1c57': { name: 'NotListed', types: [] },
    '0x7dd37f70': { name: 'Slippage', types: [] },
    '0x118cdaa7': { name: 'OwnableUnauthorizedAccount', types: ['address'] },
    '0x1e4fbdf7': { name: 'OwnableInvalidOwner', types: ['address'] },
    '0xe450d38c': { name: 'ERC20InsufficientBalance', types: ['address', 'uint256', 'uint256'] },
    '0xfb8f41b2': { name: 'ERC20InsufficientAllowance', types: ['address', 'uint256', 'uint256'] },
    '0x79012fb2': { name: 'ERC4626ExceededMaxDeposit', types: ['address', 'uint256', 'uint256'] },
    '0x284ff667': { name: 'ERC4626ExceededMaxMint', types: ['address', 'uint256', 'uint256'] },
    '0xfe9cceec': { name: 'ERC4626ExceededMaxWithdraw', types: ['address', 'uint256', 'uint256'] },
    '0xb94abeec': { name: 'ERC4626ExceededMaxRedeem', types: ['address', 'uint256', 'uint256'] },
    '0x3ee5aeb5': { name: 'ReentrancyGuardReentrantCall', types: [] },
    '0x5274afe7': { name: 'SafeERC20FailedOperation', types: ['address'] },
  };
  const ERROR_STRING = '0x08c379a0'; // Error(string)
  const ERROR_PANIC = '0x4e487b71'; // Panic(uint256)

  // ------------------------------------------------------------- encoding

  function isAddress(value) {
    return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
  }

  function sameAddress(a, b) {
    return isAddress(a) && isAddress(b) && a.toLowerCase() === b.toLowerCase();
  }

  function paramTypes(signature) {
    const inner = signature.slice(signature.indexOf('(') + 1, -1);
    return inner ? inner.split(',') : [];
  }

  function encodeWord(type, value) {
    if (type === 'address') {
      if (!isAddress(value)) throw new Error('Not an address: ' + value);
      return value.slice(2).toLowerCase().padStart(64, '0');
    }
    if (type === 'uint256' || type === 'int256') {
      const n = BigInt(value);
      const limit = type === 'int256' ? 1n << 255n : 1n << 256n;
      if (n < 0n || n >= limit) throw new Error('Number out of range: ' + value);
      return n.toString(16).padStart(64, '0');
    }
    throw new Error('Unsupported type ' + type);
  }

  /** ABI-encode a call, e.g. encodeCall('switchStock(address)', [stock]). */
  function encodeCall(signature, args) {
    args = args || [];
    const selector = SELECTORS[signature];
    if (!selector) throw new Error('Unknown function ' + signature);
    const types = paramTypes(signature);
    if (types.length !== args.length) throw new Error('Wrong number of arguments for ' + signature);
    return selector + types.map((type, i) => encodeWord(type, args[i])).join('');
  }

  function words(hex) {
    const body = (hex || '0x').slice(2);
    if (body.length === 0 || body.length % 64 !== 0) throw new Error('Unexpected reply from the chain');
    return body.match(/.{64}/g);
  }

  const decodeUint = (hex) => BigInt('0x' + words(hex)[0]);
  const decodeAddress = (hex) => '0x' + words(hex)[0].slice(24);

  function wordToInt(word) {
    const n = BigInt('0x' + word);
    return n >= 1n << 255n ? n - (1n << 256n) : n;
  }

  const MAX_STRING_BYTES = 256;

  /** An ABI string. Refuses a reply whose declared length does not fit its data, and cuts very long ones. */
  function decodeString(hex) {
    const w = words(hex);
    const offset = BigInt('0x' + w[0]);
    if (offset % 32n !== 0n || offset / 32n >= BigInt(w.length)) throw new Error('Unexpected reply from the chain');
    const start = Number(offset / 32n);
    const declared = BigInt('0x' + w[start]);
    const data = w.slice(start + 1).join('');
    if (declared * 2n > BigInt(data.length)) throw new Error('Unexpected reply from the chain');
    const length = Math.min(Number(declared), MAX_STRING_BYTES);
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i++) bytes[i] = parseInt(data.slice(i * 2, i * 2 + 2), 16);
    return new TextDecoder().decode(bytes);
  }

  /** latestRoundData() -> { answer, updatedAt } */
  function decodeRound(hex) {
    const w = words(hex);
    return { answer: wordToInt(w[1]), updatedAt: BigInt('0x' + w[3]) };
  }

  const hexWord = (n) => BigInt(n).toString(16).padStart(64, '0');

  /** Calldata for Multicall3.aggregate3 over `calls` = [{ to, data }], each allowed to fail. */
  function encodeAggregate3(calls) {
    const tuples = calls.map(({ to, data }) => {
      const bytes = data.slice(2);
      const padded = bytes.padEnd(Math.ceil(bytes.length / 64) * 64, '0');
      return encodeWord('address', to) + hexWord(1) + hexWord(0x60) + hexWord(bytes.length / 2) + padded;
    });
    let offset = calls.length * 32;
    const heads = tuples.map((tuple) => {
      const head = hexWord(offset);
      offset += tuple.length / 2;
      return head;
    });
    return SELECTORS['aggregate3((address,bool,bytes)[])'] + hexWord(0x20) + hexWord(calls.length) + heads.join('') + tuples.join('');
  }

  /** The reply of aggregate3: [{ success, data }] in call order. */
  function decodeAggregate3(hex) {
    const body = (hex || '0x').slice(2);
    const at = (byte) => {
      const word = body.slice(byte * 2, byte * 2 + 64);
      if (word.length !== 64) throw new Error('Unexpected reply from the chain');
      const n = BigInt('0x' + word);
      if (n > BigInt(body.length)) throw new Error('Unexpected reply from the chain');
      return Number(n);
    };
    const array = at(0);
    const count = at(array);
    const base = array + 32;
    const out = [];
    for (let i = 0; i < count; i++) {
      const tuple = base + at(base + i * 32);
      const bytes = tuple + at(tuple + 32);
      const length = at(bytes);
      const data = body.slice((bytes + 32) * 2, (bytes + 32 + length) * 2);
      if (data.length !== length * 2) throw new Error('Unexpected reply from the chain');
      out.push({ success: at(tuple) === 1, data: '0x' + data });
    }
    return out;
  }

  // -------------------------------------------------------------- numbers

  /**
   * "1,234.5" with `decimals` = 6 -> 1234500000n. Throws on bad input.
   * A comma is only taken as a thousands separator in its proper place;
   * "0,5" is refused instead of being read as 5.
   */
  function parseUnits(text, decimals) {
    let clean = String(text).trim().replace(/[_\s]/g, '');
    if (clean.includes(',')) {
      if (!/^\d{1,3}(,\d{3})+(\.\d*)?$/.test(clean)) throw new Error('Use a dot for decimals');
      clean = clean.replace(/,/g, '');
    }
    if (!/^\d*\.?\d*$/.test(clean) || !/\d/.test(clean)) throw new Error('Enter a number');
    const [whole, frac = ''] = clean.split('.');
    if (frac.length > decimals) throw new Error('At most ' + decimals + ' decimal places');
    return BigInt((whole || '0') + frac.padEnd(decimals, '0'));
  }

  /**
   * 1234500000n with `decimals` = 6 -> "1,234.5".
   * Digits past `maxFraction` are cut, or rounded half up with `round: true`.
   */
  function formatUnits(value, decimals, options) {
    const { maxFraction = 4, minFraction = 0, group = true, round = false } = options || {};
    let n = BigInt(value);
    const negative = n < 0n;
    if (negative) n = -n;
    if (round && decimals > maxFraction) {
      const unit = 10n ** BigInt(decimals - maxFraction);
      n = ((n + unit / 2n) / unit) * unit;
    }
    const digits = n.toString().padStart(decimals + 1, '0');
    let whole = digits.slice(0, digits.length - decimals);
    let frac = digits.slice(digits.length - decimals).slice(0, maxFraction).replace(/0+$/, '');
    frac = frac.padEnd(minFraction, '0');
    if (group) whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (negative ? '-' : '') + whole + (frac ? '.' + frac : '');
  }

  function shortAddress(address) {
    return isAddress(address) ? address.slice(0, 6) + '…' + address.slice(-4) : String(address);
  }

  /** 93784 -> "1d 2h", 90 -> "1m 30s": the two largest units that are not zero. */
  function formatDuration(seconds) {
    let s = Math.max(0, Math.floor(Number(seconds)));
    if (s < 60) return s + 's';
    const units = [['d', 86400], ['h', 3600], ['m', 60], ['s', 1]];
    const parts = [];
    for (const [label, size] of units) {
      const count = Math.floor(s / size);
      if (count) parts.push(count + label);
      s -= count * size;
      if (parts.length === 2) break;
    }
    return parts.join(' ');
  }

  /** USDC value of `amount` stock tokens at the feed price, rounded down like the vault. */
  function stockToUsdc(amount, price, stockDecimals, feedDecimals, usdcDecimals) {
    if (price <= 0n) return 0n;
    return (amount * price) / 10n ** BigInt(stockDecimals + feedDecimals - usdcDecimals);
  }

  function usdcToStock(amount, price, stockDecimals, feedDecimals, usdcDecimals) {
    if (price <= 0n) return 0n;
    return (amount * 10n ** BigInt(stockDecimals + feedDecimals - usdcDecimals)) / price;
  }

  // ------------------------------------------------------------------ rpc

  class RpcError extends Error {
    constructor(error) {
      super((error && error.message) || 'RPC error');
      this.name = 'RpcError';
      this.code = error && error.code;
      this.data = error && error.data;
    }
  }

  /** Minimal JSON-RPC client over fetch. `batch` sends many calls in few HTTP requests. */
  function createClient(url, fetchImpl) {
    const doFetch = fetchImpl || ((...a) => fetch(...a));
    let nextId = 1;

    async function post(body) {
      // A public endpoint answers 429 when asked too fast: wait a little and ask again.
      for (let attempt = 0; ; attempt++) {
        let response;
        try {
          response = await doFetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
        } catch (e) {
          throw new RpcError({ message: 'Cannot reach ' + url });
        }
        if (response.status === 429 && attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
          continue;
        }
        if (!response.ok) {
          const message = response.status === 429 ? 'The RPC is rate limiting this page. Try again in a moment.' : 'RPC answered HTTP ' + response.status;
          throw new RpcError({ message, code: response.status });
        }
        return response.json();
      }
    }

    async function request(method, params) {
      const reply = await post({ jsonrpc: '2.0', id: nextId++, method, params: params || [] });
      if (reply.error) throw new RpcError(reply.error);
      return reply.result;
    }

    /** @returns one `{ result }` or `{ error }` per request, in order. */
    async function batch(requests, chunkSize) {
      const size = chunkSize || 25;
      const out = [];
      for (let start = 0; start < requests.length; start += size) {
        const body = requests.slice(start, start + size).map((r) => ({
          jsonrpc: '2.0',
          id: nextId++,
          method: r.method,
          params: r.params || [],
        }));
        const reply = await post(body);
        if (!Array.isArray(reply)) throw new RpcError(reply.error || { message: 'RPC does not accept batches' });
        const byId = new Map(reply.map((item) => [item.id, item]));
        for (const item of body) {
          const answer = byId.get(item.id);
          if (!answer) out.push({ error: { message: 'No answer' } });
          else if (answer.error) out.push({ error: answer.error });
          else out.push({ result: answer.result });
        }
      }
      return out;
    }

    let multicall = null;
    /** Whether Multicall3 is deployed on this chain. Asked once. */
    function hasMulticall() {
      if (!multicall) {
        multicall = request('eth_getCode', [MULTICALL3, 'latest']).then(
          (code) => typeof code === 'string' && code.length > 2,
          () => {
            multicall = null; // ask again next time
            return false;
          },
        );
      }
      return multicall;
    }

    return { url, request, batch, hasMulticall };
  }

  /**
   * Collects named reads and runs them together: as one Multicall3 call where
   * that contract exists, otherwise as a JSON-RPC batch.
   * run() returns { values: { key: value | null }, errors: { key: error } }.
   */
  function createReader(client) {
    const entries = []; // { key, to, data, decode, batch }
    const add = (key, to, data, decode, batch) => entries.push({ key, to, data, decode, batch });
    const asNumber = (hex) => Number(BigInt(hex));

    return {
      call(key, to, signature, args, decode) {
        add(key, to, encodeCall(signature, args), decode);
      },
      chainId(key) {
        add(key, MULTICALL3, encodeCall('getChainId()'), (h) => Number(decodeUint(h)), { method: 'eth_chainId', params: [], decode: asNumber });
      },
      blockNumber(key) {
        add(key, MULTICALL3, encodeCall('getBlockNumber()'), (h) => Number(decodeUint(h)), { method: 'eth_blockNumber', params: [], decode: asNumber });
      },
      blockTime(key) {
        add(key, MULTICALL3, encodeCall('getCurrentBlockTimestamp()'), (h) => Number(decodeUint(h)), {
          method: 'eth_getBlockByNumber',
          params: ['latest', false],
          decode: (block) => asNumber(block.timestamp),
        });
      },
      ethBalance(key, account) {
        add(key, MULTICALL3, encodeCall('getEthBalance(address)', [account]), decodeUint, {
          method: 'eth_getBalance',
          params: [account, 'latest'],
          decode: (hex) => BigInt(hex),
        });
      },
      async run() {
        const values = {};
        const errors = {};
        const settle = (entry, raw, decode) => {
          try {
            values[entry.key] = decode ? decode(raw) : raw;
          } catch (e) {
            values[entry.key] = null;
            errors[entry.key] = { message: e.message };
          }
        };

        if (await client.hasMulticall()) {
          const reply = await client.request('eth_call', [{ to: MULTICALL3, data: encodeAggregate3(entries) }, 'latest']);
          decodeAggregate3(reply).forEach((answer, i) => {
            const entry = entries[i];
            if (answer.success) return settle(entry, answer.data, entry.decode);
            values[entry.key] = null;
            errors[entry.key] = { message: 'execution reverted', data: answer.data };
          });
          return { values, errors };
        }

        const requests = entries.map((entry) =>
          entry.batch
            ? { method: entry.batch.method, params: entry.batch.params }
            : { method: 'eth_call', params: [{ to: entry.to, data: entry.data }, 'latest'] },
        );
        (await client.batch(requests)).forEach((answer, i) => {
          const entry = entries[i];
          if (answer.error) {
            values[entry.key] = null;
            errors[entry.key] = answer.error;
            return;
          }
          settle(entry, answer.result, entry.batch ? entry.batch.decode : entry.decode);
        });
        return { values, errors };
      },
    };
  }

  // --------------------------------------------------------------- errors

  /** Digs the revert bytes out of whatever shape a node or wallet reports them in. */
  function findRevertData(error, depth) {
    depth = depth || 0;
    if (!error || depth > 4) return null;
    if (typeof error === 'string') return /^0x[0-9a-fA-F]{8}([0-9a-fA-F]{64})*$/.test(error) ? error : null;
    if (typeof error !== 'object') return null;
    for (const key of ['data', 'error', 'originalError', 'cause', 'info']) {
      const found = findRevertData(error[key], depth + 1);
      if (found) return found;
    }
    return null;
  }

  /**
   * Turns a failed call into a sentence a person can act on.
   * @param nameOf optional (address) => label, used to name tokens.
   */
  function explainError(error, nameOf) {
    try {
      return explainErrorUnsafe(error, nameOf);
    } catch (e) {
      // Revert data that names a known error but is cut short, or anything else unexpected.
      return 'The transaction would revert.';
    }
  }

  function explainErrorUnsafe(error, nameOf) {
    const label = (address) => (nameOf && nameOf(address)) || shortAddress(address);
    const data = findRevertData(error);
    if (data) {
      const selector = data.slice(0, 10).toLowerCase();
      const body = '0x' + data.slice(10);
      if (selector === ERROR_STRING) {
        try {
          return decodeString(body);
        } catch (e) {
          return 'The transaction would revert.';
        }
      }
      if (selector === ERROR_PANIC) return 'The contract hit an internal error (panic ' + decodeUint(body) + ').';
      const known = ERRORS[selector];
      if (known) {
        const w = known.types.length ? words(body) : [];
        const arg = (i) => (known.types[i] === 'address' ? '0x' + w[i].slice(24) : BigInt('0x' + w[i]));
        switch (known.name) {
          case 'StalePrice':
            return 'The price of ' + label(arg(0)) + ' is stale. Refresh it first.';
          case 'InvalidPrice':
            return 'The price feed of ' + label(arg(0)) + ' returned an invalid price.';
          case 'StockNotAllowed':
            return label(arg(0)) + ' is not on the allowlist.';
          case 'StockInUse':
            return label(arg(0)) + ' is what the pool holds now. Switch away from it first.';
          case 'SameStock':
            return 'The pool is already there.';
          case 'SlippageTooHigh':
            return 'Slippage cannot be set above the 5% cap.';
          case 'InvalidMaxPriceAge':
            return 'The maximum price age cannot be zero.';
          case 'InvalidFeedPrice':
            return 'A price must be greater than zero.';
          case 'ZeroAddress':
            return 'An address is missing.';
          case 'Slippage':
            return 'The trade would fill outside the slippage limit.';
          case 'NotListed':
            return 'The exchange does not list this stock.';
          case 'NotMinter':
            return 'The exchange is not allowed to mint this token.';
          case 'FaucetLimit':
            return 'That is more than the faucet gives in one call.';
          case 'OwnableUnauthorizedAccount':
            return shortAddress(arg(0)) + ' is not the owner of this contract.';
          case 'OwnableInvalidOwner':
            return 'That address cannot be the owner.';
          case 'ERC20InsufficientBalance':
            return 'Balance too low for this amount.';
          case 'ERC20InsufficientAllowance':
            return 'The vault is not approved to take that much.';
          case 'ERC4626ExceededMaxRedeem':
          case 'ERC4626ExceededMaxWithdraw':
            return 'That is more than this account holds.';
          case 'ERC4626ExceededMaxDeposit':
          case 'ERC4626ExceededMaxMint':
            return 'That is more than the vault accepts.';
          default:
            return 'The transaction would revert (' + known.name + ').';
        }
      }
      return 'The transaction would revert (' + selector + ').';
    }
    if (error && error.code === 4001) return 'Rejected in the wallet.';
    const message = error && (error.shortMessage || error.message);
    return message ? String(message).slice(0, 240) : 'Something went wrong.';
  }

  // ----------------------------------------------------------- deployment

  /** The transactions of a broadcast file, whatever shape the file turns out to have. */
  function transactionsOf(json) {
    const list = json && Array.isArray(json.transactions) ? json.transactions : [];
    return list.filter((t) => t && typeof t === 'object');
  }

  /** Every allowStock(stock, feed) call made on `vault` in a Foundry broadcast file. */
  function parseAllowedStocks(json, vault) {
    const stocks = [];
    for (const t of transactionsOf(json)) {
      if (t.function !== 'allowStock(address,address)' || !sameAddress(t.contractAddress, vault)) continue;
      const [token, feed] = Array.isArray(t.arguments) ? t.arguments : [];
      if (isAddress(token) && isAddress(feed)) stocks.push({ token: token.toLowerCase(), feed: feed.toLowerCase() });
    }
    return stocks;
  }

  /** Reads the vault and its stocks out of the broadcast file of script/Deploy.s.sol. */
  function parseBroadcast(json) {
    const txs = transactionsOf(json);
    const created = txs.find((t) => t.transactionType === 'CREATE' && t.contractName === 'StockVault');
    if (!created || !isAddress(created.contractAddress)) return null;
    const vault = created.contractAddress.toLowerCase();
    return { vault, stocks: parseAllowedStocks(json, vault) };
  }

  /** Joins stock lists, first mention of a token wins. */
  function mergeStocks(...lists) {
    const seen = new Map();
    for (const list of lists) {
      for (const stock of Array.isArray(list) ? list : []) {
        if (!stock || !isAddress(stock.token) || sameAddress(stock.token, ZERO)) continue;
        const token = stock.token.toLowerCase();
        if (!seen.has(token)) seen.set(token, { token, feed: isAddress(stock.feed) ? stock.feed.toLowerCase() : null });
      }
    }
    return [...seen.values()];
  }

  const STOCK_ALLOWED_TOPIC = '0x7f6e14a2b7891079ab2ae4853916c554fc4a7cbe42fd58af57d75a48fc0e54db'; // StockAllowed(address,address)

  /**
   * Every stock the vault has ever allowed, from its event log.
   * Best effort: public RPCs refuse to search more than a few hundred blocks,
   * and then this quietly returns nothing. It works on anvil, which is where a
   * vault is most likely to have been set up by hand.
   */
  async function discoverStocks(client, vault) {
    try {
      const logs = await client.request('eth_getLogs', [
        { address: vault, topics: [STOCK_ALLOWED_TOPIC], fromBlock: '0x0', toBlock: 'latest' },
      ]);
      const found = [];
      for (const log of logs) {
        if (!log.topics || log.topics.length !== 3) continue;
        found.push({ token: '0x' + log.topics[1].slice(26), feed: '0x' + log.topics[2].slice(26) });
      }
      // the newest feed for a token wins
      return mergeStocks(found.reverse()).reverse();
    } catch (e) {
      return [];
    }
  }

  // ---------------------------------------------------------------- state

  /**
   * Reads everything the page shows, in two batched round trips.
   *
   * @param client  from createClient()
   * @param config  { vault, stocks: [{ token, feed }] }
   * @param account optional address whose balances are read too
   * @param nowSeconds optional wall clock, for tests
   */
  async function readState(client, config, account, nowSeconds) {
    const vault = config.vault;
    if (!isAddress(vault)) throw new Error('No vault address set');
    const known = mergeStocks(config.stocks);

    const first = createReader(client);
    first.chainId('chainId');
    first.blockNumber('blockNumber');
    first.blockTime('blockTime');
    first.call('asset', vault, 'asset()', [], decodeAddress);
    first.call('exchange', vault, 'EXCHANGE()', [], decodeAddress);
    first.call('currentStock', vault, 'currentStock()', [], decodeAddress);
    first.call('owner', vault, 'owner()', [], decodeAddress);
    first.call('pendingOwner', vault, 'pendingOwner()', [], decodeAddress);
    first.call('maxPriceAge', vault, 'maxPriceAge()', [], decodeUint);
    first.call('maxSlippageBps', vault, 'maxSlippageBps()', [], decodeUint);
    first.call('slippageCapBps', vault, 'MAX_SLIPPAGE_BPS()', [], decodeUint);
    first.call('totalSupply', vault, 'totalSupply()', [], decodeUint);
    first.call('totalAssets', vault, 'totalAssets()', [], decodeUint);
    first.call('sharePrice', vault, 'sharePrice()', [], decodeUint);
    first.call('name', vault, 'name()', [], decodeString);
    first.call('symbol', vault, 'symbol()', [], decodeString);
    first.call('decimals', vault, 'decimals()', [], (h) => Number(decodeUint(h)));
    known.forEach((s, i) => first.call('feedOf' + i, vault, 'feedOf(address)', [s.token], decodeAddress));
    if (account) {
      first.call('shares', vault, 'balanceOf(address)', [account], decodeUint);
      first.ethBalance('ethBalance', account);
    }
    const a = await first.run();
    const v = a.values;

    if (!v.asset || !v.exchange || v.currentStock === null || !v.owner) {
      const error = new Error('No StockVault found at ' + vault + ' on this network.');
      error.code = 'NO_VAULT';
      throw error;
    }

    // A stock the vault holds is always shown, even if it was not in the list.
    const stocks = known.map((s, i) => {
      const onChainFeed = v['feedOf' + i];
      const allowed = !!onChainFeed && !sameAddress(onChainFeed, ZERO);
      return { token: s.token, feed: allowed ? onChainFeed : s.feed, allowed };
    });

    const usdc = v.asset;
    const second = createReader(client);
    second.call('usdcSymbol', usdc, 'symbol()', [], decodeString);
    second.call('usdcDecimals', usdc, 'decimals()', [], (h) => Number(decodeUint(h)));
    second.call('usdcFaucetMax', usdc, 'FAUCET_MAX()', [], decodeUint);
    second.call('usdcIdle', usdc, 'balanceOf(address)', [vault], decodeUint);
    if (account) {
      second.call('usdcBalance', usdc, 'balanceOf(address)', [account], decodeUint);
      second.call('usdcAllowance', usdc, 'allowance(address,address)', [account, vault], decodeUint);
      if (v.shares) second.call('redeemable', vault, 'previewRedeem(uint256)', [v.shares], decodeUint);
    }
    stocks.forEach((s, i) => {
      second.call('symbol' + i, s.token, 'symbol()', [], decodeString);
      second.call('name' + i, s.token, 'name()', [], decodeString);
      second.call('decimals' + i, s.token, 'decimals()', [], (h) => Number(decodeUint(h)));
      second.call('held' + i, s.token, 'balanceOf(address)', [vault], decodeUint);
      second.call('listed' + i, v.exchange, 'feedOf(address)', [s.token], decodeAddress);
      if (s.feed) {
        second.call('round' + i, s.feed, 'latestRoundData()', [], decodeRound);
        second.call('feedDecimals' + i, s.feed, 'decimals()', [], (h) => Number(decodeUint(h)));
        second.call('feedOwner' + i, s.feed, 'owner()', [], decodeAddress);
        second.call('feedName' + i, s.feed, 'description()', [], decodeString);
      }
    });
    const b = await second.run();
    const w = b.values;

    const usdcDecimals = w.usdcDecimals === null ? 6 : w.usdcDecimals;
    const maxPriceAge = v.maxPriceAge === null ? 0n : v.maxPriceAge;
    // The next block is stamped with about the wall clock (or later on a warped local chain).
    const now = Math.max(v.blockTime || 0, nowSeconds || Math.floor(Date.now() / 1000));

    const stockRows = stocks.map((s, i) => {
      const round = w['round' + i];
      const decimals = w['decimals' + i] === null ? 18 : w['decimals' + i];
      const feedDecimals = w['feedDecimals' + i] === null || w['feedDecimals' + i] === undefined ? 8 : w['feedDecimals' + i];
      const price = round ? round.answer : null;
      const updatedAt = round ? Number(round.updatedAt) : null;
      const age = updatedAt === null ? null : Math.max(0, now - updatedAt);
      const held = w['held' + i] || 0n;
      const listedFeed = w['listed' + i];
      return {
        token: s.token,
        symbol: w['symbol' + i] || shortAddress(s.token),
        name: w['name' + i] || '',
        decimals,
        feed: s.feed,
        feedName: w['feedName' + i] || '',
        feedDecimals,
        feedOwner: w['feedOwner' + i] || null,
        allowed: s.allowed,
        // null when the exchange is not the mock and cannot be asked
        listed: listedFeed === null || listedFeed === undefined ? null : !!s.feed && sameAddress(listedFeed, s.feed),
        current: sameAddress(s.token, v.currentStock),
        price,
        updatedAt,
        age,
        stale: age === null || price === null || price <= 0n ? true : BigInt(age) > maxPriceAge,
        held,
        heldValue: price && price > 0n ? stockToUsdc(held, price, decimals, feedDecimals, usdcDecimals) : 0n,
      };
    });

    // An address that is no token at all (say, remembered from an earlier local chain) is not shown.
    for (let i = stockRows.length - 1; i >= 0; i--) {
      if (!stockRows[i].allowed && !stockRows[i].current && w['symbol' + i] === null) stockRows.splice(i, 1);
    }

    const idle = w.usdcIdle || 0n;
    const current = stockRows.find((s) => s.current) || null;
    const parked = sameAddress(v.currentStock, ZERO);
    // What the pool is worth at the last known price, even when the vault itself refuses to say.
    const lastKnownAssets = idle + (current ? current.heldValue : 0n);
    const shareDecimals = v.decimals === null ? 18 : v.decimals;
    const supply = v.totalSupply || 0n;
    // Same formula as ERC-4626 convertToAssets with the vault's 12-decimal offset.
    const offset = 10n ** BigInt(shareDecimals - usdcDecimals);
    const lastKnownSharePrice = (10n ** BigInt(shareDecimals) * (lastKnownAssets + 1n)) / (supply + offset);

    return {
      chainId: v.chainId,
      block: { number: v.blockNumber || 0, timestamp: v.blockTime || 0 },
      now,
      vault: {
        address: vault.toLowerCase(),
        name: v.name || 'StockVault',
        symbol: v.symbol || 'shares',
        decimals: shareDecimals,
        owner: v.owner,
        pendingOwner: v.pendingOwner && !sameAddress(v.pendingOwner, ZERO) ? v.pendingOwner : null,
        exchange: v.exchange,
        currentStock: parked ? null : v.currentStock,
        currentKnown: parked || !!current,
        parked,
        maxPriceAge,
        maxSlippageBps: v.maxSlippageBps === null ? 0n : v.maxSlippageBps,
        slippageCapBps: v.slippageCapBps === null ? 500n : v.slippageCapBps,
        totalSupply: supply,
        // null while the current stock's price is stale: the vault reverts.
        totalAssets: v.totalAssets,
        sharePrice: v.sharePrice,
        lastKnownAssets,
        lastKnownSharePrice,
        // Blocked when the vault refuses to value itself, or will as soon as the next block is
        // stamped: on a quiet local chain the last block can be older than the price limit.
        blocked: v.totalAssets === null || (!!current && current.stale),
        blockedReason: v.totalAssets === null ? a.errors.totalAssets : null,
        idle,
      },
      usdc: {
        address: usdc,
        symbol: w.usdcSymbol || 'USDC',
        decimals: usdcDecimals,
        faucetMax: w.usdcFaucetMax || 0n,
      },
      stocks: stockRows,
      account: account
        ? {
            address: account.toLowerCase(),
            eth: v.ethBalance || 0n,
            usdc: w.usdcBalance || 0n,
            allowance: w.usdcAllowance || 0n,
            shares: v.shares || 0n,
            // null when the price is stale and the vault cannot quote
            redeemable: v.shares ? (w.redeemable === undefined ? null : w.redeemable) : 0n,
            isOwner: sameAddress(account, v.owner),
            isPendingOwner: sameAddress(account, v.pendingOwner),
          }
        : null,
    };
  }

  // -------------------------------------------------------------- actions

  /** One transaction: where it goes, what it calls, and the calldata. */
  function step(label, to, signature, args) {
    if (!isAddress(to)) throw new Error('Not an address: ' + to);
    const data = encodeCall(signature, args || []); // rejects anything that is not an address or a number
    // Store arguments in one canonical spelling; they are later printed into a shell command.
    const types = paramTypes(signature);
    const clean = (args || []).map((x, i) => (types[i] === 'address' ? x.toLowerCase() : BigInt(x).toString()));
    return { label, to: to.toLowerCase(), signature, args: clean, data };
  }

  function shellQuote(text) {
    const s = String(text);
    return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
  }

  /** The same transaction as a Foundry command, for signing with the keystore instead of a wallet. */
  function castCommand(tx, options) {
    const parts = ['cast send', tx.to, '"' + tx.signature + '"', ...tx.args.map(shellQuote)];
    parts.push('--rpc-url', shellQuote(options.rpcUrl));
    parts.push('--account', shellQuote(options.account || 'testnet-deployer'));
    return parts.join(' ');
  }

  /** Dry-runs a transaction. @returns { ok: true } or { ok: false, error } */
  async function simulate(client, from, tx) {
    const call = { to: tx.to, data: tx.data };
    if (from) call.from = from;
    try {
      await client.request('eth_call', [call, 'latest']);
      return { ok: true };
    } catch (error) {
      return { ok: false, error };
    }
  }

  /**
   * Sends one transaction and returns its hash.
   *
   * The gas limit is set here, with headroom, instead of being left to the
   * signer: a node estimates against the latest block, and a write that is
   * free at that block's timestamp (a feed re-set in the same second) costs
   * more one block later.
   *
   * @param signer { request(method, params) } - a wallet, or the node itself on anvil
   */
  async function sendTransaction(signer, client, from, tx) {
    const call = { from, to: tx.to, data: tx.data };
    const estimate = BigInt(await client.request('eth_estimateGas', [call]));
    call.gas = '0x' + ((estimate * 3n) / 2n + 10000n).toString(16);
    return signer.request('eth_sendTransaction', [call]);
  }

  /**
   * Waits until the transaction is in a block. A failed poll is not a failed
   * transaction, so polling just goes on. If nothing is known by the deadline
   * the error has `code: 'UNCONFIRMED'`: sent, outcome not known.
   */
  async function waitForReceipt(client, hash, options) {
    const { timeoutMs = 120000, intervalMs = 1500 } = options || {};
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let receipt = null;
      try {
        receipt = await client.request('eth_getTransactionReceipt', [hash]);
      } catch (e) {
        /* ask again */
      }
      if (receipt) return { ok: receipt.status === '0x1', receipt };
      if (Date.now() > deadline) {
        const error = new Error('Sent, but not confirmed yet. Check it before sending anything again.');
        error.code = 'UNCONFIRMED';
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  return {
    NETWORKS,
    ZERO,
    MULTICALL3,
    encodeAggregate3,
    decodeAggregate3,
    SELECTORS,
    ERRORS,
    isAddress,
    sameAddress,
    encodeCall,
    decodeUint,
    decodeAddress,
    decodeString,
    decodeRound,
    parseUnits,
    formatUnits,
    formatDuration,
    shortAddress,
    stockToUsdc,
    usdcToStock,
    RpcError,
    createClient,
    findRevertData,
    explainError,
    parseBroadcast,
    parseAllowedStocks,
    mergeStocks,
    discoverStocks,
    readState,
    step,
    castCommand,
    simulate,
    sendTransaction,
    waitForReceipt,
  };
});
