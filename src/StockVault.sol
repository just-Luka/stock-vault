// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {IStockExchange} from "./interfaces/IStockExchange.sol";

/// @title StockVault
/// @notice A fund token backed by ONE stock token at a time.
///         - Users deposit USDC and receive vault shares (the fund token).
///         - Deposits are immediately swapped into the current stock.
///         - The share price follows the stock's price feed.
///         - The manager (owner) can switch the whole pool to another allowed stock.
/// @dev    TESTNET PROTOTYPE. Not audited. No fees, timelock or market-hours rules.
contract StockVault is ERC4626, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_SLIPPAGE_BPS = 500; // manager can never allow more than 5%

    IStockExchange public immutable EXCHANGE;

    /// @notice Stock the pool currently holds. address(0) means the pool sits in USDC.
    address public currentStock;

    /// @notice Price feed for each allowed stock. address(0) means not allowed.
    mapping(address stock => AggregatorV3Interface) public feedOf;

    /// @notice A feed price older than this is rejected.
    uint256 public maxPriceAge = 1 days;

    /// @notice Worst acceptable trade price versus the feed, in basis points.
    uint256 public maxSlippageBps = 50;

    event StockAllowed(address indexed stock, address indexed feed);
    event StockRemoved(address indexed stock);
    event StockSwitched(address indexed from, address indexed to, uint256 usdcValue);
    event MaxPriceAgeSet(uint256 maxPriceAge);
    event MaxSlippageSet(uint256 maxSlippageBps);

    error ZeroAddress();
    error StockNotAllowed(address stock);
    error StockInUse(address stock);
    error SameStock();
    error InvalidPrice(address stock);
    error StalePrice(address stock, uint256 updatedAt);
    error SlippageTooHigh();
    error InvalidMaxPriceAge();

    constructor(IERC20 usdc, IStockExchange exchange, address manager)
        ERC20("Lipa Coin", "LIPA")
        ERC4626(usdc)
        Ownable(manager)
    {
        if (address(exchange) == address(0)) revert ZeroAddress();
        EXCHANGE = exchange;
    }

    // ---------------------------------------------------------------- manager

    /// @notice Allow a stock token to be held, with its price feed.
    function allowStock(address stock, AggregatorV3Interface feed) external onlyOwner {
        if (stock == address(0) || address(feed) == address(0)) revert ZeroAddress();
        feedOf[stock] = feed;
        _price(stock); // the feed must work right now
        emit StockAllowed(stock, address(feed));
    }

    /// @notice Remove a stock from the allowlist. Not possible while it is held.
    function removeStock(address stock) external onlyOwner {
        if (stock == currentStock) revert StockInUse(stock);
        delete feedOf[stock];
        emit StockRemoved(stock);
    }

    /// @notice Sell everything and move the whole pool into `newStock`.
    ///         Pass address(0) to move the pool to USDC.
    function switchStock(address newStock) external onlyOwner nonReentrant {
        address old = currentStock;
        if (newStock == old) revert SameStock();
        if (newStock != address(0) && address(feedOf[newStock]) == address(0)) revert StockNotAllowed(newStock);

        if (old != address(0)) _sell(old, IERC20(old).balanceOf(address(this)));
        currentStock = newStock;

        uint256 usdc = IERC20(asset()).balanceOf(address(this));
        if (newStock != address(0)) _buy(newStock, usdc);

        emit StockSwitched(old, newStock, usdc);
    }

    function setMaxPriceAge(uint256 newMaxPriceAge) external onlyOwner {
        if (newMaxPriceAge == 0) revert InvalidMaxPriceAge();
        maxPriceAge = newMaxPriceAge;
        emit MaxPriceAgeSet(newMaxPriceAge);
    }

    function setMaxSlippageBps(uint256 newMaxSlippageBps) external onlyOwner {
        if (newMaxSlippageBps > MAX_SLIPPAGE_BPS) revert SlippageTooHigh();
        maxSlippageBps = newMaxSlippageBps;
        emit MaxSlippageSet(newMaxSlippageBps);
    }

    // ------------------------------------------------------------------ views

    /// @notice Total pool value in USDC: idle USDC plus the stock at feed price.
    function totalAssets() public view override returns (uint256) {
        uint256 usdc = IERC20(asset()).balanceOf(address(this));
        address stock = currentStock;
        if (stock == address(0)) return usdc;
        return usdc + _stockToUsdc(stock, IERC20(stock).balanceOf(address(this)), Math.Rounding.Floor);
    }

    /// @notice USDC value of one whole share (1e18 units), 6 decimals.
    function sharePrice() external view returns (uint256) {
        return convertToAssets(10 ** decimals());
    }

    // -------------------------------------------------------------- internals

    /// @dev Shares get 6 + 12 = 18 decimals; the offset also blunts the
    ///      first-depositor "inflation" attack.
    function _decimalsOffset() internal pure override returns (uint8) {
        return 12;
    }

    /// @dev Take the USDC, mint shares, then put the USDC into the current stock.
    function _deposit(address caller, address receiver, uint256 assets, uint256 shares)
        internal
        override
        nonReentrant
    {
        super._deposit(caller, receiver, assets, shares);
        address stock = currentStock;
        if (stock != address(0)) _buy(stock, assets);
    }

    /// @dev Sell just enough stock to cover the payout, then burn shares and pay.
    function _withdraw(address caller, address receiver, address owner_, uint256 assets, uint256 shares)
        internal
        override
        nonReentrant
    {
        uint256 idle = IERC20(asset()).balanceOf(address(this));
        address stock = currentStock;
        if (assets > idle && stock != address(0)) {
            uint256 toSell = _usdcToStock(stock, assets - idle, Math.Rounding.Ceil);
            _sell(stock, Math.min(toSell, IERC20(stock).balanceOf(address(this))));
        }
        super._withdraw(caller, receiver, owner_, assets, shares);
    }

    function _buy(address stock, uint256 usdcIn) private {
        if (usdcIn == 0) return;
        uint256 minOut = _usdcToStock(stock, usdcIn, Math.Rounding.Floor) * (BPS - maxSlippageBps) / BPS;
        IERC20(asset()).forceApprove(address(EXCHANGE), usdcIn);
        EXCHANGE.buy(stock, usdcIn, minOut);
    }

    function _sell(address stock, uint256 stockIn) private {
        if (stockIn == 0) return;
        uint256 minOut = _stockToUsdc(stock, stockIn, Math.Rounding.Floor) * (BPS - maxSlippageBps) / BPS;
        IERC20(stock).forceApprove(address(EXCHANGE), stockIn);
        EXCHANGE.sell(stock, stockIn, minOut);
    }

    function _stockToUsdc(address stock, uint256 amount, Math.Rounding rounding) private view returns (uint256) {
        (uint256 price, uint256 scale) = _price(stock);
        return Math.mulDiv(amount, price, scale, rounding);
    }

    function _usdcToStock(address stock, uint256 amount, Math.Rounding rounding) private view returns (uint256) {
        (uint256 price, uint256 scale) = _price(stock);
        return Math.mulDiv(amount, scale, price, rounding);
    }

    /// @dev Reads the feed and rejects missing, non-positive or stale prices.
    ///      usdc = stock * price / scale
    function _price(address stock) private view returns (uint256 price, uint256 scale) {
        AggregatorV3Interface feed = feedOf[stock];
        if (address(feed) == address(0)) revert StockNotAllowed(stock);
        (, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        if (answer <= 0) revert InvalidPrice(stock);
        if (updatedAt == 0 || block.timestamp - updatedAt > maxPriceAge) revert StalePrice(stock, updatedAt);
        price = uint256(answer);
        scale = 10 ** (IERC20Metadata(stock).decimals() + feed.decimals() - IERC20Metadata(asset()).decimals());
    }
}
