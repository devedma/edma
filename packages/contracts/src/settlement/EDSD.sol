// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IEDSD, IHolderVerifier} from "../interfaces/IEDSD.sol";

/// @title EDSD — EDMA Settlement Dollar
/// @notice ERC-20 with 6 decimals implementing spec §7.2 (E-1 … E-7, D-21).
///
///         Locked balances are real tokens that sit in the holder's wallet: `mintLocked` mints
///         to the holder and raises `lockedOf(holder)`. `balanceOf` includes the locked part;
///         only `balanceOf - lockedOf` (the free balance) can leave the wallet. That single rule
///         is enforced in `_update`, the one function every transfer, `transferFrom` and burn
///         goes through, so it also covers redemption and allowances.
///
///         Invariants:
///           - for every holder, balanceOf(holder) >= lockedOf(holder)
///           - totalLocked == sum of amounts of all LOCKED locks <= totalSupply
///           - balanceOf(address(this)) >= pendingRedemptions
///
///         The contract makes no external calls except an optional `view` (STATICCALL) to the
///         holder verifier, so there is no reentrancy surface.
///
///         Administration (decision D-17: multisig + pause, no upgradeability). There is exactly
///         one default admin; it changes hands in two steps with a delay (OpenZeppelin
///         AccessControlDefaultAdminRules: `beginDefaultAdminTransfer`, wait `defaultAdminDelay`,
///         `acceptDefaultAdminTransfer`), and DEFAULT_ADMIN_ROLE cannot be granted with `grantRole`.
///
///         Emergency pause. PAUSER_ROLE pauses; only the default admin unpauses. While paused every
///         token movement reverts — transfers, `mintLocked`, `release`, `requestRedemption`,
///         `settleRedemption` — with two exceptions that must stay possible during an incident and
///         cannot benefit an attacker: `reclaim` (burns a locked balance) and `rejectRedemption`
///         (returns escrowed tokens to the holder who sent them). The pause is enforced in
///         `_update`; the two exceptions call `_move`, the unpaused core of `_update`, directly,
///         and nothing else does.
contract EDSD is ERC20, AccessControlDefaultAdminRules, Pausable, IEDSD {
    // ─── Roles ──────────────────────────────────────────────────────────────────
    /// @notice May call `mintLocked`, `release` and `reclaim` (the settlement contract).
    bytes32 public constant CONTROLLER_ROLE = keccak256("CONTROLLER_ROLE");
    /// @notice May call `settleRedemption` and `rejectRedemption`.
    bytes32 public constant REDEEMER_ROLE = keccak256("REDEEMER_ROLE");
    /// @notice May call `pause` (a fast "guardian" key). Cannot unpause.
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    // ─── Errors ─────────────────────────────────────────────────────────────────
    error ZeroAddress();
    error ZeroAmount();
    error ZeroLockId();
    error ZeroReference();
    /// @dev The token contract itself cannot hold a lock or receive a fee.
    error InvalidRecipient(address account);
    error LockIdAlreadyUsed(bytes32 lockId);
    error LockNotLocked(bytes32 lockId, LockState state);
    error LengthMismatch(uint256 recipients, uint256 amounts);
    error FeesExceedAmount(uint256 feeTotal, uint256 amount);
    /// @dev A debit would dip into the locked part of `holder`'s balance.
    error InsufficientFreeBalance(address holder, uint256 free, uint256 needed);
    error RedemptionNotPending(uint256 redemptionId, RedemptionState state);
    error HolderNotVerified(address holder);

    // ─── State ──────────────────────────────────────────────────────────────────
    mapping(address => uint256) private _locked;
    mapping(bytes32 => Lock) private _locks;
    mapping(uint256 => Redemption) private _redemptions;

    /// @inheritdoc IEDSD
    uint256 public totalLocked;
    /// @inheritdoc IEDSD
    uint256 public totalRedeemed;
    /// @inheritdoc IEDSD
    uint256 public totalReclaimed;
    /// @inheritdoc IEDSD
    /// @dev Tracked in storage, never derived from balanceOf(address(this)), so EDSD sent
    ///      directly to this contract cannot distort it.
    uint256 public pendingRedemptions;
    /// @inheritdoc IEDSD
    address public holderVerifier;
    /// @dev True only while `requestRedemption` moves EDSD into escrow.
    bool private _escrowing;
    /// @notice Number of redemption requests ever made; also the id of the latest one.
    uint256 public redemptionCount;

    /// @param admin      The default admin (grants the other roles, sets the verifier, unpauses).
    ///                   Must be non-zero (reverts AccessControlInvalidDefaultAdmin).
    /// @param adminDelay Seconds between starting and being able to accept a transfer of the
    ///                   default admin. Zero is allowed (devnets).
    constructor(address admin, uint48 adminDelay)
        ERC20("EDMA Settlement Dollar", "EDSD")
        AccessControlDefaultAdminRules(adminDelay, admin)
    {}

    /// @notice EDSD uses 6 decimals.
    function decimals() public pure override returns (uint8) {
        return 6;
    }

    // ─── Controller ─────────────────────────────────────────────────────────────

    /// @inheritdoc IEDSD
    function mintLocked(address holder, bytes32 lockId, uint256 amount, bytes32 paymentRef)
        external
        onlyRole(CONTROLLER_ROLE)
        whenNotPaused
    {
        if (holder == address(0)) revert ZeroAddress();
        if (holder == address(this)) revert InvalidRecipient(holder);
        if (amount == 0) revert ZeroAmount();
        if (lockId == bytes32(0)) revert ZeroLockId();
        if (paymentRef == bytes32(0)) revert ZeroReference();

        Lock storage l = _locks[lockId];
        if (l.state != LockState.NONE) revert LockIdAlreadyUsed(lockId);

        l.holder = holder;
        l.amount = amount;
        l.state = LockState.LOCKED;

        // Mint first, then lock: a mint is never restricted, and the invariant
        // balanceOf >= lockedOf holds at every point.
        _mint(holder, amount);
        _locked[holder] += amount;
        totalLocked += amount;

        emit LockedMint(lockId, holder, amount, paymentRef);
    }

    /// @inheritdoc IEDSD
    /// @dev Fees move with the internal `_transfer`, so the holder needs no allowance. A zero
    ///      fee amount is skipped. A fee whose recipient is the holder is a self-transfer: it is
    ///      counted in `feeTotal` but stays with the holder.
    function release(bytes32 lockId, address[] calldata feeRecipients, uint256[] calldata feeAmounts)
        external
        onlyRole(CONTROLLER_ROLE)
        whenNotPaused
        returns (uint256 net)
    {
        if (feeRecipients.length != feeAmounts.length) {
            revert LengthMismatch(feeRecipients.length, feeAmounts.length);
        }

        Lock storage l = _locks[lockId];
        if (l.state != LockState.LOCKED) revert LockNotLocked(lockId, l.state);

        address holder = l.holder;
        uint256 amount = l.amount;

        // Unlock BEFORE moving fees, otherwise the transfer rule would block them.
        l.state = LockState.RELEASED;
        _locked[holder] -= amount;
        totalLocked -= amount;

        uint256 feeTotal;
        for (uint256 i = 0; i < feeAmounts.length; ++i) {
            address recipient = feeRecipients[i];
            if (recipient == address(0)) revert ZeroAddress();
            if (recipient == address(this)) revert InvalidRecipient(recipient);
            uint256 fee = feeAmounts[i];
            if (fee == 0) continue;
            feeTotal += fee;
            if (feeTotal > amount) revert FeesExceedAmount(feeTotal, amount);
            _transfer(holder, recipient, fee);
        }

        net = amount - feeTotal;
        emit Released(lockId, holder, amount, feeTotal, net);
    }

    /// @inheritdoc IEDSD
    /// @dev Works while paused: the burn goes through `_move`, not `_update`.
    /// @param refundRef Reference of the off-chain refund; must be non-zero.
    function reclaim(bytes32 lockId, bytes32 refundRef) external onlyRole(CONTROLLER_ROLE) {
        if (refundRef == bytes32(0)) revert ZeroReference();

        Lock storage l = _locks[lockId];
        if (l.state != LockState.LOCKED) revert LockNotLocked(lockId, l.state);

        address holder = l.holder;
        uint256 amount = l.amount;

        // Unlock BEFORE burning, otherwise the transfer rule would block the burn.
        l.state = LockState.RECLAIMED;
        _locked[holder] -= amount;
        totalLocked -= amount;
        totalReclaimed += amount;

        // The lock rule still applies (and holds: the amount was unlocked just above); only the
        // pause is skipped. `holder` is never zero (mintLocked refuses it).
        _move(holder, address(0), amount);

        emit Reclaimed(lockId, holder, amount, refundRef);
    }

    // ─── Redemption ─────────────────────────────────────────────────────────────

    /// @inheritdoc IEDSD
    /// @dev Only free balance can be escrowed: the move goes through `_update`.
    function requestRedemption(uint256 amount, bytes32 payoutRef)
        external
        whenNotPaused
        returns (uint256 redemptionId)
    {
        if (amount == 0) revert ZeroAmount();
        if (payoutRef == bytes32(0)) revert ZeroReference();

        address verifier = holderVerifier;
        if (verifier != address(0) && !IHolderVerifier(verifier).isVerified(msg.sender)) {
            revert HolderNotVerified(msg.sender);
        }

        redemptionId = ++redemptionCount;
        _redemptions[redemptionId] = Redemption({
            holder: msg.sender,
            amount: amount,
            payoutRef: payoutRef,
            state: RedemptionState.PENDING
        });
        pendingRedemptions += amount;

        _escrowing = true;
        _transfer(msg.sender, address(this), amount);
        _escrowing = false;

        emit RedemptionRequested(redemptionId, msg.sender, amount, payoutRef);
    }

    /// @inheritdoc IEDSD
    function settleRedemption(uint256 redemptionId) external onlyRole(REDEEMER_ROLE) whenNotPaused {
        Redemption storage r = _redemptions[redemptionId];
        if (r.state != RedemptionState.PENDING) revert RedemptionNotPending(redemptionId, r.state);

        uint256 amount = r.amount;
        r.state = RedemptionState.SETTLED;
        pendingRedemptions -= amount;
        totalRedeemed += amount;

        _burn(address(this), amount);

        emit RedemptionSettled(redemptionId, r.holder, amount);
    }

    /// @inheritdoc IEDSD
    /// @dev Works while paused: the return goes through `_move`, not `_update`.
    function rejectRedemption(uint256 redemptionId, string calldata reason) external onlyRole(REDEEMER_ROLE) {
        Redemption storage r = _redemptions[redemptionId];
        if (r.state != RedemptionState.PENDING) revert RedemptionNotPending(redemptionId, r.state);

        uint256 amount = r.amount;
        address holder = r.holder;
        r.state = RedemptionState.REJECTED;
        pendingRedemptions -= amount;

        // `holder` asked for the redemption, so it is never zero and never this contract.
        _move(address(this), holder, amount);

        emit RedemptionRejected(redemptionId, holder, amount, reason);
    }

    /// @inheritdoc IEDSD
    function setHolderVerifier(address verifier) external onlyRole(DEFAULT_ADMIN_ROLE) {
        holderVerifier = verifier;
        emit HolderVerifierSet(verifier);
    }

    // ─── Emergency pause ────────────────────────────────────────────────────────

    /// @inheritdoc IEDSD
    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    /// @inheritdoc IEDSD
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    // ─── Views ──────────────────────────────────────────────────────────────────

    /// @inheritdoc IEDSD
    function lockedOf(address holder) external view returns (uint256) {
        return _locked[holder];
    }

    /// @inheritdoc IEDSD
    function freeBalanceOf(address holder) external view returns (uint256) {
        return balanceOf(holder) - _locked[holder];
    }

    /// @inheritdoc IEDSD
    function getLock(bytes32 lockId) external view returns (Lock memory) {
        return _locks[lockId];
    }

    /// @inheritdoc IEDSD
    function getRedemption(uint256 redemptionId) external view returns (Redemption memory) {
        return _redemptions[redemptionId];
    }

    // ─── Transfer rule ──────────────────────────────────────────────────────────

    /// @dev The one function every transfer, `transferFrom`, mint and burn of ERC20 goes through:
    ///      nothing moves while the token is paused.
    function _update(address from, address to, uint256 value) internal override {
        _requireNotPaused();
        _move(from, to, value);
    }

    /// @dev `_update` without the pause check. Called directly only by `reclaim` and
    ///      `rejectRedemption`, the two movements that stay possible while paused.
    ///
    ///      Every debit (transfer, transferFrom, burn) must leave the sender's balance at or
    ///      above its locked amount. Mints (from == 0) are unaffected. With nothing locked the
    ///      token behaves exactly like OpenZeppelin's ERC20, including its error for an
    ///      insufficient balance.
    function _move(address from, address to, uint256 value) private {
        // EDSD sent to the token contract would be stuck; only a redemption escrow may land here.
        if (to == address(this) && !_escrowing) revert InvalidRecipient(to);
        if (from != address(0)) {
            uint256 locked = _locked[from];
            if (locked != 0) {
                uint256 free = balanceOf(from) - locked;
                if (value > free) revert InsufficientFreeBalance(from, free, value);
            }
        }
        super._update(from, to, value);
    }
}
