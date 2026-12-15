# Notes for agents

Read `README.md` first. This file covers what it does not.

## What this is

A testnet prototype asked for as a learning project: an ERC-4626 vault whose
whole pool sits in one stock token at a time, with a manager who can switch
it. Everything stock-side is mocked. It is not meant for mainnet or real
money, and nothing here should move it in that direction without being asked.

## Current state

- Code, tests, CI and the deploy script are committed and pushed to
  `git@github.com:just-Luka/stock-vault.git` (`main`).
- Deployed to Base Sepolia (chain 84532). The live addresses are in the
  README's "Current deployment" section and in
  `broadcast/Deploy.s.sol/84532/run-latest.json`. The vault's source is
  verified on Blockscout.
- Each redeploy creates new addresses. After one, update the README table
  and date, commit the new `broadcast/` files, and check the vault shows as
  verified.
- No releases or tags.

## Commands

```sh
forge build
forge test          # unit, fuzz and invariant tests, the AddStock script test and the end-to-end test
forge test --match-contract E2E -vv --fork-url https://sepolia.base.org
                    # the same end-to-end story against the live deployment (fork, read-only)
forge test --match-contract ChainlinkFork -vv --fork-url https://sepolia.base.org
                    # the vault against a real Chainlink feed (fork, read-only)
forge fmt
sh admin/test/run.sh
                    # admin page tests on a throwaway anvil (port 8546); the browser part needs Chrome
```

Deploy commands are in the README. Deploys need the owner's keystore
password, so prepare the command and let them run it.

## Conventions

- Solidity 0.8.28, optimizer on (200 runs), OpenZeppelin for ERC-20,
  ERC-4626 and ownership. Dependencies are git submodules under `lib/`.
- Mocks live in `src/mocks/`, interfaces in `src/interfaces/`.
- USDC has 6 decimals, stock tokens 18, price feeds 8.
- `test/E2E.t.sol` finds the live contracts by their position in
  `broadcast/Deploy.s.sol/<chain id>/run-latest.json`. If the order of
  transactions in `script/Deploy.s.sol` changes, update the indexes in its
  `setUp()`.
- `broadcast/` is committed for testnets; local (31337) and dry runs are
  ignored.
- Commits are small and logical, with short plain messages saying what was
  added.
- `.github/banner.png` is the README banner, made from `.github/banner.html`
  (how is written at the top of that file). The panel on its right copies
  what the admin page showed in a test run; keep it true to the page.

## Admin page (`admin/`)

- Plain HTML and JavaScript: no packages, no bundler, no build. It has to
  keep working when `index.html` is opened straight from disk, so scripts are
  classic `<script>` files, not ES modules.
- `chain.js` talks to the chain and has no DOM code; it also loads in Node,
  which is how `admin/test/chain.test.mjs` tests it. `app.js` is the page.
- Function selectors in `chain.js` are written out by hand. A test checks
  each against `cast sig`; add new ones to the table and the test covers them.
- Text from the chain, from `broadcast/` and from saved settings goes onto
  the page with `textContent` only. `ui.test.mjs` deploys a token with markup
  in its name to check this.
- The page finds the vault in `broadcast/Deploy.s.sol/<chain id>/` when
  served over http. Opened from disk it uses the Base Sepolia addresses in
  `NETWORKS` in `chain.js`. After a redeploy, update those too; a test fails
  until they match `broadcast/`.
- The vault has no list of its allowed stocks on chain. The page knows them
  from `broadcast/`, from what it allowed itself (browser storage), and from
  the event log where the node allows the search (anvil does, the public
  Base Sepolia RPC does not).
- Reads go through Multicall3 where it is deployed (Base Sepolia), because
  the public RPC rate-limits batches; on anvil they fall back to a JSON-RPC
  batch. Both paths are tested.
- It lists Base Sepolia and local anvil only, and refuses to send anywhere
  else. Do not add a mainnet.

## Untested or unfinished

- Left out on purpose: fees, timelock / multisig on the manager,
  market-hours rules, a frontend for investors (the admin page is for the
  manager).
- Not audited. No fork tests against a real DEX.
- `test/ChainlinkFork.t.sol` uses the real Chainlink ETH / USD feed on Base
  Sepolia as a stand-in, since there are no stock feeds on that testnet. It
  needs `--fork-url` and is skipped otherwise, so CI does not run it. Real
  stock feeds, which only update in market hours, are untested.
- Fuzz and invariant tests run with small settings (256 fuzz runs, 64 x 50
  invariant calls) so CI stays fast. They never send tokens straight to the
  vault during invariant runs; donations are only covered by one fuzz test.
- Known behaviour, kept and pinned by tests in `test/StockVault.fuzz.t.sol`
  rather than changed: `switchStock` does not read any price when the pool
  has nothing to trade, so it works on an empty vault even with stale feeds;
  `sharePrice()` is not a price while no shares exist (one unit of rounding
  dust reads as 2.0), so the admin page shows a dash then.
- The admin page's browser-wallet path is tested with a stand-in wallet in
  headless Chrome, not with a real wallet extension.
- The mock exchange has unlimited liquidity, so slippage and partial fills
  are only exercised through the mock.
- Mock feeds go stale after `maxPriceAge` (1 day); the deployed vault blocks
  deposits, withdrawals and switches until `setPrice()` is called again.

## Identity and publishing

- This is a personal project. Commit as `just-luka` with the email already
  set for this folder (`git config user.email`); do not change it.
- No `Co-Authored-By` or "Generated with" lines in commits.
- Do not use the `gh` CLI to create or change anything. The remote is SSH.
- Keep employer names, other handles and personal facts out of commits and
  files.
- Never commit private keys, keystore files, passwords or `.env` files. Only
  throwaway testnet wallets are used.
- Push only when the owner says to. Never force-push.
- Licence: MIT, holder `just-luka`.
