// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {StockVault} from "../src/StockVault.sol";
import {AggregatorV3Interface} from "../src/interfaces/AggregatorV3Interface.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockStockExchange} from "../src/mocks/MockStockExchange.sol";

/// @notice The vault against a REAL Chainlink price feed, on a fork of Base Sepolia.
///
///         forge test --match-contract ChainlinkFork -vv --fork-url https://sepolia.base.org
///
///         Chainlink publishes no stock feeds on this testnet, so its ETH / USD
///         feed stands in for one. A mock token is priced by the live feed on
///         both the vault and the mock exchange; everything else is deployed
///         fresh on the fork. Nothing is sent to the chain and no wallet is
///         needed. Without --fork-url every test here is skipped.
contract ChainlinkForkTest is Test {
    uint256 constant BASE_SEPOLIA = 84532;
    /// Chainlink ETH / USD on Base Sepolia.
    AggregatorV3Interface constant FEED = AggregatorV3Interface(0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1);

    MockERC20 usdc;
    MockERC20 stock;
    MockStockExchange exchange;
    StockVault vault;

    address manager = makeAddr("manager");
    address alice = makeAddr("alice");

    modifier onFork() {
        if (block.chainid != BASE_SEPOLIA) {
            vm.skip(true);
            return;
        }
        _;
    }

    function setUp() public {
        if (block.chainid != BASE_SEPOLIA) return;

        usdc = new MockERC20("Mock USDC", "mUSDC", 6, 100_000e6);
        exchange = new MockStockExchange(usdc);
        usdc.setMinter(address(exchange), true);
        vault = new StockVault(IERC20(address(usdc)), exchange, manager);

        stock = new MockERC20("Priced by Chainlink", "mLINKED", 18, 0);
        stock.setMinter(address(exchange), true);
        exchange.listStock(address(stock), FEED);

        // allowStock itself reads the feed: this is the first check that a real one fits.
        vm.startPrank(manager);
        vault.allowStock(address(stock), FEED);
        vault.switchStock(address(stock));
        vm.stopPrank();
    }

    function test_FeedIsWhatTheInterfaceExpects() public onFork {
        (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound) =
            FEED.latestRoundData();
        console.log("Feed       ", FEED.description());
        console.log("Price (8dp)", uint256(answer));
        console.log("Age (s)    ", block.timestamp - updatedAt);

        assertEq(FEED.decimals(), 8, "the vault's scale assumes whatever the feed reports, 8 here");
        assertEq(FEED.description(), "ETH / USD");
        assertGt(answer, 0);
        assertGt(roundId, 0);
        assertEq(answeredInRound, roundId);
        assertLe(startedAt, updatedAt);
        assertLe(updatedAt, block.timestamp);
        assertLe(block.timestamp - updatedAt, vault.maxPriceAge(), "feed is older than the vault's default limit");
    }

    function test_DepositAndRedeemAtTheLivePrice() public onFork {
        (, int256 answer,,,) = FEED.latestRoundData();
        uint256 price = uint256(answer);

        uint256 shares = _deposit(alice, 1_000e6);

        // usdc (6dp) -> stock (18dp) at an 8dp price: stock = usdc * 1e20 / price
        assertEq(stock.balanceOf(address(vault)), 1_000e6 * 1e20 / price);
        assertEq(usdc.balanceOf(address(vault)), 0);
        // At a price that does not divide evenly, the buy rounds down by under 1 unit.
        assertApproxEqAbs(vault.totalAssets(), 1_000e6, 1);
        assertApproxEqAbs(vault.sharePrice(), 1e6, 1);

        vm.prank(alice);
        assertApproxEqAbs(vault.redeem(shares, alice, alice), 1_000e6, 2);
        assertEq(vault.totalSupply(), 0);
    }

    function test_ShareValueFollowsANewRound() public onFork {
        uint256 shares = _deposit(alice, 1_000e6);

        (uint80 roundId, int256 answer,,,) = FEED.latestRoundData();
        _nextRound(roundId + 1, answer * 110 / 100, block.timestamp); // +10%

        assertApproxEqAbs(vault.totalAssets(), 1_100e6, 2);
        assertApproxEqAbs(vault.convertToAssets(shares), 1_100e6, 2);
        vm.prank(alice);
        assertApproxEqAbs(vault.redeem(shares, alice, alice), 1_100e6, 2);
    }

    /// A real feed cannot be refreshed by the manager the way the mock can.
    /// If it stops updating, the vault stays blocked until it updates again
    /// or the manager accepts older prices.
    function test_FeedThatStopsUpdatingBlocksTheVault() public onFork {
        uint256 shares = _deposit(alice, 1_000e6);
        (,,, uint256 updatedAt,) = FEED.latestRoundData();

        vm.warp(updatedAt + vault.maxPriceAge() + 1);

        vm.expectRevert(abi.encodeWithSelector(StockVault.StalePrice.selector, address(stock), updatedAt));
        vault.totalAssets();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(StockVault.StalePrice.selector, address(stock), updatedAt));
        vault.redeem(shares, alice, alice);
        vm.prank(manager);
        vm.expectRevert(abi.encodeWithSelector(StockVault.StalePrice.selector, address(stock), updatedAt));
        vault.switchStock(address(0));

        vm.prank(manager);
        vault.setMaxPriceAge(30 days);

        vm.prank(alice);
        assertApproxEqAbs(vault.redeem(shares, alice, alice), 1_000e6, 2);
    }

    function test_BrokenAnswerIsRejected() public onFork {
        _deposit(alice, 1_000e6);
        (uint80 roundId,,,,) = FEED.latestRoundData();

        _nextRound(roundId + 1, 0, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(StockVault.InvalidPrice.selector, address(stock)));
        vault.totalAssets();

        _nextRound(roundId + 2, -1, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(StockVault.InvalidPrice.selector, address(stock)));
        vault.totalAssets();
    }

    // ---------------------------------------------------------------- helpers

    function _deposit(address user, uint256 amount) private returns (uint256 shares) {
        vm.startPrank(user);
        usdc.faucet(amount);
        usdc.approve(address(vault), amount);
        shares = vault.deposit(amount, user);
        vm.stopPrank();
    }

    /// @dev Stands in for the oracle network publishing its next round.
    function _nextRound(uint80 roundId, int256 answer, uint256 updatedAt) private {
        vm.mockCall(
            address(FEED),
            abi.encodeCall(AggregatorV3Interface.latestRoundData, ()),
            abi.encode(roundId, answer, updatedAt, updatedAt, roundId)
        );
    }
}
