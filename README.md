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
rules, and a frontend.

## Run it

```sh
forge build
forge test
```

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

Deployed contracts can be viewed at https://sepolia.basescan.org.

#### Current deployment (Base Sepolia, 2 December 2026)

The vault's token is **Lipa Coin (`LIPA`)**, 18 decimals.

| Contract | Address |
|---|---|
| Lipa Coin vault (`StockVault`) | `0xd2378bFc26A76f2De1A02933D5D48CaA8cfF29F7` |
| Mock USDC | `0x01A0E23917667Db33a3540DC2A5397F88d6Be130` |
| Mock exchange | `0x32F164f28c8e237D7B7e8d4813934d63486300e1` |
| mAAPL | `0x537289DA4b0914C64955B9621ED13703a8D000aB` |
| mAAPL price feed | `0xfA9656bB739Dbb898ADBD1B879F70175f0912209` |
| mTSLA | `0xF828013a1Eb2F9c05BDd9D4D480F31a25De7118a` |
| mTSLA price feed | `0x459447e099CeEfBD5505c2C90476b0Baad9e1B27` |
| mNVDA | `0xEB44dd4e6f7B26fa7C5ee155eBf8e156C87c23Cb` |
| mNVDA price feed | `0x6cd4CCC0792BcC82e6dbA0DCa1a4eA99600CC0B7` |

- Manager (owner of the vault, feeds and exchange): `0x9A5934cCA7C2118D8752754dBC0AC3C3B829b8F9`,
  a throwaway testnet wallet in the Foundry keystore as `lipa-testnet-deployer`.
- The vault's source is verified on Blockscout, where its values can be read
  in a browser:
  https://base-sepolia.blockscout.com/address/0xd2378bFc26A76f2De1A02933D5D48CaA8cfF29F7?tab=read_contract
- The mock feeds go stale after `maxPriceAge` (1 day). Call `setPrice()` on a
  feed from the manager wallet to refresh it before depositing, redeeming or
  switching.
- A full deploy cost about 0.00034 test ETH, most of it Base's fee for posting
  data to Ethereum.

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
