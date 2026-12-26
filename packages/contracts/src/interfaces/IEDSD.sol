// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title IEDSD — USDvf (USD Verified), the settlement stablecoin of EDMA L2
/// @notice The token's public name is USD Verified (USDvf); "EDSD" remains the internal contract name.
///         Spec §7.2 (decided 30 Nov 2026):
///   E-1 minted only by an authorised controller, against received funds, with a payment reference
///   E-2 minted straight into the supplier's wallet as a LOCKED balance, one lock per milestone
///   E-3 a locked balance cannot be transferred, bridged or redeemed
///   E-4 on release the lock's amount becomes free in the holder's wallet, minus fees
///   E-5 fees are taken in EDSD at release and sent to the given recipients (never the holder itself)
///   E-6 free EDSD is an ordinary ERC-20: transferable to any address — once transfers are open.
///       D-30 (decided 2 Dec 2026: closed loop at launch) until the default admin calls the
///       one-way `openTransfers`, EDSD can be RECEIVED only by participants (an allow-list kept by
///       the default admin) — see "Closed loop" below
///   E-7 a holder can redeem free EDSD; redeemed EDSD is burned once the payout is settled
///   D-37 (withdrawal fee) a redemption fee of at most 1% (`MAX_REDEMPTION_FEE_BPS`), default 0,
///        is fixed at `requestRedemption`, taken at `settleRedemption` (the fee is transferred to
///        the fee recipient, the rest burned) and not charged at `rejectRedemption`
///   D-21 (decided: operator reclaim) a lock that has not been released can be reclaimed by the
///        controller that minted it: its EDSD is burned and the refund happens off-chain
///   D-22 (decided: KYC is done off-chain at redemption) the token does not check who holds or
///        redeems it; an on-chain holder verifier is an optional hook, unset by default
/// Invariant: for every holder, balanceOf(holder) >= lockedOf(holder), always.
/// Invariant: totalLocked() == sum of amounts of all LOCKED locks <= totalSupply().
/// Invariant: balanceOf(address(this)) >= pendingRedemptions().
/// Invariant: totalRedeemed() + totalRedemptionFees() == sum of `amount` of SETTLED redemptions,
///            and every redemption's fee is whole cents, <= amount, and at most
///            amount × MAX_REDEMPTION_FEE_BPS / 10000 rounded half up to the cent.
///
/// Locks and controllers. A lock is identified by (controller, lockId), where the controller is
/// the account that called `mintLocked`. `release` and `reclaim` act only on the caller's own
/// locks, so one controller can never release, reclaim or pre-empt (by using the id first) the
/// lock of another. The same `lockId` under two controllers names two unrelated locks.
///
/// Roles (OpenZeppelin AccessControl; all also expose `hasRole`, `grantRole`, `revokeRole`,
/// `renounceRole`, `getRoleAdmin`):
///   DEFAULT_ADMIN_ROLE  one account (a multisig). Grants and revokes the three roles below, with
///                       immediate effect; sets the holder verifier and the redemption fee;
///                       admits and removes participants
///                       and opens transfers (D-30); unpauses; reclaims the locks
///                       of a controller that lost its role (`reclaimFor`). Handed over in two
///                       steps with a delay (AccessControlDefaultAdminRules: `beginDefaultAdminTransfer`,
///                       `acceptDefaultAdminTransfer`, `cancelDefaultAdminTransfer`, `defaultAdmin`,
///                       `pendingDefaultAdmin`, `defaultAdminDelay`, `changeDefaultAdminDelay`,
///                       `rollbackDefaultAdminDelay`). It can NOT be renounced or handed to the
///                       zero address: both revert with `DefaultAdminRequired`.
///   CONTROLLER_ROLE     `mintLocked`, and `release` / `reclaim` of its own locks. A controller
///                       creates EDSD, so this role is the root of trust of the token: whoever can
///                       grant it (the default admin, at once, with no delay) can mint. The
///                       deployment must hold the admin in a multisig and give this role only to
///                       settlement contracts.
///   REDEEMER_ROLE       `settleRedemption`, `rejectRedemption`.
///   PAUSER_ROLE         `pause` (not `unpause`).
///
/// Closed loop (decision D-30). The token is deployed CLOSED (`transfersOpen() == false`). While
/// closed, every movement that goes through the token's transfer rule — `transfer`,
/// `transferFrom`, fees paid at `release`, `mintLocked`, a pull by any contract (a bridge, the
/// burn reserve) — reverts with `RecipientNotParticipant` unless the RECIPIENT is a participant.
/// Three movements are exempt: a burn (`reclaim`, `reclaimFor`, the burned part of
/// `settleRedemption`), the redemption escrow into this contract (`requestRedemption`), and the
/// return of escrowed EDSD to the holder who asked (`rejectRedemption`). The redemption fee that
/// `settleRedemption` transfers to its recipient is NOT exempt. The SENDER is never checked: a holder that was
/// removed from the list keeps its balance and its locks, its locks still release (the net stays
/// in its wallet, the fees go to their recipients), and it can always redeem or send to a
/// participant, so nobody is trapped. Who can HOLD: anyone who was a participant when it
/// received. Who can RECEIVE: participants. The way OUT: redemption (fiat paid off-chain).
/// The OP Stack predeploys (0x4200…0000 – 0x4200…07ff, the L2StandardBridge among them) can never
/// be admitted, so while closed nothing can be bridged to Ethereum. `openTransfers` (default
/// admin, one-way, `TransfersOpened`) ends the closed loop for good: from then on the list is not
/// read and the token behaves as before D-30. The pause remains the emergency tool.
///
/// Emergency pause (decision D-17). While paused, transfers (`transfer`, `transferFrom`),
/// `mintLocked`, `release`, `requestRedemption` and `settleRedemption` revert with `EnforcedPause`.
/// `reclaim`, `reclaimFor` and `rejectRedemption` keep working, so an order can be unwound and
/// escrowed tokens returned during an incident. Approvals and all views are unaffected. `paused()` says which.
interface IEDSD is IERC20 {
    enum LockState { NONE, LOCKED, RELEASED, RECLAIMED }
    enum RedemptionState { NONE, PENDING, SETTLED, REJECTED }

    /// @param controller the controller that minted the lock, the only one that can release or
    ///                   reclaim it (zero for a lock that does not exist)
    struct Lock {
        address controller;
        address holder;
        uint256 amount;
        LockState state;
    }

    /// @param amount the whole amount escrowed at request (what `rejectRedemption` returns)
    /// @param fee    the redemption fee, fixed at request: `CentMath.fee(amount, redemptionFeeBps)`
    ///               (zero when the holder is the fee recipient). `settleRedemption` burns
    ///               `amount - fee` and transfers `fee` to the fee recipient
    struct Redemption {
        address holder;
        uint256 amount;
        bytes32 payoutRef;
        RedemptionState state;
        uint256 fee;
    }

    /// @dev `lockId` is unique per `controller`, not globally: index locks by (controller, lockId).
    event LockedMint(
        bytes32 indexed lockId, address indexed holder, uint256 amount, bytes32 paymentRef, address indexed controller
    );
    event Released(
        bytes32 indexed lockId,
        address indexed holder,
        uint256 gross,
        uint256 feeTotal,
        uint256 net,
        address indexed controller
    );
    event Reclaimed(
        bytes32 indexed lockId, address indexed holder, uint256 amount, bytes32 refundRef, address indexed controller
    );
    /// @dev `amount` is escrowed whole; `fee` is the redemption fee fixed for this request.
    event RedemptionRequested(
        uint256 indexed redemptionId, address indexed holder, uint256 amount, uint256 fee, bytes32 payoutRef
    );
    /// @dev `burned` = amount − fee left the supply; `fee` went to the fee recipient.
    event RedemptionSettled(uint256 indexed redemptionId, address indexed holder, uint256 burned, uint256 fee);
    event RedemptionRejected(uint256 indexed redemptionId, address indexed holder, uint256 amount, string reason);
    event HolderVerifierSet(address indexed verifier);
    /// @dev The first `reclaimFor` on `controller` retired it for good (`isRetiredController`).
    event ControllerRetiredForGood(address indexed controller);
    /// @dev `account` was admitted to (`admitted` true) or removed from (false) the participants.
    ///      Emitted only when the status changes.
    event ParticipantSet(address indexed account, bool admitted);
    /// @dev The closed loop ended for good (D-30): any address can receive EDSD from now on.
    event TransfersOpened(address indexed by);
    /// @dev The redemption fee rate and recipient set by the default admin. Applies to requests
    ///      made from now on; pending requests keep the fee fixed when they were made.
    event RedemptionFeeSet(uint16 bps, address indexed recipient);

    error ZeroAddress();
    error ZeroAmount();
    error ZeroLockId();
    error ZeroReference();
    /// @dev The token contract itself cannot hold a lock, receive a fee or receive a transfer.
    error InvalidRecipient(address account);
    /// @dev The calling controller has already used this lock id.
    error LockIdAlreadyUsed(bytes32 lockId);
    /// @dev The calling controller has no LOCKED lock under this id (`state` is the state of ITS
    ///      lock with that id: NONE when the id belongs only to another controller).
    error LockNotLocked(bytes32 lockId, LockState state);
    error LengthMismatch(uint256 recipients, uint256 amounts);
    /// @dev A fee recipient is the holder of the lock: the "fee" would never leave the wallet
    ///      while every event and receipt reported it as paid.
    error FeeRecipientIsHolder(address holder);
    error FeesExceedAmount(uint256 feeTotal, uint256 amount);
    /// @dev A debit (transfer, transferFrom, redemption escrow, fee) from a holder that HAS a
    ///      locked balance asks for more than its free balance (`balanceOf − lockedOf`) —
    ///      including when it asks for more than the whole balance. A holder with nothing locked
    ///      gets OpenZeppelin's `ERC20InsufficientBalance(sender, balance, needed)` instead, as
    ///      from any ERC-20; a caller must expect either.
    error InsufficientFreeBalance(address holder, uint256 free, uint256 needed);
    /// @dev `reclaimFor` named a controller that still holds CONTROLLER_ROLE: its locks are its
    ///      own business (it can `reclaim` them itself).
    error ControllerStillActive(address controller);
    /// @dev `grantRole(CONTROLLER_ROLE, controller)` for a controller retired by `reclaimFor`.
    error ControllerRetired(address controller);
    error RedemptionNotPending(uint256 redemptionId, RedemptionState state);
    error HolderNotVerified(address holder);
    /// @dev `setHolderVerifier` with a non-zero address that has no code.
    error VerifierNotContract(address verifier);
    /// @dev Closed loop (D-30): `account` would receive EDSD but is not a participant.
    error RecipientNotParticipant(address account);
    /// @dev `account` cannot be a participant: zero, this contract or an OP Stack predeploy.
    error ParticipantNotAllowed(address account);
    /// @dev `openTransfers` after the closed loop already ended.
    error TransfersAlreadyOpen();
    /// @dev `setRedemptionFee` with a rate above `MAX_REDEMPTION_FEE_BPS`.
    error RedemptionFeeTooHigh(uint256 bps, uint256 maxBps);

    // ─── Controller (the settlement application) ────────────────────────────────
    /// @notice Mint `amount` to `holder` as a locked balance under (caller, `lockId`).
    ///         Reverts on zero holder/amount/lockId/paymentRef, a holder equal to this contract,
    ///         or if the CALLER has ever used `lockId` (ids used by other controllers do not count).
    function mintLocked(address holder, bytes32 lockId, uint256 amount, bytes32 paymentRef) external;

    /// @notice Release a LOCKED lock of the caller: the whole amount becomes free, then each fee
    ///         is transferred from the holder to its recipient. Reverts if the caller has no
    ///         LOCKED lock under `lockId` (in particular when the id is another controller's),
    ///         arrays differ in length, a recipient is zero, this contract or the lock's holder,
    ///         or fees exceed the lock amount.
    /// @return net amount left free with the holder (gross - sum of fees)
    function release(
        bytes32 lockId,
        address[] calldata feeRecipients,
        uint256[] calldata feeAmounts
    ) external returns (uint256 net);

    /// @notice Burn the EDSD of a LOCKED lock of the caller (order cancelled, milestone abandoned).
    ///         `refundRef` must be non-zero. Available while the token is paused.
    function reclaim(bytes32 lockId, bytes32 refundRef) external;

    /// @notice Default admin: burn the EDSD of the LOCKED lock (`controller`, `lockId`) of a
    ///         controller that NO LONGER holds CONTROLLER_ROLE — the way to unwind the locks a
    ///         retired settlement contract left behind. Same effect and same event as `reclaim`
    ///         (`Reclaimed`, with that `controller`); `refundRef` must be non-zero; available
    ///         while the token is paused. Reverts with `ControllerStillActive` while `controller`
    ///         holds the role, and with `LockNotLocked` if that controller has no LOCKED lock
    ///         under `lockId`.
    ///         The first call on a `controller` retires it for good: `isRetiredController`
    ///         becomes true, `ControllerRetiredForGood` is emitted once, and
    ///         `grantRole(CONTROLLER_ROLE, controller)` reverts `ControllerRetired` from then on
    ///         (the controller was not told its lock was burned; it must never act again).
    /// @dev Migration rule: a settlement contract keeps CONTROLLER_ROLE until
    ///      `lockedByController(contract)` is zero. This function is for the case where the
    ///      rule was not followed.
    function reclaimFor(address controller, bytes32 lockId, bytes32 refundRef) external;

    // ─── Redemption ─────────────────────────────────────────────────────────────
    /// @notice Holder asks to redeem free EDSD. The whole amount moves into this contract until the
    ///         redemption is settled or rejected. If a holder verifier is set, the caller must
    ///         pass it. The redemption fee is fixed here (decision D-37):
    ///         `fee = CentMath.fee(amount, redemptionFeeBps())` (half up to the cent), or zero when
    ///         the caller is `redemptionFeeRecipient()`; it is stored in the redemption and in
    ///         `RedemptionRequested`, and a later change of the rate does not alter it.
    function requestRedemption(uint256 amount, bytes32 payoutRef) external returns (uint256 redemptionId);

    /// @notice Redeemer role: the payout was made. Burns `amount − fee` of the escrow and
    ///         transfers `fee` to the CURRENT `redemptionFeeRecipient()` through the transfer rule
    ///         (pause; participant rule while closed). With a fee the call reverts if the recipient
    ///         is unset (`ERC20InvalidReceiver`) or, while closed, not a participant
    ///         (`RecipientNotParticipant`); the redemption then stays PENDING and can still be
    ///         rejected. Adds `amount − fee` to `totalRedeemed` and `fee` to `totalRedemptionFees`.
    function settleRedemption(uint256 redemptionId) external;

    /// @notice Redeemer role: the payout cannot be made; return the whole escrowed amount to the
    ///         holder. No fee is charged. Available while the token is paused.
    function rejectRedemption(uint256 redemptionId, string calldata reason) external;

    /// @notice Default admin: set the redemption fee rate (basis points, at most
    ///         `MAX_REDEMPTION_FEE_BPS`) and its recipient. Applies to requests made afterwards.
    ///         Reverts `RedemptionFeeTooHigh` above the maximum; `ZeroAddress` for a zero
    ///         recipient with a non-zero rate; `InvalidRecipient` for this contract or an OP Stack
    ///         predeploy; `RecipientNotParticipant` for a non-zero recipient that is not a
    ///         participant while transfers are closed. `(0, address(0))` switches the fee off.
    ///         Works while paused (it moves nothing). Emits `RedemptionFeeSet`.
    function setRedemptionFee(uint16 bps, address recipient) external;

    /// @notice Admin: set (or clear with address(0)) the contract that says who is a verified holder.
    /// @dev Reverts with VerifierNotContract for a non-zero address without code: every
    ///      `requestRedemption` would revert against it. That a contract with code answers
    ///      `isVerified` correctly is the admin's responsibility.
    function setHolderVerifier(address verifier) external;

    // ─── Closed loop (D-30) ─────────────────────────────────────────────────────
    /// @notice Default admin: admit `account` as a participant (may receive EDSD while closed).
    ///         Idempotent. Reverts `ParticipantNotAllowed` for zero, this contract or an OP Stack
    ///         predeploy.
    function admitParticipant(address account) external;

    /// @notice Default admin: `admitParticipant` for each account (all or nothing).
    function admitParticipants(address[] calldata accounts) external;

    /// @notice Default admin: remove `account` from the participants. Idempotent. Its balance and
    ///         locks stay; it can still release, redeem and send to participants, but no longer
    ///         receive while the token is closed.
    function removeParticipant(address account) external;

    /// @notice Default admin: `removeParticipant` for each account.
    function removeParticipants(address[] calldata accounts) external;

    /// @notice Default admin: end the closed loop for good. One-way: there is no way back.
    ///         Reverts `TransfersAlreadyOpen` the second time.
    function openTransfers() external;

    // ─── Emergency pause ────────────────────────────────────────────────────────
    /// @notice Stop every token movement except `reclaim`, `reclaimFor` and `rejectRedemption`.
    ///         PAUSER_ROLE only.
    function pause() external;

    /// @notice Resume. Default admin only (the pauser cannot unpause).
    function unpause() external;

    // ─── Views ──────────────────────────────────────────────────────────────────
    function CONTROLLER_ROLE() external view returns (bytes32);
    function REDEEMER_ROLE() external view returns (bytes32);
    function PAUSER_ROLE() external view returns (bytes32);
    /// @notice EDSD has 6 decimals.
    function decimals() external view returns (uint8);
    function lockedOf(address holder) external view returns (uint256);
    /// @notice Sum of the amounts of the LOCKED locks minted by `controller`. Summed over all
    ///         controllers it equals `totalLocked()`. Must be zero before CONTROLLER_ROLE is
    ///         revoked from a settlement contract (see `reclaimFor`).
    function lockedByController(address controller) external view returns (uint256);
    /// @notice True once `reclaimFor` was used on `controller`: CONTROLLER_ROLE can never be
    ///         granted to it again.
    function isRetiredController(address controller) external view returns (bool);
    function freeBalanceOf(address holder) external view returns (uint256);
    /// @notice The lock `lockId` of `controller`; all zero if that controller never minted it.
    function getLock(address controller, bytes32 lockId) external view returns (Lock memory);
    function getRedemption(uint256 redemptionId) external view returns (Redemption memory);
    function totalLocked() external view returns (uint256);
    /// @notice EDSD burned by settled redemptions: the sum of `amount − fee` over SETTLED ones.
    function totalRedeemed() external view returns (uint256);
    /// @notice Redemption fees transferred to the fee recipient: the sum of `fee` over SETTLED
    ///         redemptions. `totalRedeemed() + totalRedemptionFees()` = Σ amount of SETTLED ones.
    function totalRedemptionFees() external view returns (uint256);
    /// @notice Highest redemption fee rate `setRedemptionFee` accepts: 100 basis points (1%).
    function MAX_REDEMPTION_FEE_BPS() external view returns (uint16);
    /// @notice Current redemption fee rate in basis points (0 at deployment).
    function redemptionFeeBps() external view returns (uint16);
    /// @notice Current recipient of redemption fees (zero at deployment).
    function redemptionFeeRecipient() external view returns (address);
    function totalReclaimed() external view returns (uint256);
    /// @notice EDSD held in escrow for PENDING redemptions.
    function pendingRedemptions() external view returns (uint256);
    /// @notice Number of redemption requests ever made; also the id of the latest one (ids start at 1).
    function redemptionCount() external view returns (uint256);
    function holderVerifier() external view returns (address);
    /// @notice True once `openTransfers` was called (D-30). False at deployment.
    function transfersOpen() external view returns (bool);
    /// @notice True if `account` is on the participant list. The list matters only while
    ///         `transfersOpen()` is false.
    function isParticipant(address account) external view returns (bool);
}

/// @notice Optional on-chain check of who may redeem EDSD. Decision D-22: KYC is done off-chain
///         when a redemption is paid out, so no verifier is set by default; this hook exists for
///         a deployment that wants an additional on-chain allow-list. Called with STATICCALL.
interface IHolderVerifier {
    function isVerified(address holder) external view returns (bool);
}
