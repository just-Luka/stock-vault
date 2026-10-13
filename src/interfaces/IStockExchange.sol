// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice The minimal swap venue the vault needs. The mock implements it;
///         a real DEX adapter would implement the same two functions.
interface IStockExchange {
    /// @notice Spend `usdcIn` USDC, receive at least `minStockOut` of `stock`.
    function buy(address stock, uint256 usdcIn, uint256 minStockOut) external returns (uint256 stockOut);

    /// @notice Sell `stockIn` of `stock`, receive at least `minUsdcOut` USDC.
    function sell(address stock, uint256 stockIn, uint256 minUsdcOut) external returns (uint256 usdcOut);
}
