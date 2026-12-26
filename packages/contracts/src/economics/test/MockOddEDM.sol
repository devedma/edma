// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test-only EDM with a misbehaving `burn(uint256)`, to show BurnReserve does not
///         trust that call's result. Also configurable decimals and a transfer fee.
contract MockOddEDM is ERC20 {
    enum BurnMode {
        NOOP,          // returns successfully, burns nothing
        HALF,          // burns half of the amount
        MOVE,          // moves the tokens to a hoard instead of burning them
        REVERT,        // reverts
        HONEST         // burns the amount
    }

    BurnMode public mode;
    uint8 private immutable _decimals;
    uint256 public transferFeeBps;
    address public constant HOARD = address(0xB0A4D);

    constructor(uint8 decimals_) ERC20("EDMA (odd)", "EDM") {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function setMode(BurnMode mode_) external {
        mode = mode_;
    }

    function setTransferFeeBps(uint256 bps) external {
        transferFeeBps = bps;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function burn(uint256 amount) external {
        if (mode == BurnMode.NOOP) return;
        if (mode == BurnMode.HALF) _burn(msg.sender, amount / 2);
        else if (mode == BurnMode.MOVE) _transfer(msg.sender, HOARD, amount);
        else if (mode == BurnMode.REVERT) revert("no burn");
        else _burn(msg.sender, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (transferFeeBps != 0 && from != address(0) && to != address(0) && to != HOARD) {
            uint256 fee = (value * transferFeeBps) / 10_000;
            super._update(from, address(0), fee);
            value -= fee;
        }
        super._update(from, to, value);
    }
}
