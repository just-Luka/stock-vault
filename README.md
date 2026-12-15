<p align="center">
  <img src=".github/banner.png" alt="stock-vault: one vault, one stock at a time. A testnet ERC-4626 fund token with a manager admin page" width="100%">
</p>

# stock-vault

Testnet prototype of a fund token backed by one stock at a time.

Users deposit USDC and receive vault shares. The vault immediately swaps the
USDC into the current stock token, so the share price follows that stock. The
manager can move the whole pool into another allowed stock with `switchStock()`.

**Prototype only.** Not audited. Everything stock-side is mocked. Do not deploy
to a mainnet or use with real money.

## Contracts

| File | What it is |
|---|---|
| `src/StockVault.sol` | The fund token: an ERC-4626 vault (OpenZeppelin) with the switching logic |
| `src/mocks/MockERC20.sol` | Mock USDC (with a faucet) and mock stock tokens |
| `src/mocks/MockPriceFeed.sol` | Price feed with the Chainlink interface; the owner sets the price by hand |
| `src/mocks/MockStockExchange.sol` | Stand-in for a DEX: swaps at the feed price with unlimited liquidity |
| `script/Deploy.s.sol` | Deploys everything, with mAAPL, mTSLA and mNVDA, starting in mAAPL |
| `script/AddStock.s.sol` | Adds one more mock stock to a deployment |
| `admin/` | A page for the manager: see the pool, switch stock, set prices, change the rules |

## How the vault behaves

- **Share price** = (idle USDC + stock balance at feed price) / share supply.
- **Deposit:** USDC in, shares out, USDC swapped into the current stock.
- **Withdraw / redeem:** sells just enough stock to pay out, then burns shares.
- **`switchStock(newStock)`:** manager only. Sells everything and buys `newStock`.
  `address(0)` parks the pool in USDC.
- **Allowlist:** the manager can only switch to stocks added with `allowStock()`.
- **Stale prices:** a feed price older than `maxPriceAge` (default 1 day) blocks
  deposits, withdrawals and switches. With mock feeds, call `setPrice()` again
  to refresh it.
- **Slippage:** every trade must fill within `maxSlippageBps` of the feed price
  (default 0.5%, capped at 5%).

Left out on purpose: fees, timelock / multisig on the manager, market-hours
rules, and a frontend for investors (there is an [admin page](#admin-page) for
the manager).

## Run it

```sh
forge build
forge test
```

`forge test` runs the unit tests, the fuzz tests (`test/StockVault.fuzz.t.sol`),
the invariant tests (`test/invariant/`) and the end-to-end test. The fuzz and
invariant settings in `foundry.toml` are kept small so a run takes a few
seconds; raise them for a longer search, for example
`FOUNDRY_FUZZ_RUNS=20000 forge test --match-contract Fuzz`.

### End-to-end test

`test/E2E.t.sol` plays one story from start to finish: two users deposit, the
price moves, the manager switches AAPL -> TSLA -> NVDA -> USDC -> AAPL, a
stale price blocks trading, and both users redeem. `-vv` prints each step.

```sh
# on a fresh deploy made by script/Deploy.s.sol
forge test --match-contract E2E -vv

# against the contracts already deployed on Base Sepolia
forge test --match-contract E2E -vv --fork-url https://sepolia.base.org
```

The second command runs on a fork: it reads the live contracts (addresses come
from `broadcast/`) but sends nothing to the chain and needs no wallet.

To run the story with real transactions on the testnet, use the manager
wallet (it also owns the mock feeds):

```sh
forge script script/E2E.s.sol --rpc-url https://sepolia.base.org \
  --account <keystore name> --broadcast
```

It deposits 1,000 mUSDC, moves prices, switches AAPL -> TSLA -> NVDA -> USDC ->
AAPL and redeems. Every step is checked in a simulation first, and nothing is
sent if a check fails. It ends with prices back at their deploy values and the
pool in mAAPL. The transactions show up on the vault's Blockscout page.

### Real Chainlink feed

`test/ChainlinkFork.t.sol` runs the vault against a real Chainlink price feed
on a fork of Base Sepolia. Chainlink has no stock feeds on that testnet, so
its ETH / USD feed stands in for one. It checks that a real feed fits the
vault, that the share value follows a new round, and that a feed which stops
updating blocks the vault (the manager cannot refresh a real feed the way a
mock one can).

```sh
forge test --match-contract ChainlinkFork -vv --fork-url https://sepolia.base.org
```

Without `--fork-url` these tests are skipped.

### Local chain

```sh
anvil                       # terminal 1
forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 \
  --private-key <an anvil test key> --broadcast
```

### Base Sepolia (target network)

The vault targets Base, an Ethereum Layer 2, because fees there are a small
fraction of Ethereum mainnet's. Base Sepolia is its free testnet (chain id
84532).

Use a throwaway wallet funded with Base Sepolia test ETH from a faucet. Import
its key into Foundry's encrypted keystore instead of putting it in a file:

```sh
cast wallet import testnet-deployer --interactive
export BASE_SEPOLIA_RPC_URL=https://sepolia.base.org   # public, rate-limited
forge script script/Deploy.s.sol --rpc-url base_sepolia --account testnet-deployer --broadcast
```

Deployed contracts can be viewed at https://base-sepolia.blockscout.com.

#### Current deployment (Base Sepolia, 8 December 2026)

The vault's token is **Lipa Coin (`LIPA`)**, 18 decimals.

| Contract | Address |
|---|---|
| Lipa Coin vault (`StockVault`) | `0x1565287cBcb2fdcf55B3Ee91B8c509a3B4BB5F50` |
| Mock USDC | `0x967F76875A2f52837Bf514633ddA6Cbd2E4b9353` |
| Mock exchange | `0x63a09e32dC10aBe1Ed15BD2F9c933aA91604E23a` |
| mAAPL | `0xBa0C44028fc238A9caB2bd88a414C2267659Df4e` |
| mAAPL price feed | `0x2Afe5f810ACbF55c71A5875799FD0A31dCD39F95` |
| mTSLA | `0xA464a0a931b65732F15E0471AC8F12334908f357` |
| mTSLA price feed | `0x0E5f2C9c0F5aa279dd8d559c061b313bF14EAB2C` |
| mNVDA | `0x642eE60Cbb416f677Beb037292eA7dC2BDd82C7d` |
| mNVDA price feed | `0xf8DACF13dD655EBFfFAC8725Da8c2F799308f0Bd` |

- Manager (owner of the vault, feeds and exchange): `0x0bd3D2BD5be01220891732DAff6d243018F6EAF6`,
  a throwaway testnet wallet kept in the Foundry keystore.
- The vault's source is verified on Blockscout, where its values can be read
  in a browser:
  https://base-sepolia.blockscout.com/address/0x1565287cBcb2fdcf55B3Ee91B8c509a3B4BB5F50?tab=read_contract
- The mock feeds go stale after `maxPriceAge` (1 day). Call `setPrice()` on a
  feed from the manager wallet to refresh it before depositing, redeeming or
  switching.
- A full deploy cost about 0.00005 test ETH.

### Ethereum Sepolia

Same steps, on Ethereum's own testnet:

```sh
export SEPOLIA_RPC_URL=<your rpc url>
forge script script/Deploy.s.sol --rpc-url sepolia --account testnet-deployer --broadcast
```

### Try it with cast

```sh
cast send $USDC  "faucet(uint256)" 1000000000                 # 1,000 mUSDC
cast send $USDC  "approve(address,uint256)" $VAULT 1000000000
cast send $VAULT "deposit(uint256,address)" 1000000000 $ME
cast send $AAPL_FEED "setPrice(int256)" 30000000000           # $300, 8 decimals
cast call $VAULT "sharePrice()(uint256)"                      # 6 decimals
cast send $VAULT "switchStock(address)" $TSLA                 # manager only
cast send $VAULT "redeem(uint256,address,address)" $SHARES $ME $ME
```

(Add `--rpc-url` and `--account` / `--private-key` to each command.)

## Admin page

`admin/index.html` is a small page for the manager. It shows the share price,
the pool and every stock, and has a button for each thing the manager can do:

- switch the pool to another stock, or park it in USDC
- set a mock price, or refresh all prices when they have gone stale
- change the slippage and price-age limits
- allow or remove a stock
- hand the manager role to another address
- as a test investor: get mock USDC, deposit, redeem

It is plain HTML and JavaScript with no dependencies and nothing to build or
install. It only knows Base Sepolia and a local anvil chain.

### Open it

```sh
open admin/index.html
```

That is enough for Base Sepolia: the addresses of the current deployment are
built into the page. To use a local chain, or to have the page read
`broadcast/` itself, serve the repository and open it over http:

```sh
python3 -m http.server 8000 --bind 127.0.0.1
# then open http://127.0.0.1:8000/admin/
```

### Signing

Choose how to sign with **Sign with** in the top bar.

| Choice | What happens |
|---|---|
| Terminal (cast commands) | Each action shows the `cast send` command for it. Copy it, run it with the Foundry keystore, press Refresh. No key goes near the browser. |
| Browser wallet | Shown when a wallet extension is installed. The page sends through it and moves it to the right network first. |
| anvil #0 ... #9 | Local chain only. anvil signs for its own test accounts, so every button works with no wallet. |

Whatever the choice, the page first asks the chain whether the transaction
would go through, and says why if not (stale price, not the manager, above
the slippage cap, and so on). Nothing is sent when that check fails.

The keystore name used in the printed commands is `testnet-deployer` until
you change it, either in the dialog that shows a command or under
**Connection** at the bottom of the page. The RPC URL and the vault address
can be changed there too. These settings stay in the browser.

### Try it on a local chain

```sh
anvil                                             # terminal 1
forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 \
  --unlocked --sender 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 --broadcast
python3 -m http.server 8000 --bind 127.0.0.1      # terminal 2
```

Open http://127.0.0.1:8000/admin/ and pick **Local anvil**. The sender above
is anvil's first test account, which becomes the manager.

### Add a stock

A new mock stock needs a token, a price feed and an exchange listing before
the vault can allow it. `script/AddStock.s.sol` does all of it; run it with
the manager wallet:

```sh
forge script script/AddStock.s.sol \
  --sig "run(string,string,int256)" "Mock Microsoft" mMSFT 45000000000 \
  --rpc-url https://sepolia.base.org --account testnet-deployer --broadcast
```

The price has 8 decimals, so `45000000000` is $450. The new stock shows up on
the admin page when it is served over http. When the page is opened straight
from disk, use **Allow a stock** and paste the two addresses the script
prints; nothing is sent if the stock is already allowed.

### Tests for the page

```sh
sh admin/test/run.sh
```

This starts a throwaway anvil on port 8546, deploys the prototype to it and
runs the Node tests in `admin/test/` (Node 22 or newer, no packages). Where
Chrome is installed it also opens the page headless and clicks through a
deposit, a price change, a switch, the rules, the allowlist and a redemption,
with each of the three ways of signing.

To also read the real deployment through the page's code:

```sh
BASE_SEPOLIA_RPC_URL=https://sepolia.base.org node --test admin/test/chain.test.mjs
```
