// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";

/// @title PermanentAdmin — a default admin that can change hands but can never be given up
/// @notice OpenZeppelin's AccessControlDefaultAdminRules lets the default admin renounce in two
///         steps: `beginDefaultAdminTransfer(address(0))`, wait, `renounceRole`. A contract whose
///         pauser can pause but only whose admin can unpause must never lose its admin: a pause
///         after that would be permanent, and no role could ever be granted or revoked again.
///         This base closes both steps:
///           - `beginDefaultAdminTransfer(address(0))` reverts, so no hand-over to the zero
///             address can even be scheduled;
///           - `renounceRole(DEFAULT_ADMIN_ROLE, ...)` reverts, whatever is scheduled.
///         A hand-over to a real account is unchanged (two steps, with the delay), and every
///         other role can still be renounced by its holder. `revokeRole(DEFAULT_ADMIN_ROLE, ...)`
///         and `grantRole(DEFAULT_ADMIN_ROLE, ...)` already revert in OpenZeppelin.
///         Consequence: `defaultAdmin()` is never the zero address after construction.
///
///         The hand-over delay is bounded as well. With an absurd delay (OpenZeppelin accepts up
///         to 2^48 seconds) a hand-over could be started but never completed: the role would be
///         frozen with whoever holds it. The delay given at construction and every delay
///         scheduled with `changeDefaultAdminDelay` is at most MAX_DEFAULT_ADMIN_DELAY (30 days).
/// @dev The deriving contract passes `(adminDelay, admin)` to AccessControlDefaultAdminRules.
abstract contract PermanentAdmin is AccessControlDefaultAdminRules {
    /// @notice Longest delay of a default-admin hand-over: 30 days.
    uint48 public constant MAX_DEFAULT_ADMIN_DELAY = 30 days;

    /// @dev The default admin role can be handed over, never renounced or sent to address(0).
    error DefaultAdminRequired();
    /// @dev A hand-over delay above MAX_DEFAULT_ADMIN_DELAY (at construction or in
    ///      `changeDefaultAdminDelay`).
    error DefaultAdminDelayTooLong(uint48 delay, uint48 max);

    /// @dev Runs after AccessControlDefaultAdminRules' constructor, which stored the delay.
    constructor() {
        uint48 delay = defaultAdminDelay();
        if (delay > MAX_DEFAULT_ADMIN_DELAY) revert DefaultAdminDelayTooLong(delay, MAX_DEFAULT_ADMIN_DELAY);
    }

    /// @dev `changeDefaultAdminDelay` (default admin only) schedules through here: a delay above
    ///      MAX_DEFAULT_ADMIN_DELAY reverts. The bound is checked after the role, so a caller
    ///      without the role gets the access error whatever delay it asks for.
    function _changeDefaultAdminDelay(uint48 newDelay) internal virtual override {
        if (newDelay > MAX_DEFAULT_ADMIN_DELAY) revert DefaultAdminDelayTooLong(newDelay, MAX_DEFAULT_ADMIN_DELAY);
        super._changeDefaultAdminDelay(newDelay);
    }

    /// @notice Start handing the default admin to `newAdmin`. Reverts for the zero address.
    function beginDefaultAdminTransfer(address newAdmin) public virtual override {
        if (newAdmin == address(0)) revert DefaultAdminRequired();
        super.beginDefaultAdminTransfer(newAdmin);
    }

    /// @notice Give up a role held by the caller. Reverts for DEFAULT_ADMIN_ROLE.
    function renounceRole(bytes32 role, address account) public virtual override {
        if (role == DEFAULT_ADMIN_ROLE) revert DefaultAdminRequired();
        super.renounceRole(role, account);
    }
}
