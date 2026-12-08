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
forge test          # unit tests (test/StockVault.t.sol) and the end-to-end test
forge test --match-contract E2E -vv --fork-url https://sepolia.base.org
                    # the same end-to-end story against the live deployment (fork, read-only)
forge fmt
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

## Untested or unfinished

- Left out on purpose: fees, timelock / multisig on the manager,
  market-hours rules, a frontend.
- Not audited. No fuzz or invariant tests, no fork tests against a real DEX
  or real Chainlink feeds.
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
