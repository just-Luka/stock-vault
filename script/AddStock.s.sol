// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {StockVault} from "../src/StockVault.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockPriceFeed} from "../src/mocks/MockPriceFeed.sol";
import {MockStockExchange} from "../src/mocks/MockStockExchange.sol";

/// @notice Adds one more mock stock to the deployment recorded in
///         broadcast/Deploy.s.sol/<chain id>/: the token, its price feed, the
///         exchange listing and the vault's allowlist entry.
///         Must be run by the manager wallet, which also owns the exchange.
///
///         forge script script/AddStock.s.sol \
///           --sig "run(string,string,int256)" "Mock Microsoft" mMSFT 45000000000 \
///           --rpc-url https://sepolia.base.org --account <keystore name> --broadcast
///
///         The price has 8 decimals: 45000000000 is $450.
contract AddStock is Script {
    function run(string calldata name, string calldata symbol, int256 price) external returns (address, address) {
        string memory path = string.concat("broadcast/Deploy.s.sol/", vm.toString(block.chainid), "/run-latest.json");
        require(block.chainid != 1 && block.chainid != 8453, "testnets only");
        require(vm.exists(path), "no recorded deployment for this chain");

        // Positions follow the order of transactions in script/Deploy.s.sol.
        string memory json = vm.readFile(path);
        MockStockExchange exchange = MockStockExchange(_created(json, 1));
        StockVault vault = StockVault(_created(json, 3));

        return add(vault, exchange, name, symbol, price);
    }

    /// @dev Split from run() so a test can call it on a fresh deployment.
    function add(StockVault vault, MockStockExchange exchange, string memory name, string memory symbol, int256 price)
        public
        returns (address stock, address feed)
    {
        require(price > 0, "price must be above zero");
        require(address(vault.EXCHANGE()) == address(exchange), "this exchange is not the vault's");

        vm.startBroadcast();
        (, address me,) = vm.readCallers();
        require(me == vault.owner(), "run this with the manager wallet");
        require(me == exchange.owner(), "the manager wallet does not own the exchange");

        MockERC20 token = new MockERC20(name, symbol, 18, 0);
        MockPriceFeed priceFeed = new MockPriceFeed(string.concat(symbol, " / USD"), price);
        token.setMinter(address(exchange), true);
        exchange.listStock(address(token), priceFeed);
        vault.allowStock(address(token), priceFeed);
        vm.stopBroadcast();

        console.log("Stock", address(token));
        console.log("Feed ", address(priceFeed));
        return (address(token), address(priceFeed));
    }

    function _created(string memory json, uint256 index) private pure returns (address) {
        return vm.parseJsonAddress(json, string.concat(".transactions[", vm.toString(index), "].contractAddress"));
    }
}
