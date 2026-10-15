// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AggregatorV3Interface} from "../interfaces/AggregatorV3Interface.sol";
import {IStockExchange} from "../interfaces/IStockExchange.sol";
import {MockERC20} from "./MockERC20.sol";

/// @notice Testnet-only stand-in for a DEX. Swaps USDC <-> stock tokens at
///         exactly the feed price, with unlimited liquidity: it burns what it
///         receives and mints what it pays out. It must be a minter on the
///         mock USDC and on every listed stock token.
contract MockStockExchange is IStockExchange, Ownable {
    using SafeERC20 for IERC20;

    MockERC20 public immutable USDC;
    mapping(address stock => AggregatorV3Interface) public feedOf;

    event StockListed(address indexed stock, address indexed feed);
    event Bought(address indexed buyer, address indexed stock, uint256 usdcIn, uint256 stockOut);
    event Sold(address indexed seller, address indexed stock, uint256 stockIn, uint256 usdcOut);

    error NotListed();
    error ZeroAddress();
    error Slippage();

    constructor(MockERC20 usdc) Ownable(msg.sender) {
        USDC = usdc;
    }

    function listStock(address stock, AggregatorV3Interface feed) external onlyOwner {
        if (stock == address(0) || address(feed) == address(0)) revert ZeroAddress();
        feedOf[stock] = feed;
        emit StockListed(stock, address(feed));
    }

    function buy(address stock, uint256 usdcIn, uint256 minStockOut) external returns (uint256 stockOut) {
        (uint256 price, uint256 scale) = _quote(stock);
        stockOut = usdcIn * scale / price;
        if (stockOut < minStockOut) revert Slippage();

        IERC20(address(USDC)).safeTransferFrom(msg.sender, address(this), usdcIn);
        USDC.burn(usdcIn);
        MockERC20(stock).mint(msg.sender, stockOut);
        emit Bought(msg.sender, stock, usdcIn, stockOut);
    }

    function sell(address stock, uint256 stockIn, uint256 minUsdcOut) external returns (uint256 usdcOut) {
        (uint256 price, uint256 scale) = _quote(stock);
        usdcOut = stockIn * price / scale;
        if (usdcOut < minUsdcOut) revert Slippage();

        IERC20(stock).safeTransferFrom(msg.sender, address(this), stockIn);
        MockERC20(stock).burn(stockIn);
        USDC.mint(msg.sender, usdcOut);
        emit Sold(msg.sender, stock, stockIn, usdcOut);
    }

    /// @dev usdc = stock * price / scale
    function _quote(address stock) private view returns (uint256 price, uint256 scale) {
        AggregatorV3Interface feed = feedOf[stock];
        if (address(feed) == address(0)) revert NotListed();
        (, int256 answer,,,) = feed.latestRoundData();
        price = uint256(answer);
        scale = 10 ** (IERC20Metadata(stock).decimals() + feed.decimals() - USDC.decimals());
    }
}
