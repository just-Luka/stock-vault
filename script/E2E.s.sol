// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {StockVault} from "../src/StockVault.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockPriceFeed} from "../src/mocks/MockPriceFeed.sol";

/// @notice Runs a deposit -> switch -> redeem story with REAL transactions on
///         the testnet deployment recorded in broadcast/Deploy.s.sol/<chain id>/.
///         Must be run by the manager wallet, which also owns the mock feeds.
///
///         forge script script/E2E.s.sol --rpc-url https://sepolia.base.org \
///           --account <keystore name> --broadcast
///
///         Every step is checked before anything is sent; if a check fails,
///         nothing is broadcast. It ends where it started: the wallet's USDC
///         is redeemed, prices are back at their deploy values and the pool
///         is in mAAPL.
contract E2E is Script {
    uint256 constant DUST = 100; // 0.0001 USDC of rounding
    uint256 constant AMOUNT = 1_000e6;

    MockERC20 usdc;
    StockVault vault;
    address aapl;
    address tsla;
    address nvda;

    function run() external {
        string memory path = string.concat("broadcast/Deploy.s.sol/", vm.toString(block.chainid), "/run-latest.json");
        require(block.chainid != 1 && block.chainid != 8453, "testnets only");
        require(vm.exists(path), "no recorded deployment for this chain");

        // Positions follow the order of transactions in script/Deploy.s.sol.
        string memory json = vm.readFile(path);
        usdc = MockERC20(_created(json, 0));
        vault = StockVault(_created(json, 3));
        aapl = _created(json, 4);
        tsla = _created(json, 9);
        nvda = _created(json, 14);

        vm.startBroadcast();
        (, address me,) = vm.readCallers();
        require(me == vault.owner(), "run this with the manager wallet");
        console.log("Vault  ", address(vault));
        console.log("Manager", me);

        // Fresh, known prices to start from (the mock feeds go stale after a day).
        _setPrice(aapl, 250e8);
        _setPrice(tsla, 400e8);
        _setPrice(nvda, 150e8);
        if (vault.currentStock() != aapl) vault.switchStock(aapl);

        // 1. Deposit 1,000 USDC. The vault buys 4 AAPL at $250.
        uint256 usdcBefore = usdc.balanceOf(me);
        uint256 aaplBefore = MockERC20(aapl).balanceOf(address(vault));
        usdc.faucet(AMOUNT);
        usdc.approve(address(vault), AMOUNT);
        uint256 shares = vault.deposit(AMOUNT, me);
        require(MockERC20(aapl).balanceOf(address(vault)) - aaplBefore == 4e18, "deposit did not buy 4 AAPL");
        _check(shares, 1_000e6, "1. Deposited, value");

        // 2. AAPL rises 20%.
        _setPrice(aapl, 300e8);
        _check(shares, 1_200e6, "2. AAPL +20%, value");

        // 3. Switch the whole pool from AAPL to TSLA.
        vault.switchStock(tsla);
        require(vault.currentStock() == tsla, "current stock is not TSLA");
        require(MockERC20(aapl).balanceOf(address(vault)) == 0, "AAPL left after switch");
        require(MockERC20(tsla).balanceOf(address(vault)) > 0, "no TSLA after switch");
        _check(shares, 1_200e6, "3. Switched to TSLA, value");

        // 4. The pool follows TSLA now, not AAPL.
        _setPrice(aapl, 100e8);
        _check(shares, 1_200e6, "4. AAPL crash (not held), value");
        _setPrice(tsla, 360e8);
        _check(shares, 1_080e6, "4. TSLA -10%, value");

        // 5. Switch to NVDA, then park in USDC.
        vault.switchStock(nvda);
        require(MockERC20(tsla).balanceOf(address(vault)) == 0, "TSLA left after switch");
        _check(shares, 1_080e6, "5. Switched to NVDA, value");
        vault.switchStock(address(0));
        require(MockERC20(nvda).balanceOf(address(vault)) == 0, "NVDA left after switch");
        require(vault.totalAssets() == usdc.balanceOf(address(vault)), "pool is not all USDC");
        _check(shares, 1_080e6, "5. Parked in USDC, value");

        // 6. Put prices back, return to AAPL and redeem, which sells stock to pay out.
        _setPrice(aapl, 250e8);
        _setPrice(tsla, 400e8);
        vault.switchStock(aapl);
        vault.redeem(shares, me, me);
        uint256 received = usdc.balanceOf(me) - usdcBefore;
        require(_near(received, 1_080e6), "redeem paid the wrong amount");
        console.log("6. Redeemed, USDC received", received);

        vm.stopBroadcast();
        console.log("All checks passed.");
    }

    function _created(string memory json, uint256 index) private pure returns (address) {
        return vm.parseJsonAddress(json, string.concat(".transactions[", vm.toString(index), "].contractAddress"));
    }

    function _setPrice(address stock, int256 price) private {
        MockPriceFeed(address(vault.feedOf(stock))).setPrice(price);
    }

    function _check(uint256 shares, uint256 expected, string memory label) private view {
        uint256 value = vault.convertToAssets(shares);
        require(_near(value, expected), label);
        console.log(label, value);
    }

    function _near(uint256 a, uint256 b) private pure returns (bool) {
        return a > b ? a - b <= DUST : b - a <= DUST;
    }
}
