// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @notice Testnet-only token used for mock USDC and mock stocks.
///         Approved minters (the mock exchange) can mint and burn.
///         If the faucet is enabled, anyone can mint themselves a capped amount.
contract MockERC20 is ERC20, Ownable {
    uint8 private immutable _DECIMALS;
    uint256 public immutable FAUCET_MAX; // 0 = faucet disabled

    mapping(address => bool) public isMinter;

    error NotMinter();
    error FaucetLimit();

    constructor(string memory name_, string memory symbol_, uint8 decimals_, uint256 faucetMax_)
        ERC20(name_, symbol_)
        Ownable(msg.sender)
    {
        _DECIMALS = decimals_;
        FAUCET_MAX = faucetMax_;
    }

    modifier onlyMinter() {
        if (!isMinter[msg.sender]) revert NotMinter();
        _;
    }

    function decimals() public view override returns (uint8) {
        return _DECIMALS;
    }

    function setMinter(address minter, bool allowed) external onlyOwner {
        isMinter[minter] = allowed;
    }

    function mint(address to, uint256 amount) external onlyMinter {
        _mint(to, amount);
    }

    function burn(uint256 amount) external onlyMinter {
        _burn(msg.sender, amount);
    }

    /// @notice Free test tokens, up to FAUCET_MAX per call.
    function faucet(uint256 amount) external {
        if (amount > FAUCET_MAX) revert FaucetLimit();
        _mint(msg.sender, amount);
    }
}
