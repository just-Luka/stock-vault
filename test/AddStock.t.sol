// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {StockVault} from "../src/StockVault.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockPriceFeed} from "../src/mocks/MockPriceFeed.sol";
import {MockStockExchange} from "../src/mocks/MockStockExchange.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {AddStock} from "../script/AddStock.s.sol";

/// @notice script/AddStock.s.sol on a deployment made by script/Deploy.s.sol.
contract AddStockTest is Test {
    MockERC20 usdc;
    MockStockExchange exchange;
    StockVault vault;
    AddStock script;
    address manager;

    address alice = makeAddr("alice");

    function setUp() public {
        Deploy deploy = new Deploy();
        deploy.run();
        usdc = deploy.usdc();
        exchange = deploy.exchange();
        vault = deploy.vault();
        manager = vault.owner();
        script = new AddStock();
    }

    function test_AddedStockIsReadyToHold() public {
        (address stock, address feed) = script.add(vault, exchange, "Mock Microsoft", "mMSFT", 450e8);

        assertEq(IERC20Metadata(stock).symbol(), "mMSFT");
        assertEq(IERC20Metadata(stock).decimals(), 18);
        assertEq(MockPriceFeed(feed).description(), "mMSFT / USD");
        assertEq(address(vault.feedOf(stock)), feed, "not on the vault's allowlist");
        assertEq(address(exchange.feedOf(stock)), feed, "not listed on the exchange");
        assertEq(MockPriceFeed(feed).owner(), manager, "the manager cannot set its price");

        // A deposit made in AAPL can be moved into it and back out.
        vm.startPrank(alice);
        usdc.faucet(900e6);
        usdc.approve(address(vault), 900e6);
        uint256 shares = vault.deposit(900e6, alice);
        vm.stopPrank();

        vm.prank(manager);
        vault.switchStock(stock);
        assertEq(MockERC20(stock).balanceOf(address(vault)), 2e18, "900 USDC at $450 is 2 MSFT");
        assertEq(vault.totalAssets(), 900e6);

        vm.prank(manager);
        MockPriceFeed(feed).setPrice(495e8); // +10%
        vm.prank(alice);
        assertApproxEqAbs(vault.redeem(shares, alice, alice), 990e6, 1);
    }

    function test_RevertsForZeroPrice() public {
        vm.expectRevert("price must be above zero");
        script.add(vault, exchange, "Mock Microsoft", "mMSFT", 0);
    }

    function test_RevertsForAnotherExchange() public {
        MockStockExchange other = new MockStockExchange(usdc);
        vm.expectRevert("this exchange is not the vault's");
        script.add(vault, other, "Mock Microsoft", "mMSFT", 450e8);
    }

    function test_RevertsWhenNotRunByTheManager() public {
        vm.prank(manager);
        vault.transferOwnership(alice);
        vm.prank(alice);
        vault.acceptOwnership();

        vm.expectRevert("run this with the manager wallet");
        script.add(vault, exchange, "Mock Microsoft", "mMSFT", 450e8);
    }
}
