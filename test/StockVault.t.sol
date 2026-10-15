// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {StockVault} from "../src/StockVault.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockPriceFeed} from "../src/mocks/MockPriceFeed.sol";
import {MockStockExchange} from "../src/mocks/MockStockExchange.sol";

contract StockVaultTest is Test {
    MockERC20 usdc;
    MockERC20 aapl;
    MockERC20 tsla;
    MockPriceFeed aaplFeed;
    MockPriceFeed tslaFeed;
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
        vault = new StockVault(IERC20(address(usdc)), exchange, manager);

        (aapl, aaplFeed) = _addStock("mAAPL", 250e8);
        (tsla, tslaFeed) = _addStock("mTSLA", 400e8);

        vm.prank(manager);
        vault.switchStock(address(aapl));

        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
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
        vm.startPrank(user);
        usdc.faucet(amount);
        usdc.approve(address(vault), type(uint256).max);
        vm.stopPrank();
    }

    // ------------------------------------------------------------ deposits

    function test_DepositBuysCurrentStock() public {
        vm.prank(alice);
        uint256 shares = vault.deposit(1_000e6, alice);

        assertEq(shares, 1_000e18, "1 USDC = 1 share at start");
        assertEq(usdc.balanceOf(address(vault)), 0, "no idle USDC");
        assertEq(aapl.balanceOf(address(vault)), 4e18, "1000 / 250 = 4 AAPL");
        assertEq(vault.totalAssets(), 1_000e6);
        assertEq(vault.sharePrice(), 1e6);
    }

    function test_DepositStaysInUsdcWhenNoStock() public {
        vm.prank(manager);
        vault.switchStock(address(0));

        vm.prank(alice);
        vault.deposit(1_000e6, alice);

        assertEq(usdc.balanceOf(address(vault)), 1_000e6);
        assertEq(vault.totalAssets(), 1_000e6);
    }

    // ---------------------------------------------------------- price moves

    function test_SharePriceFollowsStock() public {
        vm.prank(alice);
        vault.deposit(1_000e6, alice);

        aaplFeed.setPrice(300e8); // +20%
        assertEq(vault.totalAssets(), 1_200e6);
        assertApproxEqAbs(vault.sharePrice(), 1.2e6, 1);

        aaplFeed.setPrice(125e8); // -50% from start
        assertEq(vault.totalAssets(), 500e6);
        assertApproxEqAbs(vault.sharePrice(), 0.5e6, 1);
    }

    function test_LateDepositorDoesNotDiluteGains() public {
        vm.prank(alice);
        vault.deposit(1_000e6, alice);

        aaplFeed.setPrice(500e8); // doubles

        vm.prank(bob);
        uint256 bobShares = vault.deposit(1_000e6, bob);

        assertApproxEqRel(bobShares, 500e18, 1e12, "bob pays the higher price");
        assertApproxEqAbs(vault.maxWithdraw(alice), 2_000e6, 2);
        assertApproxEqAbs(vault.maxWithdraw(bob), 1_000e6, 2);
    }

    // ---------------------------------------------------------- redemptions

    function test_RedeemAllAfterGain() public {
        vm.prank(alice);
        uint256 shares = vault.deposit(1_000e6, alice);
        aaplFeed.setPrice(300e8);

        uint256 before = usdc.balanceOf(alice);
        vm.prank(alice);
        uint256 out = vault.redeem(shares, alice, alice);

        assertApproxEqAbs(out, 1_200e6, 2);
        assertEq(usdc.balanceOf(alice) - before, out);
        assertEq(vault.balanceOf(alice), 0);
        assertLe(vault.totalAssets(), 2, "only rounding dust remains");
    }

    function test_PartialWithdrawSellsOnlyWhatIsNeeded() public {
        vm.prank(alice);
        vault.deposit(1_000e6, alice);

        vm.prank(alice);
        vault.withdraw(250e6, alice, alice);

        assertEq(aapl.balanceOf(address(vault)), 3e18, "sold exactly 1 AAPL");
        assertEq(usdc.balanceOf(address(vault)), 0);
        assertApproxEqAbs(vault.maxWithdraw(alice), 750e6, 2);
    }

    function test_TwoUsersRedeemAfterLoss() public {
        vm.prank(alice);
        uint256 aShares = vault.deposit(3_000e6, alice);
        vm.prank(bob);
        uint256 bShares = vault.deposit(1_000e6, bob);

        aaplFeed.setPrice(200e8); // -20%

        vm.prank(alice);
        uint256 aOut = vault.redeem(aShares, alice, alice);
        vm.prank(bob);
        uint256 bOut = vault.redeem(bShares, bob, bob);

        assertApproxEqAbs(aOut, 2_400e6, 2);
        assertApproxEqAbs(bOut, 800e6, 2);
    }

    // -------------------------------------------------------------- switch

    function test_SwitchStockMovesWholePool() public {
        vm.prank(alice);
        vault.deposit(1_000e6, alice);

        vm.prank(manager);
        vault.switchStock(address(tsla));

        assertEq(vault.currentStock(), address(tsla));
        assertEq(aapl.balanceOf(address(vault)), 0);
        assertEq(tsla.balanceOf(address(vault)), 2.5e18, "1000 / 400");
        assertEq(vault.totalAssets(), 1_000e6, "value unchanged by the switch");

        // From now on the share price follows TSLA, not AAPL.
        aaplFeed.setPrice(1e8);
        assertEq(vault.totalAssets(), 1_000e6);
        tslaFeed.setPrice(800e8);
        assertEq(vault.totalAssets(), 2_000e6);
    }

    function test_SwitchLocksInGains() public {
        vm.prank(alice);
        vault.deposit(1_000e6, alice);
        aaplFeed.setPrice(500e8);

        vm.prank(manager);
        vault.switchStock(address(tsla));

        assertEq(tsla.balanceOf(address(vault)), 5e18, "2000 / 400");
        assertEq(vault.totalAssets(), 2_000e6);
    }

    function test_SwitchRevertsForNonManager() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vault.switchStock(address(tsla));
    }

    function test_SwitchRevertsForStockNotAllowed() public {
        MockERC20 rogue = new MockERC20("Rogue", "RUG", 18, 0);
        vm.prank(manager);
        vm.expectRevert(abi.encodeWithSelector(StockVault.StockNotAllowed.selector, address(rogue)));
        vault.switchStock(address(rogue));
    }

    function test_SwitchRevertsForSameStock() public {
        vm.prank(manager);
        vm.expectRevert(StockVault.SameStock.selector);
        vault.switchStock(address(aapl));
    }

    // ----------------------------------------------------------- allowlist

    function test_AllowStockOnlyManager() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vault.allowStock(address(tsla), tslaFeed);
    }

    function test_CannotRemoveStockInUse() public {
        vm.prank(manager);
        vm.expectRevert(abi.encodeWithSelector(StockVault.StockInUse.selector, address(aapl)));
        vault.removeStock(address(aapl));
    }

    function test_RemovedStockCannotBeSwitchedTo() public {
        vm.startPrank(manager);
        vault.removeStock(address(tsla));
        vm.expectRevert(abi.encodeWithSelector(StockVault.StockNotAllowed.selector, address(tsla)));
        vault.switchStock(address(tsla));
        vm.stopPrank();
    }

    // -------------------------------------------------------- price safety

    function test_StalePriceBlocksDepositAndRedeem() public {
        vm.prank(alice);
        uint256 shares = vault.deposit(1_000e6, alice);

        skip(1 days + 1);

        vm.startPrank(alice);
        vm.expectPartialRevert(StockVault.StalePrice.selector);
        vault.deposit(100e6, alice);
        vm.expectPartialRevert(StockVault.StalePrice.selector);
        vault.redeem(shares, alice, alice);
        vm.stopPrank();

        aaplFeed.setPrice(250e8); // a fresh price unblocks it
        vm.prank(alice);
        vault.redeem(shares, alice, alice);
    }

    function test_SlippageSettingIsCapped() public {
        vm.startPrank(manager);
        vault.setMaxSlippageBps(500);
        vm.expectRevert(StockVault.SlippageTooHigh.selector);
        vault.setMaxSlippageBps(501);
        vm.stopPrank();
    }

    function test_DonationDoesNotStealFromNextDepositor() public {
        // Classic first-depositor attack: tiny deposit, then a large donation.
        vm.startPrank(alice);
        vault.deposit(1, alice);
        usdc.transfer(address(vault), 5_000e6);
        vm.stopPrank();

        vm.prank(bob);
        uint256 bobShares = vault.deposit(1_000e6, bob);
        assertApproxEqRel(vault.previewRedeem(bobShares), 1_000e6, 1e12, "bob keeps his money");
    }

    // ----------------------------------------------------------------- fuzz

    function testFuzz_DepositThenRedeemNeverProfits(uint256 amount, uint256 price) public {
        amount = bound(amount, 1e6, 100_000e6);
        price = bound(price, 1e8, 100_000e8);
        aaplFeed.setPrice(int256(price));

        _fund(alice, amount);
        uint256 before = usdc.balanceOf(alice);

        vm.startPrank(alice);
        uint256 shares = vault.deposit(amount, alice);
        uint256 out = vault.redeem(shares, alice, alice);
        vm.stopPrank();

        assertLe(out, amount, "no free money from rounding");
        assertApproxEqAbs(out, amount, 2, "loses at most dust");
        assertEq(usdc.balanceOf(alice), before - amount + out);
    }

    function testFuzz_ValuePreservedAcrossSwitch(uint256 amount, uint256 aaplPrice, uint256 tslaPrice) public {
        amount = bound(amount, 1e6, 100_000e6);
        aaplPrice = bound(aaplPrice, 1e8, 100_000e8);
        tslaPrice = bound(tslaPrice, 1e8, 100_000e8);
        aaplFeed.setPrice(int256(aaplPrice));
        tslaFeed.setPrice(int256(tslaPrice));

        _fund(alice, amount);
        vm.prank(alice);
        vault.deposit(amount, alice);

        uint256 before = vault.totalAssets();
        vm.prank(manager);
        vault.switchStock(address(tsla));

        assertApproxEqAbs(vault.totalAssets(), before, 2);
    }
}
