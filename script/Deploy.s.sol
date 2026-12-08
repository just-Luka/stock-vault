// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {StockVault} from "../src/StockVault.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockPriceFeed} from "../src/mocks/MockPriceFeed.sol";
import {MockStockExchange} from "../src/mocks/MockStockExchange.sol";

/// @notice Deploys the whole prototype: mock USDC, three mock stocks with
///         price feeds, the mock exchange and the vault (starting in AAPL).
///         The broadcasting account becomes the manager.
contract Deploy is Script {
    // Filled in by run(), so tests can deploy with this script and read the result.
    MockERC20 public usdc;
    MockStockExchange public exchange;
    StockVault public vault;
    address public aapl;
    address public tsla;
    address public nvda;

    function run() external {
        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();

        usdc = new MockERC20("Mock USDC", "mUSDC", 6, 100_000e6);
        exchange = new MockStockExchange(usdc);
        usdc.setMinter(address(exchange), true);

        vault = new StockVault(IERC20(address(usdc)), exchange, deployer);

        aapl = _addStock("Mock Apple", "mAAPL", 250e8);
        tsla = _addStock("Mock Tesla", "mTSLA", 400e8);
        nvda = _addStock("Mock Nvidia", "mNVDA", 150e8);

        vault.switchStock(aapl);
        vm.stopBroadcast();

        console.log("USDC     ", address(usdc));
        console.log("Exchange ", address(exchange));
        console.log("Vault    ", address(vault));
        console.log("mAAPL    ", aapl, address(vault.feedOf(aapl)));
        console.log("mTSLA    ", tsla, address(vault.feedOf(tsla)));
        console.log("mNVDA    ", nvda, address(vault.feedOf(nvda)));
    }

    function _addStock(string memory name, string memory symbol, int256 price) private returns (address) {
        MockERC20 stock = new MockERC20(name, symbol, 18, 0);
        MockPriceFeed feed = new MockPriceFeed(string.concat(symbol, " / USD"), price);
        stock.setMinter(address(exchange), true);
        exchange.listStock(address(stock), feed);
        vault.allowStock(address(stock), feed);
        return address(stock);
    }
}
