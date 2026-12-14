// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {StockVault} from "../../src/StockVault.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockPriceFeed} from "../../src/mocks/MockPriceFeed.sol";
import {MockStockExchange} from "../../src/mocks/MockStockExchange.sol";
import {VaultHandler} from "./VaultHandler.sol";

/// @notice Invariant tests: the fuzzer calls VaultHandler's actions in random
///         order (three users, the manager, moving prices, passing time) and
///         after every call each `invariant_` function below must still hold.
///
///         Nobody sends tokens straight to the vault in these runs; donations
///         are covered in StockVault.fuzz.t.sol.
contract StockVaultInvariantTest is Test {
    uint256 constant VIRTUAL_SHARES = 1e12; // 10 ** _decimalsOffset()

    MockERC20 usdc;
    MockERC20[] stocks;
    MockPriceFeed[] feeds;
    MockStockExchange exchange;
    StockVault vault;
    VaultHandler handler;

    address manager = makeAddr("manager");
    address[] actors;

    function setUp() public {
        vm.warp(1_800_000_000);

        usdc = new MockERC20("Mock USDC", "mUSDC", 6, 100_000e6);
        exchange = new MockStockExchange(usdc);
        usdc.setMinter(address(exchange), true);
        vault = new StockVault(IERC20(address(usdc)), exchange, manager);

        _addStock("mAAPL", 250e8);
        _addStock("mTSLA", 400e8);
        _addStock("mNVDA", 150e8);

        vm.prank(manager);
        vault.switchStock(address(stocks[0]));

        actors.push(makeAddr("alice"));
        actors.push(makeAddr("bob"));
        actors.push(makeAddr("carol"));

        handler = new VaultHandler(vault, usdc, manager, stocks, feeds, actors);
        usdc.setMinter(address(handler), true); // funds the users
        for (uint256 i = 0; i < feeds.length; i++) {
            feeds[i].transferOwnership(address(handler)); // moves the prices
        }

        targetContract(address(handler));
    }

    function _addStock(string memory symbol, int256 price) internal {
        MockERC20 stock = new MockERC20(symbol, symbol, 18, 0);
        MockPriceFeed feed = new MockPriceFeed(symbol, price);
        stock.setMinter(address(exchange), true);
        exchange.listStock(address(stock), feed);
        vm.prank(manager);
        vault.allowStock(address(stock), feed);
        stocks.push(stock);
        feeds.push(feed);
    }

    /// @dev Invariants read prices, so they run on the handler's clock.
    modifier onHandlerClock() {
        vm.warp(handler.currentTime());
        _;
    }

    // ------------------------------------------------------------- holdings

    /// The pool is in one place at a time: every stock other than
    /// `currentStock` has a zero balance, and all of them when parked in USDC.
    function invariant_HoldsOnlyTheCurrentStock() public view {
        address current = vault.currentStock();
        for (uint256 i = 0; i < stocks.length; i++) {
            if (address(stocks[i]) != current) {
                assertEq(stocks[i].balanceOf(address(vault)), 0, "balance in a stock that is not current");
            }
        }
    }

    /// While a stock is held there is exactly zero idle USDC: deposits and
    /// switches buy with all of it, withdrawals sell exactly what they pay.
    function invariant_NoIdleUsdcWhileInAStock() public view {
        if (vault.currentStock() != address(0)) {
            assertEq(usdc.balanceOf(address(vault)), 0, "idle USDC next to a stock");
        }
    }

    // ------------------------------------------------------------- solvency

    /// Shares never claim more than the pool holds, in total or added up
    /// holder by holder, and only the three users hold shares.
    function invariant_SharesNeverClaimMoreThanAssets() public onHandlerClock {
        uint256 assets = vault.totalAssets();
        assertLe(vault.convertToAssets(vault.totalSupply()), assets, "supply claims more than the pool");

        uint256 shares;
        uint256 claims;
        for (uint256 i = 0; i < actors.length; i++) {
            shares += vault.balanceOf(actors[i]);
            claims += vault.maxWithdraw(actors[i]);
        }
        assertEq(shares, vault.totalSupply(), "shares held by someone else");
        assertLe(claims, assets, "holders together claim more than the pool");
    }

    /// From any state, every user can redeem everything, one after another.
    /// What stays behind is the virtual shares' slice plus at most 1 unit of
    /// rounding per redemption. (Run on a snapshot, then rolled back.)
    function invariant_EveryoneCanExit() public onHandlerClock {
        uint256 slice = (vault.totalAssets() + 1) * VIRTUAL_SHARES / (vault.totalSupply() + VIRTUAL_SHARES);

        uint256 snapshot = vm.snapshotState();
        for (uint256 i = 0; i < actors.length; i++) {
            uint256 shares = vault.balanceOf(actors[i]);
            uint256 preview = vault.previewRedeem(shares);
            uint256 before = usdc.balanceOf(actors[i]);

            vm.prank(actors[i]);
            uint256 out = vault.redeem(shares, actors[i], actors[i]);

            assertEq(out, preview, "redeem paid something other than its preview");
            assertEq(usdc.balanceOf(actors[i]) - before, out, "payout did not arrive");
            // Each earlier redemption here may have left this user 2 more units of dust.
            assertLe(out, handler.entitlement(actors[i]) + 2 * i, "paid out more than the user is entitled to");
        }
        assertEq(vault.totalSupply(), 0, "shares left after everyone redeemed");
        assertLe(vault.totalAssets(), slice + actors.length, "more than dust left behind");
        vm.revertToState(snapshot);
    }

    /// With no shares outstanding, what the vault holds is dust: at most the
    /// virtual shares' 1 unit, carried by price moves, plus 2 units per
    /// operation so far. The same cap holds for their slice at any time.
    function invariant_EmptyVaultHoldsOnlyDust() public onHandlerClock {
        uint256 cap = handler.virtualEntitlement();
        uint256 slice = (vault.totalAssets() + 1) * VIRTUAL_SHARES / (vault.totalSupply() + VIRTUAL_SHARES);
        assertLe(slice, cap, "virtual shares' slice grew beyond price moves and rounding");
        if (vault.totalSupply() == 0) assertLe(vault.totalAssets() + 1, cap, "empty vault holds more than dust");
    }

    // ------------------------------------------------------------- fairness

    /// No user can take out more than they put in, carried along by the price
    /// moves of the held stock, plus 2 units of rounding per operation.
    function invariant_NobodyTakesMoreThanTheirShare() public onHandlerClock {
        assertEq(handler.overpayments(), 0, "a withdrawal exceeded the user's entitlement");
        for (uint256 i = 0; i < actors.length; i++) {
            assertLe(
                vault.maxWithdraw(actors[i]), handler.entitlement(actors[i]), "claim grew beyond deposits and price"
            );
        }
    }

    /// Deposits, mints, withdrawals, redemptions, switches and the passing of
    /// time do not move the share price beyond rounding. Neither does the
    /// price of a stock the pool does not hold. Only the held stock does.
    function invariant_SharePriceMovesOnlyWithTheHeldStock() public view {
        assertEq(handler.sharePriceJumps(), 0, "share price moved without a price change");
    }

    // ------------------------------------------------------------- liveness

    /// With fresh prices and valid inputs no user or manager call reverts,
    /// and every call does exactly what its ERC-4626 preview said.
    function invariant_ValidCallsNeverRevert() public view {
        assertEq(handler.unexpectedReverts(), 0, vm.toString(handler.lastRevert()));
        assertEq(handler.previewMismatches(), 0, "a call did not match its preview");
    }
}
