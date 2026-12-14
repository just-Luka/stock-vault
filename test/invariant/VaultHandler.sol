// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {StockVault} from "../../src/StockVault.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockPriceFeed} from "../../src/mocks/MockPriceFeed.sol";

/// @notice The only contract the invariant fuzzer calls. Each function is one
///         thing that can happen to the vault: a user deposits, mints,
///         withdraws or redeems, the manager switches, a price moves, time
///         passes. Inputs are bounded so that every call is one that should
///         succeed; a vault call that reverts anyway is counted.
///
///         Ghost variables keep what the vault itself does not record:
///
///         `entitlement[actor]`  the most USDC the actor could fairly take out
///             now: what they paid in, carried along by every price move of
///             the held stock, less what they already took out, plus 2 units
///             of rounding per operation (dust is owed to whoever is in the
///             pool, so it is allowed for, not ignored).
///         `virtualEntitlement`  the same for the vault's 1e12 virtual shares,
///             which act like a holder who put in 1 unit at the start. It is
///             the cap on what is left in the vault once everybody is out.
///         `sharePriceJumps`     times the share price moved by more than
///             rounding during a call that is not a price change.
contract VaultHandler is Test {
    uint256 public constant MIN_PRICE = 0.01e8; // $0.01
    uint256 public constant MAX_PRICE = 100_000e8; // $100,000
    uint256 public constant MAX_DEPOSIT = 1_000_000e6; // 1,000,000 USDC
    uint256 constant VIRTUAL_SHARES = 1e12; // 10 ** _decimalsOffset()

    StockVault public immutable vault;
    MockERC20 public immutable usdc;
    address public immutable manager;
    MockERC20[] public stocks;
    MockPriceFeed[] public feeds;
    address[] public actors;

    /// @dev The fuzzer's own clock. Re-applied at the start of every call.
    uint256 public currentTime;

    mapping(address actor => uint256) public entitlement;
    mapping(address actor => uint256) public deposited;
    mapping(address actor => uint256) public withdrawn;
    uint256 public virtualEntitlement = 1;

    uint256 public unexpectedReverts;
    bytes public lastRevert;
    uint256 public sharePriceJumps;
    uint256 public overpayments;
    uint256 public previewMismatches;
    mapping(bytes32 action => uint256) public calls;

    constructor(
        StockVault vault_,
        MockERC20 usdc_,
        address manager_,
        MockERC20[] memory stocks_,
        MockPriceFeed[] memory feeds_,
        address[] memory actors_
    ) {
        vault = vault_;
        usdc = usdc_;
        manager = manager_;
        stocks = stocks_;
        feeds = feeds_;
        actors = actors_;
        currentTime = block.timestamp;
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function stockCount() external view returns (uint256) {
        return stocks.length;
    }

    // ------------------------------------------------------------- modifiers

    modifier useClock() {
        vm.warp(currentTime);
        _;
    }

    /// @dev For every action except a price change: the share price, as the
    ///      fraction (totalAssets + 1) / (totalSupply + 1e12), may move by at
    ///      most about one unit of pool value. Compared by cross-multiplying.
    modifier sharePriceUnmoved() {
        uint256 assets0 = vault.totalAssets() + 1;
        uint256 supply0 = vault.totalSupply() + VIRTUAL_SHARES;
        _;
        uint256 assets1 = vault.totalAssets() + 1;
        uint256 supply1 = vault.totalSupply() + VIRTUAL_SHARES;
        uint256 slack = supply0 + assets0;
        if (assets1 * supply0 > assets0 * supply1 + slack || assets1 * supply0 + slack < assets0 * supply1) {
            sharePriceJumps++;
        }
    }

    modifier countOp(bytes32 action) {
        calls[action]++;
        _;
        // Rounding dust from this operation is owed to whoever is in the pool.
        for (uint256 i = 0; i < actors.length; i++) {
            entitlement[actors[i]] += 2;
        }
        virtualEntitlement += 2;
    }

    // ---------------------------------------------------------- user actions

    function deposit(uint256 actorSeed, uint256 assets) external useClock countOp("deposit") sharePriceUnmoved {
        address actor = _actor(actorSeed);
        assets = bound(assets, 1, MAX_DEPOSIT);
        usdc.mint(actor, assets);

        uint256 preview = vault.previewDeposit(assets);
        vm.startPrank(actor);
        usdc.approve(address(vault), assets);
        try vault.deposit(assets, actor) returns (uint256 shares) {
            if (shares != preview) previewMismatches++;
            _paidIn(actor, assets);
        } catch (bytes memory reason) {
            _unexpected(reason);
        }
        vm.stopPrank();
    }

    function mint(uint256 actorSeed, uint256 shares) external useClock countOp("mint") sharePriceUnmoved {
        address actor = _actor(actorSeed);
        shares = bound(shares, 1, MAX_DEPOSIT * VIRTUAL_SHARES);
        uint256 preview = vault.previewMint(shares);
        usdc.mint(actor, preview);

        vm.startPrank(actor);
        usdc.approve(address(vault), preview);
        try vault.mint(shares, actor) returns (uint256 assets) {
            if (assets != preview) previewMismatches++;
            _paidIn(actor, assets);
        } catch (bytes memory reason) {
            _unexpected(reason);
        }
        vm.stopPrank();
    }

    function withdraw(uint256 actorSeed, uint256 assets) external useClock countOp("withdraw") sharePriceUnmoved {
        address actor = _actor(actorSeed);
        uint256 max = vault.maxWithdraw(actor);
        if (max == 0) return;
        assets = bound(assets, 1, max);

        uint256 preview = vault.previewWithdraw(assets);
        uint256 before = usdc.balanceOf(actor);
        vm.prank(actor);
        try vault.withdraw(assets, actor, actor) returns (uint256 shares) {
            if (shares != preview) previewMismatches++;
            if (usdc.balanceOf(actor) - before != assets) previewMismatches++;
            _paidOut(actor, assets);
        } catch (bytes memory reason) {
            _unexpected(reason);
        }
    }

    function redeem(uint256 actorSeed, uint256 shares) external useClock countOp("redeem") sharePriceUnmoved {
        address actor = _actor(actorSeed);
        uint256 balance = vault.balanceOf(actor);
        if (balance == 0) return;
        shares = bound(shares, 1, balance);

        uint256 preview = vault.previewRedeem(shares);
        uint256 before = usdc.balanceOf(actor);
        vm.prank(actor);
        try vault.redeem(shares, actor, actor) returns (uint256 assets) {
            if (assets != preview) previewMismatches++;
            if (usdc.balanceOf(actor) - before != assets) previewMismatches++;
            _paidOut(actor, assets);
        } catch (bytes memory reason) {
            _unexpected(reason);
        }
    }

    function redeemAll(uint256 actorSeed) external useClock countOp("redeemAll") sharePriceUnmoved {
        address actor = _actor(actorSeed);
        uint256 balance = vault.balanceOf(actor);
        if (balance == 0) return;

        vm.prank(actor);
        try vault.redeem(balance, actor, actor) returns (uint256 assets) {
            _paidOut(actor, assets);
        } catch (bytes memory reason) {
            _unexpected(reason);
        }
    }

    // -------------------------------------------------------- manager action

    /// @dev 0 .. stocks-1 are the stocks, the last option is address(0): park in USDC.
    function switchStock(uint256 targetSeed) external useClock countOp("switchStock") sharePriceUnmoved {
        uint256 options = stocks.length + 1;
        uint256 pick = bound(targetSeed, 0, options - 1);
        address target = _option(pick);
        if (target == vault.currentStock()) target = _option((pick + 1) % options);

        vm.prank(manager);
        try vault.switchStock(target) {}
        catch (bytes memory reason) {
            _unexpected(reason);
        }
    }

    // ------------------------------------------------------- price and clock

    /// @dev Moves one stock's price by up to 2x either way, inside [$0.01, $100,000].
    function setPrice(uint256 stockSeed, uint256 priceSeed) external useClock countOp("setPrice") {
        uint256 i = bound(stockSeed, 0, stocks.length - 1);
        uint256 oldPrice = _priceOf(i);
        uint256 newPrice = bound(priceSeed, Math.max(MIN_PRICE, oldPrice / 2), Math.min(MAX_PRICE, oldPrice * 2));

        bool held = address(stocks[i]) == vault.currentStock();
        uint256 assets0 = vault.totalAssets();
        feeds[i].setPrice(int256(newPrice));

        if (held) {
            // Every claim on the pool moves with the held stock.
            for (uint256 a = 0; a < actors.length; a++) {
                entitlement[actors[a]] = Math.mulDiv(entitlement[actors[a]], newPrice, oldPrice, Math.Rounding.Ceil) + 1;
            }
            virtualEntitlement = Math.mulDiv(virtualEntitlement, newPrice, oldPrice, Math.Rounding.Ceil) + 1;
        } else if (vault.totalAssets() != assets0) {
            sharePriceJumps++; // a stock the pool does not hold must not matter
        }
    }

    /// @dev Lets up to 2 days pass, then refreshes any feed that is about to
    ///      go stale, so prices are aged but never past `maxPriceAge`.
    function warp(uint256 secondsSeed) external useClock countOp("warp") sharePriceUnmoved {
        currentTime += bound(secondsSeed, 1, 2 days);
        vm.warp(currentTime);

        uint256 limit = vault.maxPriceAge() - 1 hours;
        for (uint256 i = 0; i < feeds.length; i++) {
            (, int256 answer,, uint256 updatedAt,) = feeds[i].latestRoundData();
            if (currentTime - updatedAt > limit) feeds[i].setPrice(answer);
        }
    }

    // -------------------------------------------------------------- internals

    function _actor(uint256 seed) private view returns (address) {
        return actors[bound(seed, 0, actors.length - 1)];
    }

    function _option(uint256 i) private view returns (address) {
        return i < stocks.length ? address(stocks[i]) : address(0);
    }

    function _priceOf(uint256 i) private view returns (uint256) {
        (, int256 answer,,,) = feeds[i].latestRoundData();
        return uint256(answer);
    }

    function _paidIn(address actor, uint256 assets) private {
        deposited[actor] += assets;
        entitlement[actor] += assets;
    }

    function _paidOut(address actor, uint256 assets) private {
        withdrawn[actor] += assets;
        if (assets > entitlement[actor]) {
            overpayments++;
            entitlement[actor] = 0;
        } else {
            entitlement[actor] -= assets;
        }
    }

    function _unexpected(bytes memory reason) private {
        unexpectedReverts++;
        lastRevert = reason;
    }
}
