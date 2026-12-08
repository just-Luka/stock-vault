// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {StockVault} from "../src/StockVault.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockPriceFeed} from "../src/mocks/MockPriceFeed.sol";
import {Deploy} from "../script/Deploy.s.sol";

/// @notice One story from first deposit to last redeem, run against a real deployment.
///
///         forge test --match-contract E2E -vv
///             deploys with script/Deploy.s.sol, exactly as a real deploy does.
///
///         forge test --match-contract E2E -vv --fork-url https://sepolia.base.org
///             runs against the contracts already deployed on that chain, read
///             from broadcast/Deploy.s.sol/<chain id>/run-latest.json. It is a
///             fork: nothing is sent to the chain and no wallet is needed.
contract E2ETest is Test {
    uint256 constant DUST = 100; // 0.0001 USDC of rounding

    MockERC20 usdc;
    StockVault vault;
    MockERC20 aapl;
    MockERC20 tsla;
    MockERC20 nvda;
    address manager;
    bool live;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        string memory path = string.concat("broadcast/Deploy.s.sol/", vm.toString(block.chainid), "/run-latest.json");
        live = block.chainid != 31337 && vm.exists(path);

        if (live) {
            // Positions follow the order of transactions in script/Deploy.s.sol.
            string memory json = vm.readFile(path);
            usdc = MockERC20(_created(json, 0, "MockERC20"));
            vault = StockVault(_created(json, 3, "StockVault"));
            aapl = MockERC20(_created(json, 4, "MockERC20"));
            tsla = MockERC20(_created(json, 9, "MockERC20"));
            nvda = MockERC20(_created(json, 14, "MockERC20"));
            console.log("Mode: deployed contracts on chain", block.chainid);
        } else {
            Deploy deploy = new Deploy();
            deploy.run();
            usdc = deploy.usdc();
            vault = deploy.vault();
            aapl = MockERC20(deploy.aapl());
            tsla = MockERC20(deploy.tsla());
            nvda = MockERC20(deploy.nvda());
            console.log("Mode: fresh deploy with script/Deploy.s.sol");
        }
        console.log("Vault:", address(vault));
        manager = vault.owner();

        // Known, fresh prices to start from (deployed feeds may have gone stale).
        _setPrice(aapl, 250e8);
        _setPrice(tsla, 400e8);
        _setPrice(nvda, 150e8);
        if (vault.currentStock() != address(aapl)) _switch(address(aapl));
    }

    function test_E2E_DepositSwitchRedeem() public {
        assertEq(vault.symbol(), "LIPA");
        assertEq(vault.asset(), address(usdc));

        // 1. Alice deposits 1,000 USDC. The vault buys AAPL with it at $250.
        uint256 aaplBefore = aapl.balanceOf(address(vault));
        uint256 idleBefore = usdc.balanceOf(address(vault));
        _deposit(alice, 1_000e6);
        assertEq(aapl.balanceOf(address(vault)) - aaplBefore, 4e18, "1,000 / 250 = 4 AAPL bought");
        assertEq(usdc.balanceOf(address(vault)), idleBefore, "deposit left no idle USDC");
        assertEq(usdc.balanceOf(alice), 0);
        _assertValue(alice, 1_000e6, "1. Alice after deposit");

        // 2. AAPL rises 20%. So does Alice's holding.
        _setPrice(aapl, 300e8);
        _assertValue(alice, 1_200e6, "2. Alice after AAPL +20%");

        // 3. Bob deposits 1,200 USDC at the higher price. He gets no part of Alice's gain.
        _deposit(bob, 1_200e6);
        assertLt(vault.balanceOf(bob), vault.balanceOf(alice) * 1_200 / 1_000, "Bob paid the higher share price");
        _assertValue(alice, 1_200e6, "3. Alice after Bob joins");
        _assertValue(bob, 1_200e6, "3. Bob after deposit");

        // 4. Only the manager can switch.
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vault.switchStock(address(tsla));

        // 5. The manager switches the whole pool from AAPL to TSLA ($400).
        uint256 poolBefore = vault.totalAssets();
        vm.expectEmit(true, true, false, false, address(vault));
        emit StockVault.StockSwitched(address(aapl), address(tsla), 0);
        _switch(address(tsla));
        assertEq(vault.currentStock(), address(tsla));
        assertEq(aapl.balanceOf(address(vault)), 0, "all AAPL sold");
        assertEq(usdc.balanceOf(address(vault)), 0, "all USDC spent on TSLA");
        assertApproxEqAbs(tsla.balanceOf(address(vault)), poolBefore * 1e12 / 400, 1e12, "pool / 400 = TSLA held");
        assertApproxEqAbs(vault.totalAssets(), poolBefore, DUST, "the switch itself changes no value");
        _assertValue(alice, 1_200e6, "5. Alice after switch to TSLA");

        // 6. The pool now follows TSLA and ignores AAPL.
        _setPrice(aapl, 100e8);
        _assertValue(alice, 1_200e6, "6. Alice after AAPL crash (not held)");
        _setPrice(tsla, 360e8);
        _assertValue(alice, 1_080e6, "6. Alice after TSLA -10%");
        _assertValue(bob, 1_080e6, "6. Bob after TSLA -10%");

        // 7. A second switch, to NVDA.
        _switch(address(nvda));
        assertEq(tsla.balanceOf(address(vault)), 0, "all TSLA sold");
        assertGt(nvda.balanceOf(address(vault)), 0);
        _assertValue(alice, 1_080e6, "7. Alice after switch to NVDA");

        // 8. A day passes with no price update. The vault refuses to trade on a stale price.
        skip(1 days + 1);
        (,,, uint256 updatedAt,) = vault.feedOf(address(nvda)).latestRoundData();
        bytes memory stale = abi.encodeWithSelector(StockVault.StalePrice.selector, address(nvda), updatedAt);
        uint256 aliceShares = vault.balanceOf(alice);
        vm.prank(alice);
        vm.expectRevert(stale);
        vault.redeem(aliceShares, alice, alice);
        vm.prank(manager);
        vm.expectRevert(stale);
        vault.switchStock(address(0));
        console.log("8. Stale NVDA price: redeem and switch both refused");

        // 9. Prices are refreshed and the manager parks the pool in USDC.
        _setPrice(aapl, 100e8);
        _setPrice(tsla, 360e8);
        _setPrice(nvda, 150e8);
        _switch(address(0));
        assertEq(vault.currentStock(), address(0));
        assertEq(nvda.balanceOf(address(vault)), 0, "all NVDA sold");
        assertEq(vault.totalAssets(), usdc.balanceOf(address(vault)), "pool is all USDC");

        // 10. Alice redeems everything while the pool is in USDC.
        _redeemAll(alice, 1_080e6, "10. Alice redeemed");

        // 11. Back into AAPL, then Bob redeems, which makes the vault sell stock to pay him.
        _switch(address(aapl));
        _redeemAll(bob, 1_080e6, "11. Bob redeemed");

        if (!live) {
            assertEq(vault.totalSupply(), 0, "no shares left");
            assertLe(vault.totalAssets(), DUST, "nothing left in the vault");
        }
    }

    // ---------------------------------------------------------------- helpers

    function _created(string memory json, uint256 index, string memory expectedName) private pure returns (address) {
        string memory key = string.concat(".transactions[", vm.toString(index), "]");
        assertEq(
            vm.parseJsonString(json, string.concat(key, ".contractName")), expectedName, "unexpected broadcast file"
        );
        return vm.parseJsonAddress(json, string.concat(key, ".contractAddress"));
    }

    function _setPrice(MockERC20 stock, int256 price) private {
        MockPriceFeed feed = MockPriceFeed(address(vault.feedOf(address(stock))));
        assertTrue(address(feed) != address(0), "stock is not on the vault's allowlist");
        vm.prank(feed.owner());
        feed.setPrice(price);
    }

    function _switch(address stock) private {
        vm.prank(manager);
        vault.switchStock(stock);
    }

    function _deposit(address user, uint256 amount) private {
        vm.startPrank(user);
        usdc.faucet(amount);
        usdc.approve(address(vault), amount);
        vault.deposit(amount, user);
        vm.stopPrank();
    }

    function _redeemAll(address user, uint256 expected, string memory label) private {
        uint256 shares = vault.balanceOf(user);
        vm.prank(user);
        vault.redeem(shares, user, user);
        assertEq(vault.balanceOf(user), 0, "shares burned");
        assertApproxEqAbs(usdc.balanceOf(user), expected, DUST, label);
        console.log(label, usdc.balanceOf(user));
    }

    function _assertValue(address user, uint256 expected, string memory label) private view {
        uint256 value = vault.convertToAssets(vault.balanceOf(user));
        assertApproxEqAbs(value, expected, DUST, label);
        console.log(label, value);
    }
}
