// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IEDSD, IHolderVerifier} from "../interfaces/IEDSD.sol";
import {PermanentAdmin} from "./PermanentAdmin.sol";
import {CentMath} from "../libraries/CentMath.sol";

/// @title EDSD — USDvf (USD Verified), the settlement stablecoin of EDMA L2
/// @notice The token's public name is USD Verified (USDvf); "EDSD" remains the internal contract name.
///         ERC-20 with 6 decimals implementing spec §7.2 (E-1 … E-7, D-21).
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
///           - totalRedeemed + totalRedemptionFees == sum of `amount` of SETTLED redemptions
///           - every redemption's fee is fixed at request, whole cents, <= amount, and at most
///             amount × MAX_REDEMPTION_FEE_BPS / 10000 rounded half up to the cent
///
///         Redemption fee (decision D-37). The default admin sets a rate of at most
///         `MAX_REDEMPTION_FEE_BPS` (1%) and a recipient with `setRedemptionFee`; both are zero at
///         deployment, and with a zero rate redemption behaves exactly as without a fee.
///         `requestRedemption` fixes the fee, `CentMath.fee(amount, rate)` (half up to the cent),
///         in the redemption (zero when the holder is the recipient) and escrows the whole amount;
///         `settleRedemption` burns `amount − fee` and transfers `fee` from the escrow to the
///         recipient through `_update` (pause and participant rules apply); `rejectRedemption`
///         returns the whole amount and charges nothing.
///
///         The contract makes no external calls except an optional `view` (STATICCALL) to the
///         holder verifier, so there is no reentrancy surface.
///
///         Closed-loop invariants (D-30), while `transfersOpen` is false:
///           - an address that never was a participant holds no EDSD (it can receive nothing)
///           - no OP Stack predeploy (the L2StandardBridge among them) ever holds EDSD
///
///         Administration (decision D-17: multisig + pause, no upgradeability). There is exactly
///         one default admin; it changes hands in two steps with a delay (OpenZeppelin
///         AccessControlDefaultAdminRules: `beginDefaultAdminTransfer`, wait `defaultAdminDelay`,
///         `acceptDefaultAdminTransfer`), and DEFAULT_ADMIN_ROLE cannot be granted with `grantRole`.
///         It cannot be renounced or handed to the zero address either (PermanentAdmin): the
///         token always has an admin who can unpause and revoke roles.
///
///         Trust in the admin (read this before deploying). The default admin grants and revokes
///         CONTROLLER_ROLE, REDEEMER_ROLE and PAUSER_ROLE with `grantRole` / `revokeRole`, and a
///         grant takes effect in the same transaction: the delay protects only the hand-over of
///         the admin role itself. A controller mints EDSD (`mintLocked`) and frees it (`release`)
///         with no further check in this contract, so whoever holds the admin key can create
///         free EDSD at will by making itself a controller. Nothing on-chain prevents that; the
///         deployment MUST hold the default admin in a multisig, grant CONTROLLER_ROLE only to
///         audited settlement contracts (never to an externally owned account), and monitor
///         `RoleGranted` events of this contract.
///
///         Locks belong to the controller that minted them. A lock is identified by the pair
///         (controller, lockId): `mintLocked` files it under the caller, and `release` and
///         `reclaim` look only among the caller's own locks. A second controller therefore can
///         neither release nor reclaim another controller's lock (for it, that id is simply not
///         LOCKED), and it cannot take an id first to block the other one: the same `lockId`
///         under two controllers names two unrelated locks. Each controller keeps choosing its
///         own ids freely (TradeSettlement uses `subjectOf(orderId, milestoneId)` unchanged).
///
///         Emergency pause. PAUSER_ROLE pauses; only the default admin unpauses. While paused every
///         token movement reverts — transfers, `mintLocked`, `release`, `requestRedemption`,
///         `settleRedemption` — with two exceptions that must stay possible during an incident and
///         cannot benefit an attacker: `reclaim` / `reclaimFor` (burn a locked balance) and
///         `rejectRedemption` (returns escrowed tokens to the holder who sent them). The pause
///         is enforced in `_update`; the exceptions call `_move`, the unpaused core of
///         `_update`, directly, and nothing else does.
///
///         Retiring a controller (MIGRATION RULE). Locks are bound to the controller address
///         and no other controller can reach them, so revoking CONTROLLER_ROLE from a
///         settlement contract freezes its open locks: it can neither release nor reclaim
///         them any more. A settlement contract therefore KEEPS the role until
///         `lockedByController(contract)` is zero, i.e. until every one of its locks was
///         released or reclaimed through it (stop new orders on it by pausing it or by
///         revoking its operators, not by revoking its controller role). If the role was
///         revoked with locks still open, there are two ways out and no third: grant the
///         role back to the SAME contract, or unwind lock by lock with `reclaimFor`
///         (default admin only, possible only while the contract does not hold the role; it
///         burns the locked EDSD exactly like `reclaim`, and the refund happens off-chain).
///         The two ways exclude each other: the first `reclaimFor` on a controller retires it
///         for good (`isRetiredController`), and CONTROLLER_ROLE can never be granted to it
///         again (`ControllerRetired`). The settlement contract was not told that its lock was
///         burned; giving it the role back would let it act on locks it no longer owns.
///         There is no admin release: free EDSD comes only from a controller's `release`.
///
///         Closed loop (decision D-30; see IEDSD). Deployed closed: until the default admin calls
///         the one-way `openTransfers`, `_update` refuses any movement whose RECIPIENT is not a
///         participant (`RecipientNotParticipant`). The check sits in `_update`, so it covers
///         `transfer`, `transferFrom`, the fees of `release`, the mint of `mintLocked` and every
///         pull by another contract. It skips burns (to == 0) and the redemption escrow
///         (to == this contract, allowed by `_move` only while `requestRedemption` runs). The
///         return of `rejectRedemption` calls `_move` directly and is not checked either: escrowed
///         EDSD always goes back to the holder who sent it, admitted or not. The redemption fee
///         that `settleRedemption` transfers goes through `_update` and is checked. The sender is never
///         checked, so removing a participant only stops it receiving: it can still release,
///         redeem and pay participants. The OP Stack predeploys can never be admitted, so while
///         closed nothing reaches the L2StandardBridge.
contract EDSD is ERC20, PermanentAdmin, Pausable, IEDSD {
    // ─── Roles ──────────────────────────────────────────────────────────────────
    /// @notice May call `mintLocked`, and `release` and `reclaim` on the locks it minted itself
    ///         (the settlement contract). Granted and revoked by the default admin, at once.
    bytes32 public constant CONTROLLER_ROLE = keccak256("CONTROLLER_ROLE");
    /// @notice May call `settleRedemption` and `rejectRedemption`.
    bytes32 public constant REDEEMER_ROLE = keccak256("REDEEMER_ROLE");
    /// @notice May call `pause` (a fast "guardian" key). Cannot unpause. Granted and revoked by
    ///         the default admin.
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    /// @inheritdoc IEDSD
    uint16 public constant MAX_REDEMPTION_FEE_BPS = 100;

    // ─── State ──────────────────────────────────────────────────────────────────
    mapping(address => uint256) private _locked;
    /// @dev A lock as stored. Its controller is the first key of `_locks`, so binding a lock to
    ///      its controller costs no storage.
    struct LockData {
        address holder;
        LockState state;
        uint256 amount;
    }

    mapping(address controller => mapping(bytes32 lockId => LockData)) private _locks;
    /// @dev Sum of the amounts of the LOCKED locks of each controller.
    mapping(address controller => uint256) private _lockedByController;
    /// @dev Controllers on which `reclaimFor` was used: CONTROLLER_ROLE can never return to them.
    mapping(address controller => bool) private _retiredController;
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
    /// @inheritdoc IEDSD
    /// @dev Packed with `_escrowing`. False at deployment; set once by `openTransfers`, never cleared.
    bool public transfersOpen;
    /// @inheritdoc IEDSD
    /// @dev Packed with `holderVerifier`, which `requestRedemption` reads as well.
    uint16 public redemptionFeeBps;
    /// @inheritdoc IEDSD
    uint256 public redemptionCount;
    /// @inheritdoc IEDSD
    address public redemptionFeeRecipient;
    /// @inheritdoc IEDSD
    uint256 public totalRedemptionFees;
    /// @dev Accounts that may receive EDSD while `transfersOpen` is false (D-30).
    mapping(address account => bool) private _participant;

    /// @dev The OP Stack predeploy range on L2 (L2StandardBridge, L2CrossDomainMessenger,
    ///      L2ToL1MessagePasser, fee vaults, …): 0x4200…0000 to 0x4200…07ff. Never a participant.
    uint160 private constant PREDEPLOY_FIRST = uint160(0x4200000000000000000000000000000000000000);
    uint160 private constant PREDEPLOY_LAST = PREDEPLOY_FIRST + 0x7ff;

    /// @param admin      The default admin (grants the other roles, sets the verifier, unpauses).
    ///                   Must be non-zero (reverts AccessControlInvalidDefaultAdmin).
    /// @param adminDelay Seconds between starting and being able to accept a transfer of the
    ///                   default admin. Zero is allowed (devnets).
    constructor(address admin, uint48 adminDelay)
        ERC20("USD Verified", "USDvf")
        AccessControlDefaultAdminRules(adminDelay, admin)
    {}

    /// @notice USDvf uses 6 decimals.
    function decimals() public pure override(ERC20, IEDSD) returns (uint8) {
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

        // The caller's own namespace: an id used by another controller is not "used" here.
        LockData storage l = _locks[msg.sender][lockId];
        if (l.state != LockState.NONE) revert LockIdAlreadyUsed(lockId);

        l.holder = holder;
        l.amount = amount;
        l.state = LockState.LOCKED;

        // Mint first, then lock: a mint is never restricted, and the invariant
        // balanceOf >= lockedOf holds at every point.
        _mint(holder, amount);
        _locked[holder] += amount;
        _lockedByController[msg.sender] += amount;
        totalLocked += amount;

        emit LockedMint(lockId, holder, amount, paymentRef, msg.sender);
    }

    /// @inheritdoc IEDSD
    /// @dev Only the controller that minted the lock: the lock is looked up among the caller's
    ///      own. Fees move with the internal `_transfer`, so the holder needs no allowance. A zero
    ///      fee amount is skipped (its recipient is still checked). A recipient equal to the
    ///      holder reverts with FeeRecipientIsHolder, whatever the amount.
    function release(bytes32 lockId, address[] calldata feeRecipients, uint256[] calldata feeAmounts)
        external
        onlyRole(CONTROLLER_ROLE)
        whenNotPaused
        returns (uint256 net)
    {
        if (feeRecipients.length != feeAmounts.length) {
            revert LengthMismatch(feeRecipients.length, feeAmounts.length);
        }

        LockData storage l = _locks[msg.sender][lockId];
        if (l.state != LockState.LOCKED) revert LockNotLocked(lockId, l.state);

        address holder = l.holder;
        uint256 amount = l.amount;

        // Unlock BEFORE moving fees, otherwise the transfer rule would block them.
        l.state = LockState.RELEASED;
        _locked[holder] -= amount;
        _lockedByController[msg.sender] -= amount;
        totalLocked -= amount;

        uint256 feeTotal;
        for (uint256 i = 0; i < feeAmounts.length; ++i) {
            address recipient = feeRecipients[i];
            if (recipient == address(0)) revert ZeroAddress();
            if (recipient == address(this)) revert InvalidRecipient(recipient);
            if (recipient == holder) revert FeeRecipientIsHolder(holder);
            uint256 fee = feeAmounts[i];
            if (fee == 0) continue;
            feeTotal += fee;
            if (feeTotal > amount) revert FeesExceedAmount(feeTotal, amount);
            _transfer(holder, recipient, fee);
        }

        net = amount - feeTotal;
        emit Released(lockId, holder, amount, feeTotal, net, msg.sender);
    }

    /// @inheritdoc IEDSD
    /// @dev Only the controller that minted the lock. Works while paused: the burn goes through
    ///      `_move`, not `_update`.
    /// @param refundRef Reference of the off-chain refund; must be non-zero.
    function reclaim(bytes32 lockId, bytes32 refundRef) external onlyRole(CONTROLLER_ROLE) {
        _reclaim(msg.sender, lockId, refundRef);
    }

    /// @inheritdoc IEDSD
    /// @dev The way out for locks whose controller was retired: a controller that no longer
    ///      holds CONTROLLER_ROLE can neither release nor reclaim, and no other controller can
    ///      reach its locks. Deliberately impossible while the controller holds the role: as
    ///      long as a settlement contract is in service, its locks follow its rules only, and
    ///      the admin cannot burn a supplier's locked balance behind its back. Works while
    ///      paused, like `reclaim`.
    function reclaimFor(address controller, bytes32 lockId, bytes32 refundRef)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        if (hasRole(CONTROLLER_ROLE, controller)) revert ControllerStillActive(controller);
        _reclaim(controller, lockId, refundRef);
        if (!_retiredController[controller]) {
            _retiredController[controller] = true;
            emit ControllerRetiredForGood(controller);
        }
    }

    /// @dev Burn the LOCKED lock (`controller`, `lockId`). Skips the pause, not the lock rule.
    function _reclaim(address controller, bytes32 lockId, bytes32 refundRef) private {
        if (refundRef == bytes32(0)) revert ZeroReference();

        LockData storage l = _locks[controller][lockId];
        if (l.state != LockState.LOCKED) revert LockNotLocked(lockId, l.state);

        address holder = l.holder;
        uint256 amount = l.amount;

        // Unlock BEFORE burning, otherwise the transfer rule would block the burn.
        l.state = LockState.RECLAIMED;
        _locked[holder] -= amount;
        _lockedByController[controller] -= amount;
        totalLocked -= amount;
        totalReclaimed += amount;

        // The lock rule still applies (and holds: the amount was unlocked just above); only the
        // pause is skipped. `holder` is never zero (mintLocked refuses it).
        _move(holder, address(0), amount);

        emit Reclaimed(lockId, holder, amount, refundRef, controller);
    }

    // ─── Redemption ─────────────────────────────────────────────────────────────

    /// @inheritdoc IEDSD
    /// @dev Only free balance can be escrowed: the move goes through `_update`. The fee is fixed
    ///      here; with `MAX_REDEMPTION_FEE_BPS` = 100 it never exceeds the amount (CentMath bounds),
    ///      which is checked all the same.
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

        uint256 bps = redemptionFeeBps;
        uint256 fee = (bps == 0 || msg.sender == redemptionFeeRecipient) ? 0 : CentMath.fee(amount, bps);
        if (fee > amount) revert FeesExceedAmount(fee, amount);

        redemptionId = ++redemptionCount;
        _redemptions[redemptionId] = Redemption({
            holder: msg.sender,
            amount: amount,
            payoutRef: payoutRef,
            state: RedemptionState.PENDING,
            fee: fee
        });
        pendingRedemptions += amount;

        _escrowing = true;
        _transfer(msg.sender, address(this), amount);
        _escrowing = false;

        emit RedemptionRequested(redemptionId, msg.sender, amount, fee, payoutRef);
    }

    /// @inheritdoc IEDSD
    /// @dev The fee goes to the recipient set at the time of settlement, through `_update`.
    function settleRedemption(uint256 redemptionId) external onlyRole(REDEEMER_ROLE) whenNotPaused {
        Redemption storage r = _redemptions[redemptionId];
        if (r.state != RedemptionState.PENDING) revert RedemptionNotPending(redemptionId, r.state);

        uint256 amount = r.amount;
        uint256 fee = r.fee;
        uint256 burned = amount - fee;
        r.state = RedemptionState.SETTLED;
        pendingRedemptions -= amount;
        totalRedeemed += burned;

        _burn(address(this), burned);
        if (fee != 0) {
            totalRedemptionFees += fee;
            _transfer(address(this), redemptionFeeRecipient, fee);
        }

        emit RedemptionSettled(redemptionId, r.holder, burned, fee);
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
        // Zero clears the check. Any other address must be a contract: a call to an address
        // without code returns no data, so every `requestRedemption` would revert.
        if (verifier != address(0) && verifier.code.length == 0) revert VerifierNotContract(verifier);
        holderVerifier = verifier;
        emit HolderVerifierSet(verifier);
    }

    /// @inheritdoc IEDSD
    function setRedemptionFee(uint16 bps, address recipient) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (bps > MAX_REDEMPTION_FEE_BPS) revert RedemptionFeeTooHigh(bps, MAX_REDEMPTION_FEE_BPS);
        if (recipient == address(0)) {
            if (bps != 0) revert ZeroAddress();
        } else {
            if (recipient == address(this) || _isPredeploy(recipient)) revert InvalidRecipient(recipient);
            if (!transfersOpen && !_participant[recipient]) revert RecipientNotParticipant(recipient);
        }
        redemptionFeeBps = bps;
        redemptionFeeRecipient = recipient;
        emit RedemptionFeeSet(bps, recipient);
    }

    // ─── Closed loop (D-30) ─────────────────────────────────────────────────────

    /// @inheritdoc IEDSD
    function admitParticipant(address account) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _admit(account);
    }

    /// @inheritdoc IEDSD
    function admitParticipants(address[] calldata accounts) external onlyRole(DEFAULT_ADMIN_ROLE) {
        for (uint256 i = 0; i < accounts.length; ++i) {
            _admit(accounts[i]);
        }
    }

    /// @inheritdoc IEDSD
    function removeParticipant(address account) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _remove(account);
    }

    /// @inheritdoc IEDSD
    function removeParticipants(address[] calldata accounts) external onlyRole(DEFAULT_ADMIN_ROLE) {
        for (uint256 i = 0; i < accounts.length; ++i) {
            _remove(accounts[i]);
        }
    }

    /// @inheritdoc IEDSD
    /// @dev Works while paused (it moves nothing). There is deliberately no way to close again.
    function openTransfers() external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (transfersOpen) revert TransfersAlreadyOpen();
        transfersOpen = true;
        emit TransfersOpened(msg.sender);
    }

    /// @inheritdoc IEDSD
    function isParticipant(address account) external view returns (bool) {
        return _participant[account];
    }

    function _admit(address account) private {
        if (account == address(0) || account == address(this) || _isPredeploy(account)) {
            revert ParticipantNotAllowed(account);
        }
        if (_participant[account]) return;
        _participant[account] = true;
        emit ParticipantSet(account, true);
    }

    function _isPredeploy(address account) private pure returns (bool) {
        uint160 a = uint160(account);
        return a >= PREDEPLOY_FIRST && a <= PREDEPLOY_LAST;
    }

    function _remove(address account) private {
        if (!_participant[account]) return;
        _participant[account] = false;
        emit ParticipantSet(account, false);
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
    function lockedByController(address controller) external view returns (uint256) {
        return _lockedByController[controller];
    }

    /// @inheritdoc IEDSD
    function isRetiredController(address controller) external view returns (bool) {
        return _retiredController[controller];
    }

    /// @inheritdoc IEDSD
    function freeBalanceOf(address holder) external view returns (uint256) {
        return balanceOf(holder) - _locked[holder];
    }

    /// @inheritdoc IEDSD
    function getLock(address controller, bytes32 lockId) external view returns (Lock memory) {
        LockData storage l = _locks[controller][lockId];
        // The controller is reported only for a lock that exists, so an unknown pair is all zero.
        return Lock({
            controller: l.state == LockState.NONE ? address(0) : controller,
            holder: l.holder,
            amount: l.amount,
            state: l.state
        });
    }

    /// @inheritdoc IEDSD
    function getRedemption(uint256 redemptionId) external view returns (Redemption memory) {
        return _redemptions[redemptionId];
    }

    // ─── Roles ──────────────────────────────────────────────────────────────────

    /// @dev Every grant goes through here (`grantRole` and the constructor): CONTROLLER_ROLE is
    ///      refused for a controller retired by `reclaimFor`. Other roles are unaffected.
    function _grantRole(bytes32 role, address account) internal override returns (bool) {
        if (role == CONTROLLER_ROLE && _retiredController[account]) revert ControllerRetired(account);
        return super._grantRole(role, account);
    }

    // ─── Transfer rule ──────────────────────────────────────────────────────────

    /// @dev The one function every transfer, `transferFrom`, mint and burn of ERC20 goes through:
    ///      nothing moves while the token is paused, and while the token is closed (D-30) nothing
    ///      reaches an address that is not a participant. Burns (to == 0) and the redemption
    ///      escrow (to == this contract; `_move` admits it only during `requestRedemption`) are
    ///      not subject to the participant rule. The sender is never checked.
    function _update(address from, address to, uint256 value) internal override {
        _requireNotPaused();
        if (!transfersOpen && to != address(0) && to != address(this) && !_participant[to]) {
            revert RecipientNotParticipant(to);
        }
        _move(from, to, value);
    }

    /// @dev `_update` without the pause check and without the participant rule. Called directly
    ///      only by `_reclaim` (`reclaim`, `reclaimFor`: a burn) and `rejectRedemption` (back to the
    ///      holder who sent it), the movements that stay possible while paused.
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
