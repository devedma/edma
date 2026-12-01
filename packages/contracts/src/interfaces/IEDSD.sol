// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title IEDSD — EDMA Settlement Dollar
/// @notice Spec §7.2 (decided 30 Nov 2026):
///   E-1 minted only by an authorised controller, against received funds, with a payment reference
///   E-2 minted straight into the supplier's wallet as a LOCKED balance, one lock per milestone
///   E-3 a locked balance cannot be transferred, bridged or redeemed
///   E-4 on release the lock's amount becomes free in the holder's wallet, minus fees
///   E-5 fees are taken in EDSD at release and sent to the given recipients
///   E-6 free EDSD is an ordinary ERC-20: transferable to any address
///   E-7 a holder can redeem free EDSD; redeemed EDSD is burned once the payout is settled
///   (assumed, D-21) a lock that has not been released can be reclaimed: its EDSD is burned
///   and the refund happens off-chain
/// Invariant: for every holder, balanceOf(holder) >= lockedOf(holder), always.
/// Invariant: totalLocked() == sum of amounts of all LOCKED locks <= totalSupply().
///
/// Administration and emergency pause (decision D-17). The default admin is a single account
/// (a multisig) that changes hands in two steps with a delay (OpenZeppelin
/// AccessControlDefaultAdminRules). PAUSER_ROLE can `pause`; only the default admin can `unpause`.
/// While paused, transfers (`transfer`, `transferFrom`), `mintLocked`, `release`,
/// `requestRedemption` and `settleRedemption` revert with `EnforcedPause`. `reclaim` and
/// `rejectRedemption` keep working, so an order can be unwound and escrowed tokens returned
/// during an incident. Approvals and all views are unaffected.
interface IEDSD is IERC20 {
    enum LockState { NONE, LOCKED, RELEASED, RECLAIMED }
    enum RedemptionState { NONE, PENDING, SETTLED, REJECTED }

    struct Lock {
        address holder;
        uint256 amount;
        LockState state;
    }

    struct Redemption {
        address holder;
        uint256 amount;
        bytes32 payoutRef;
        RedemptionState state;
    }

    event LockedMint(bytes32 indexed lockId, address indexed holder, uint256 amount, bytes32 paymentRef);
    event Released(bytes32 indexed lockId, address indexed holder, uint256 gross, uint256 feeTotal, uint256 net);
    event Reclaimed(bytes32 indexed lockId, address indexed holder, uint256 amount, bytes32 refundRef);
    event RedemptionRequested(uint256 indexed redemptionId, address indexed holder, uint256 amount, bytes32 payoutRef);
    event RedemptionSettled(uint256 indexed redemptionId, address indexed holder, uint256 amount);
    event RedemptionRejected(uint256 indexed redemptionId, address indexed holder, uint256 amount, string reason);
    event HolderVerifierSet(address indexed verifier);

    // ─── Controller (the settlement application) ────────────────────────────────
    /// @notice Mint `amount` to `holder` as a locked balance under `lockId`.
    ///         Reverts on zero holder/amount/lockId/paymentRef, or if `lockId` was ever used.
    function mintLocked(address holder, bytes32 lockId, uint256 amount, bytes32 paymentRef) external;

    /// @notice Release a LOCKED lock: the whole amount becomes free, then each fee is transferred
    ///         from the holder to its recipient. Reverts if the lock is not LOCKED, arrays differ
    ///         in length, a recipient is zero, or fees exceed the lock amount.
    /// @return net amount left free with the holder (gross - sum of fees)
    function release(
        bytes32 lockId,
        address[] calldata feeRecipients,
        uint256[] calldata feeAmounts
    ) external returns (uint256 net);

    /// @notice Burn the EDSD of a LOCKED lock (order cancelled, milestone abandoned).
    ///         Available while the token is paused.
    function reclaim(bytes32 lockId, bytes32 refundRef) external;

    // ─── Redemption ─────────────────────────────────────────────────────────────
    /// @notice Holder asks to redeem free EDSD. The amount moves into this contract until the
    ///         redemption is settled (burned) or rejected (returned). If a holder verifier is set,
    ///         the caller must pass it.
    function requestRedemption(uint256 amount, bytes32 payoutRef) external returns (uint256 redemptionId);

    /// @notice Redeemer role: the payout was made; burn the escrowed EDSD.
    function settleRedemption(uint256 redemptionId) external;

    /// @notice Redeemer role: the payout cannot be made; return the escrowed EDSD to the holder.
    ///         Available while the token is paused.
    function rejectRedemption(uint256 redemptionId, string calldata reason) external;

    /// @notice Admin: set (or clear with address(0)) the contract that says who is a verified holder.
    function setHolderVerifier(address verifier) external;

    // ─── Emergency pause ────────────────────────────────────────────────────────
    /// @notice Stop every token movement except `reclaim` and `rejectRedemption`. PAUSER_ROLE only.
    function pause() external;

    /// @notice Resume. Default admin only (the pauser cannot unpause).
    function unpause() external;

    // ─── Views ──────────────────────────────────────────────────────────────────
    function lockedOf(address holder) external view returns (uint256);
    function freeBalanceOf(address holder) external view returns (uint256);
    function getLock(bytes32 lockId) external view returns (Lock memory);
    function getRedemption(uint256 redemptionId) external view returns (Redemption memory);
    function totalLocked() external view returns (uint256);
    function totalRedeemed() external view returns (uint256);
    function totalReclaimed() external view returns (uint256);
    function pendingRedemptions() external view returns (uint256);
    function holderVerifier() external view returns (address);
}

/// @notice Optional on-chain check of who may redeem EDSD (decision D-22 is open; unset by default).
interface IHolderVerifier {
    function isVerified(address holder) external view returns (bool);
}
