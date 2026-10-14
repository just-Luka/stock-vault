// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {AggregatorV3Interface} from "../interfaces/AggregatorV3Interface.sol";

/// @notice Testnet-only price feed. The owner sets the USD price by hand.
contract MockPriceFeed is AggregatorV3Interface, Ownable {
    uint8 public constant decimals = 8;
    uint256 public constant version = 1;
    string public description;

    uint80 private _roundId;
    int256 private _answer;
    uint256 private _updatedAt;

    error InvalidPrice();

    constructor(string memory description_, int256 initialPrice) Ownable(msg.sender) {
        description = description_;
        _set(initialPrice);
    }

    /// @param price USD price with 8 decimals, e.g. 250e8 for $250.
    function setPrice(int256 price) external onlyOwner {
        _set(price);
    }

    function _set(int256 price) private {
        if (price <= 0) revert InvalidPrice();
        _roundId++;
        _answer = price;
        _updatedAt = block.timestamp;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (_roundId, _answer, _updatedAt, _updatedAt, _roundId);
    }

    function getRoundData(uint80) external view returns (uint80, int256, uint256, uint256, uint80) {
        return (_roundId, _answer, _updatedAt, _updatedAt, _roundId);
    }
}
