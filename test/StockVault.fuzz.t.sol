// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {StockVault} from "../src/StockVault.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockPriceFeed} from "../src/mocks/MockPriceFeed.sol";
import {MockStockExchange} from "../src/mocks/MockStockExchange.sol";

/// @notice Stateless fuzz tests for StockVault. Amounts are in USDC units
///         (1 unit = 0.000001 USDC) and run from 1 unit to 1,000,000 USDC;
///         prices run from $0.01 to $100,000.
///
///         Rounding the tests rely on, all of it in the vault's favour:
///         - a buy or a sell on the exchange loses less than 1 unit of value;
///         - share maths (OpenZeppelin ERC-4626) loses less than 1 unit per call;
///         - the vault's 1e12 "virtual shares" behave like a holder who put in
///           1 unit at the start, so they take a 1 / (deposit + 1) cut of gains.
contract StockVaultFuzzTest is Test {
    uint256 constant MIN_AMOUNT = 1; // 0.000001 USDC
    uint256 constant MAX_AMOUNT = 1_000_000e6; // 1,000,000 USDC
    uint256 constant MIN_PRICE = 0.01e8; // $0.01
    uint256 constant MAX_PRICE = 100_000e8; // $100,000

    MockERC20 usdc;
    MockERC20[3] stocks;
    MockPriceFeed[3] feeds;
    MockStockExchange exchange;
    StockVault vault;

    address manager = makeAddr("manager");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        vm.warp(1_800_000_000);

        usdc = new MockERC20("Mock USDC", "mUSDC", 6, 100_000e6);
        exchange = new MockStockExchange(usdc);
        usdc.setMinter(address(exchange), true);
        usdc.setMinter(address(this), true); // amounts above the faucet cap
        vault = new StockVault(IERC20(address(usdc)), exchange, manager);

        (stocks[0], feeds[0]) = _addStock("mAAPL", 250e8);
        (stocks[1], feeds[1]) = _addStock("mTSLA", 400e8);
        (stocks[2], feeds[2]) = _addStock("mNVDA", 150e8);

        vm.prank(manager);
        vault.switchStock(address(stocks[0]));
    }

    function _addStock(string memory symbol, int256 price) internal returns (MockERC20 stock, MockPriceFeed feed) {
        stock = new MockERC20(symbol, symbol, 18, 0);
        feed = new MockPriceFeed(symbol, price);
        stock.setMinter(address(exchange), true);
        exchange.listStock(address(stock), feed);
        vm.prank(manager);
        vault.allowStock(address(stock), feed);
    }

    function _fund(address user, uint256 amount) internal {
        usdc.mint(user, amount);
        vm.prank(user);
        usdc.approve(address(vault), type(uint256).max);
    }

    function _deposit(address user, uint256 amount) internal returns (uint256 shares) {
        _fund(user, amount);
        vm.prank(user);
        shares = vault.deposit(amount, user);
    }

    function _redeemAll(address user) internal returns (uint256 out) {
        uint256 shares = vault.balanceOf(user);
        vm.prank(user);
        out = vault.redeem(shares, user, user);
    }

    function _setPrice(uint256 i, uint256 price) internal {
        feeds[i].setPrice(int256(price));
    }

    /// @dev 0, 1, 2 are the stocks; 3 is address(0), i.e. the pool parked in USDC.
    function _holding(uint256 i) internal view returns (address) {
        return i < 3 ? address(stocks[i]) : address(0);
    }

    function _switchTo(uint256 i) internal {
        if (vault.currentStock() == _holding(i)) return;
        vm.prank(manager);
        vault.switchStock(_holding(i));
    }

    // ------------------------------------------------------------ round trip

    function testFuzz_DepositThenRedeemLosesAtMostOneUnit(uint256 amount, uint256 price, uint256 holding) public {
        amount = bound(amount, MIN_AMOUNT, MAX_AMOUNT);
        price = bound(price, MIN_PRICE, MAX_PRICE);
        holding = bound(holding, 0, 3);
        if (holding < 3) _setPrice(holding, price);
        _switchTo(holding);

        _deposit(alice, amount);
        uint256 out = _redeemAll(alice);

        assertLe(out, amount, "no free money from rounding");
        assertLe(amount - out, 1, "loses at most 1 unit");
        assertEq(usdc.balanceOf(alice), out);
        assertEq(vault.totalSupply(), 0);
        assertLe(vault.totalAssets(), 1, "only dust stays behind");
    }

    function testFuzz_RoundTripInBusyPoolLosesAtMostTwoUnits(
        uint256 bobAmount,
        uint256 amount,
        uint256 price0,
        uint256 price1
    ) public {
        bobAmount = bound(bobAmount, MIN_AMOUNT, MAX_AMOUNT);
        amount = bound(amount, MIN_AMOUNT, MAX_AMOUNT);
        price0 = bound(price0, MIN_PRICE, MAX_PRICE);
        price1 = bound(price1, MIN_PRICE, MAX_PRICE);

        _setPrice(0, price0);
        _deposit(bob, bobAmount);
        _setPrice(0, price1); // the pool has a gain or a loss when alice arrives

        uint256 bobBefore = vault.maxWithdraw(bob);
        _deposit(alice, amount);
        uint256 out = _redeemAll(alice);

        assertLe(out, amount, "no free money from rounding");
        assertLe(amount - out, 2, "loses at most 2 units");
        // The pool's value is a whole number of units, so a trade passing
        // through it can leave it a unit lower, never meaningfully poorer.
        assertGe(vault.maxWithdraw(bob) + 2, bobBefore, "bob is not worse off for it, beyond dust");
    }

    // ----------------------------------------------------------- price moves

    function testFuzz_HoldingFollowsStockPrice(uint256 amount, uint256 price0, uint256 price1) public {
        amount = bound(amount, MIN_AMOUNT, MAX_AMOUNT);
        price0 = bound(price0, MIN_PRICE, MAX_PRICE);
        price1 = bound(price1, MIN_PRICE, MAX_PRICE);

        _setPrice(0, price0);
        _deposit(alice, amount);
        _setPrice(0, price1);

        uint256 expected = amount * price1 / price0;
        uint256 got = vault.maxWithdraw(alice);

        assertLe(got, expected, "never more than the stock gained");
        // The virtual shares hold 1 unit next to alice's `amount`, so they keep
        // 1 / (amount + 1) of the pool. That only matters for dust deposits.
        assertGe(got + expected / (amount + 1) + 2, expected, "never less, beyond the virtual shares' cut");

        assertEq(_redeemAll(alice), got, "and it can all be redeemed");
    }

    function testFuzz_SharePriceFollowsStockPrice(uint256 amount, uint256 price0, uint256 price1) public {
        amount = bound(amount, 1e6, MAX_AMOUNT); // a real deposit: 1 USDC or more
        price0 = bound(price0, MIN_PRICE, MAX_PRICE);
        price1 = bound(price1, MIN_PRICE, MAX_PRICE);

        _setPrice(0, price0);
        _deposit(alice, amount);
        assertApproxEqAbs(vault.sharePrice(), 1e6, 2, "starts at 1 USDC");

        _setPrice(0, price1);
        uint256 expected = 1e6 * price1 / price0;
        uint256 tolerance = 1e6 * (2 + price1 / price0) / (amount + 1) + 2;
        assertApproxEqAbs(vault.sharePrice(), expected, tolerance);
    }

    // ---------------------------------------------------------------- switch

    function testFuzz_SwitchPreservesValueAndShares(
        uint256 amount,
        uint256 from,
        uint256 to,
        uint256 price0,
        uint256 price1,
        uint256 price2
    ) public {
        amount = bound(amount, MIN_AMOUNT, MAX_AMOUNT);
        from = bound(from, 0, 3);
        to = bound(to, 0, 3);
        vm.assume(from != to);
        _setPrice(0, bound(price0, MIN_PRICE, MAX_PRICE));
        _setPrice(1, bound(price1, MIN_PRICE, MAX_PRICE));
        _setPrice(2, bound(price2, MIN_PRICE, MAX_PRICE));

        _switchTo(from);
        uint256 shares = _deposit(alice, amount);

        uint256 assetsBefore = vault.totalAssets();
        uint256 supplyBefore = vault.totalSupply();

        vm.prank(manager);
        vault.switchStock(_holding(to));

        uint256 assetsAfter = vault.totalAssets();
        assertLe(assetsAfter, assetsBefore, "a switch never creates value");
        assertLe(assetsBefore - assetsAfter, 1, "and loses at most 1 unit to rounding");
        if (to == 3) assertEq(assetsAfter, assetsBefore, "selling to USDC is exact");

        assertEq(vault.balanceOf(alice), shares, "share balances untouched");
        assertEq(vault.totalSupply(), supplyBefore);

        assertEq(vault.currentStock(), _holding(to));
        for (uint256 i = 0; i < 3; i++) {
            if (i != to) assertEq(stocks[i].balanceOf(address(vault)), 0, "nothing left in other stocks");
        }
        if (to < 3) assertEq(usdc.balanceOf(address(vault)), 0, "no idle USDC after buying");
    }

    // --------------------------------------------------------- two depositors

    function testFuzz_TwoDepositorsGetNoMoreThanTheirShare(
        uint256 aliceAmount,
        uint256 bobAmount,
        uint256 price0,
        uint256 price1,
        uint256 price2,
        bool bobFirstOut
    ) public {
        aliceAmount = bound(aliceAmount, MIN_AMOUNT, MAX_AMOUNT);
        bobAmount = bound(bobAmount, MIN_AMOUNT, MAX_AMOUNT);
        price0 = bound(price0, MIN_PRICE, MAX_PRICE);
        price1 = bound(price1, MIN_PRICE, MAX_PRICE);
        price2 = bound(price2, MIN_PRICE, MAX_PRICE);

        _setPrice(0, price0);
        _deposit(alice, aliceAmount);
        _setPrice(0, price1);
        _deposit(bob, bobAmount);
        _setPrice(0, price2);

        uint256 held = vault.totalAssets();
        uint256 aliceOut;
        uint256 bobOut;
        if (bobFirstOut) {
            bobOut = _redeemAll(bob);
            aliceOut = _redeemAll(alice);
        } else {
            aliceOut = _redeemAll(alice);
            bobOut = _redeemAll(bob);
        }

        // Fair share = the deposit, carried along by every price move since.
        // Rounding dust (a few units per step) belongs to whoever is already
        // in the pool, and later price moves scale that dust too.
        uint256 aliceFair = Math.mulDiv(aliceAmount, price2, price0, Math.Rounding.Ceil);
        uint256 aliceCap =
            Math.mulDiv(Math.mulDiv(aliceAmount, price1, price0, Math.Rounding.Ceil) + 3, price2, price1) + 3;
        uint256 bobFair = Math.mulDiv(bobAmount, price2, price1, Math.Rounding.Ceil);

        assertLe(aliceOut, aliceCap, "alice gets no more than her share");
        assertLe(bobOut, bobFair + 3, "bob gets no more than his share");
        assertLe(aliceOut + bobOut, held, "never pays out more than the vault held");

        // Lower side: each keeps their share, less the virtual shares' cut.
        assertGe(aliceOut + aliceFair / aliceAmount + 8, aliceFair, "alice is not short-changed");
        assertGe(bobOut + bobFair / bobAmount + 8, bobFair, "bob is not short-changed");
    }

    // ------------------------------------------------------ partial withdraw

    function testFuzz_PartialWithdrawLeavesTheRestRedeemable(uint256 amount, uint256 price, uint256 part) public {
        amount = bound(amount, MIN_AMOUNT, MAX_AMOUNT);
        price = bound(price, MIN_PRICE, MAX_PRICE);
        _setPrice(0, price);
        _deposit(alice, amount);

        uint256 max = vault.maxWithdraw(alice);
        part = bound(part, 0, max);

        vm.prank(alice);
        vault.withdraw(part, alice, alice);
        assertEq(usdc.balanceOf(alice), part, "paid exactly what was asked");
        assertEq(usdc.balanceOf(address(vault)), 0, "sold just enough: no idle USDC");

        uint256 rest = _redeemAll(alice);
        assertLe(part + rest, amount, "no free money from rounding");
        assertLe(amount - (part + rest), 4, "both steps together lose only dust");
        assertEq(vault.totalSupply(), 0);
    }

    function testFuzz_WithdrawAboveMaxReverts(uint256 amount, uint256 price, uint256 extra) public {
        amount = bound(amount, MIN_AMOUNT, MAX_AMOUNT);
        price = bound(price, MIN_PRICE, MAX_PRICE);
        extra = bound(extra, 1, MAX_AMOUNT);
        _setPrice(0, price);
        _deposit(alice, amount);
        _deposit(bob, amount);

        uint256 max = vault.maxWithdraw(alice);
        vm.prank(alice);
        vm.expectRevert();
        vault.withdraw(max + extra, alice, alice);
    }

    // -------------------------------------------------------------- previews

    function testFuzz_PreviewsMatchDepositAndRedeem(uint256 bobAmount, uint256 amount, uint256 price0, uint256 price1)
        public
    {
        bobAmount = bound(bobAmount, MIN_AMOUNT, MAX_AMOUNT);
        amount = bound(amount, MIN_AMOUNT, MAX_AMOUNT);
        _setPrice(0, bound(price0, MIN_PRICE, MAX_PRICE));
        _deposit(bob, bobAmount);
        _setPrice(0, bound(price1, MIN_PRICE, MAX_PRICE));

        uint256 previewShares = vault.previewDeposit(amount);
        uint256 shares = _deposit(alice, amount);
        assertEq(shares, previewShares, "previewDeposit");
        assertEq(vault.balanceOf(alice), shares);
        assertEq(usdc.balanceOf(alice), 0, "deposit took exactly `amount`");

        uint256 previewAssets = vault.previewRedeem(shares);
        uint256 out = _redeemAll(alice);
        assertEq(out, previewAssets, "previewRedeem");
        assertEq(usdc.balanceOf(alice), out);
    }

    function testFuzz_PreviewsMatchMintAndWithdraw(
        uint256 bobAmount,
        uint256 shares,
        uint256 price0,
        uint256 price1,
        uint256 part
    ) public {
        bobAmount = bound(bobAmount, MIN_AMOUNT, MAX_AMOUNT);
        shares = bound(shares, 1, MAX_AMOUNT * 1e12);
        _setPrice(0, bound(price0, MIN_PRICE, MAX_PRICE));
        _deposit(bob, bobAmount);
        _setPrice(0, bound(price1, MIN_PRICE, MAX_PRICE));

        uint256 previewAssets = vault.previewMint(shares);
        _fund(alice, previewAssets);
        vm.prank(alice);
        uint256 paid = vault.mint(shares, alice);
        assertEq(paid, previewAssets, "previewMint");
        assertEq(usdc.balanceOf(alice), 0, "mint took exactly the previewed assets");
        assertEq(vault.balanceOf(alice), shares);

        part = bound(part, 0, vault.maxWithdraw(alice));
        uint256 previewBurn = vault.previewWithdraw(part);
        vm.prank(alice);
        uint256 burned = vault.withdraw(part, alice, alice);
        assertEq(burned, previewBurn, "previewWithdraw");
        assertEq(vault.balanceOf(alice), shares - burned);
        assertEq(usdc.balanceOf(alice), part);
    }

    // -------------------------------------------------------------- donation

    function testFuzz_DonationDoesNotStealFromNextDepositor(uint256 seed, uint256 donation, uint256 victim) public {
        seed = bound(seed, MIN_AMOUNT, MAX_AMOUNT);
        donation = bound(donation, 1, MAX_AMOUNT);
        victim = bound(victim, MIN_AMOUNT, MAX_AMOUNT);

        // First-depositor attack: alice seeds the pool, then donates straight to it.
        _deposit(alice, seed);
        usdc.mint(address(vault), donation);

        uint256 shares = _deposit(bob, victim);
        uint256 worth = vault.previewRedeem(shares);
        assertLe(worth, victim);
        assertLe(victim - worth, 3, "bob keeps his money, less dust");
    }

    // ----------------------------------------------------------- price safety

    function testFuzz_StalePriceBlocksEverything(uint256 amount, uint256 extraAge) public {
        amount = bound(amount, MIN_AMOUNT, MAX_AMOUNT);
        extraAge = bound(extraAge, 1, 365 days);
        uint256 shares = _deposit(alice, amount);
        _fund(alice, amount);

        skip(vault.maxPriceAge() + extraAge);

        vm.startPrank(alice);
        vm.expectPartialRevert(StockVault.StalePrice.selector);
        vault.deposit(amount, alice);
        vm.expectPartialRevert(StockVault.StalePrice.selector);
        vault.mint(shares, alice);
        vm.expectPartialRevert(StockVault.StalePrice.selector);
        vault.withdraw(1, alice, alice);
        vm.expectPartialRevert(StockVault.StalePrice.selector);
        vault.redeem(shares, alice, alice);
        vm.stopPrank();

        vm.startPrank(manager);
        vm.expectPartialRevert(StockVault.StalePrice.selector);
        vault.switchStock(address(stocks[1]));
        vm.expectPartialRevert(StockVault.StalePrice.selector);
        vault.switchStock(address(0));
        vm.stopPrank();

        vm.expectPartialRevert(StockVault.StalePrice.selector);
        vault.totalAssets();

        // A fresh price on the held stock is not enough to switch: the target must be fresh too.
        _setPrice(0, 250e8);
        vm.prank(manager);
        vm.expectRevert(abi.encodeWithSelector(StockVault.StalePrice.selector, address(stocks[1]), 1_800_000_000));
        vault.switchStock(address(stocks[1]));
        assertEq(vault.currentStock(), address(stocks[0]), "failed switch changed nothing");

        // With both fresh, everything works again.
        _setPrice(1, 400e8);
        vm.prank(manager);
        vault.switchStock(address(stocks[1]));
        _redeemAll(alice);
    }

    function testFuzz_PriceJustInsideMaxAgeStillWorks(uint256 amount, uint256 age) public {
        amount = bound(amount, MIN_AMOUNT, MAX_AMOUNT);
        age = bound(age, 0, vault.maxPriceAge());
        _deposit(alice, amount);

        skip(age);
        _redeemAll(alice);
    }

    /// @dev Characterisation, not a wish: the staleness check lives in the
    ///      trade path, and a pool with nothing to trade never reaches it.
    function test_EmptyVaultSwitchesWithoutReadingPrices() public {
        skip(vault.maxPriceAge() + 1);
        assertEq(vault.totalSupply(), 0);

        vm.startPrank(manager);
        vault.switchStock(address(stocks[1])); // every feed is stale, pool is empty
        vault.switchStock(address(0));
        vm.stopPrank();
        assertEq(vault.currentStock(), address(0));

        // Parked in USDC there is no price to go stale, so deposits still work...
        _deposit(alice, 1_000e6);

        // ...but now there is money to move, and the stale feed blocks the switch.
        vm.prank(manager);
        vm.expectPartialRevert(StockVault.StalePrice.selector);
        vault.switchStock(address(stocks[1]));
    }

    /// @dev Characterisation: with no shares outstanding, `sharePrice()` is
    ///      whatever dust is in the vault, divided by the 1e12 virtual shares.
    ///      One unit of dust reads as 2.0 USDC "per share". It is not a price;
    ///      a display should show nothing until shares exist.
    function test_SharePriceWithNoSharesIsOnlyDust() public {
        _switchTo(3); // parked in USDC
        assertEq(vault.totalSupply(), 0);
        assertEq(vault.sharePrice(), 1e6); // nothing at all reads as 1.0

        usdc.mint(address(vault), 1); // one unit, as rounding or a stray transfer leaves behind
        assertEq(vault.totalAssets(), 1);
        assertEq(vault.sharePrice(), 2e6);

        // The next depositor is not charged that "price": they get out what they put in.
        _deposit(bob, 1_000e6);
        assertApproxEqAbs(_redeemAll(bob), 1_000e6, 2);
    }

    // -------------------------------------------------------- manager limits

    function testFuzz_SlippageAboveCapReverts(uint256 bps) public {
        bps = bound(bps, vault.MAX_SLIPPAGE_BPS() + 1, type(uint256).max);
        vm.prank(manager);
        vm.expectRevert(StockVault.SlippageTooHigh.selector);
        vault.setMaxSlippageBps(bps);
        assertEq(vault.maxSlippageBps(), 50, "unchanged");
    }

    function testFuzz_SlippageUpToCapIsAccepted(uint256 bps) public {
        bps = bound(bps, 0, vault.MAX_SLIPPAGE_BPS());
        vm.prank(manager);
        vault.setMaxSlippageBps(bps);
        assertEq(vault.maxSlippageBps(), bps);

        // The mock fills at the feed price, so any setting still trades.
        _deposit(alice, 1_000e6);
        _redeemAll(alice);
    }

    function testFuzz_OnlyManagerCanManage(address caller, uint256 value) public {
        vm.assume(caller != manager);
        bytes memory denied = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, caller);

        vm.startPrank(caller);
        vm.expectRevert(denied);
        vault.switchStock(address(stocks[1]));
        vm.expectRevert(denied);
        vault.switchStock(address(0));
        vm.expectRevert(denied);
        vault.allowStock(address(stocks[1]), feeds[1]);
        vm.expectRevert(denied);
        vault.removeStock(address(stocks[1]));
        vm.expectRevert(denied);
        vault.setMaxPriceAge(value);
        vm.expectRevert(denied);
        vault.setMaxSlippageBps(value);
        vm.expectRevert(denied);
        vault.transferOwnership(caller);
        vm.stopPrank();

        assertEq(vault.owner(), manager);
        assertEq(vault.currentStock(), address(stocks[0]));
        assertEq(address(vault.feedOf(address(stocks[1]))), address(feeds[1]));
    }
}
