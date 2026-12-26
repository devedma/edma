"use strict";
// ── EDMA SDK types ─────────────────────────────────────────────────────────────
// Mirrors of the Solidity structs and enums (packages/contracts/src/libraries/PoVTypes.sol and
// the interfaces in src/interfaces/).
// bytes32 / address / bytes values are 0x-prefixed hex strings; uint256 values are bigint;
// uint64 timestamps and uint16/uint32 values are number.
Object.defineProperty(exports, "__esModule", { value: true });
exports.CertificateFamily = exports.BuybackState = exports.RedemptionState = exports.LockState = exports.RevokeReason = exports.AllocationStatus = exports.MilestoneStatus = exports.OrderStatus = exports.AttestorStatus = exports.RecordStatus = exports.Outcome = exports.BRIDGED_TOKEN_NAME = exports.TOKEN_SYMBOL = exports.TOKEN_NAME = void 0;
/**
 * Public name and symbol of the settlement token (the `EDSD` contract on EDMA L2), as its
 * `name()` / `symbol()` return them. Identifiers in this SDK (`EdsdBridgeClient`, `edsd` fields,
 * deployment keys) keep the internal name `EDSD`; only the displayed name changed (SDK 0.5.1).
 */
exports.TOKEN_NAME = "USD Verified";
exports.TOKEN_SYMBOL = "USDvf";
/** Name of the bridged token on Ethereum (`L1EDSD`); its symbol is `TOKEN_SYMBOL` as well. */
exports.BRIDGED_TOKEN_NAME = "USD Verified (bridged)";
/** PoVTypes.Outcome — the verdict of the gate (FAIL_PENDING_FUNDS is application-level). */
var Outcome;
(function (Outcome) {
    Outcome[Outcome["PASS"] = 0] = "PASS";
    Outcome[Outcome["FAIL_INCOMPLETE"] = 1] = "FAIL_INCOMPLETE";
    Outcome[Outcome["FAIL_SIG"] = 2] = "FAIL_SIG";
    Outcome[Outcome["FAIL_CONFLICT"] = 3] = "FAIL_CONFLICT";
    Outcome[Outcome["FAIL_DUPLICATE"] = 4] = "FAIL_DUPLICATE";
    Outcome[Outcome["FAIL_STALE"] = 5] = "FAIL_STALE";
    Outcome[Outcome["FAIL_PENDING_FUNDS"] = 6] = "FAIL_PENDING_FUNDS";
    Outcome[Outcome["FAIL_REVOKED"] = 7] = "FAIL_REVOKED";
})(Outcome || (exports.Outcome = Outcome = {}));
/** PoVTypes.RecordStatus */
var RecordStatus;
(function (RecordStatus) {
    RecordStatus[RecordStatus["NONE"] = 0] = "NONE";
    RecordStatus[RecordStatus["VALID"] = 1] = "VALID";
    RecordStatus[RecordStatus["REVOKED"] = 2] = "REVOKED";
})(RecordStatus || (exports.RecordStatus = RecordStatus = {}));
/** PoVTypes.AttestorStatus */
var AttestorStatus;
(function (AttestorStatus) {
    AttestorStatus[AttestorStatus["NONE"] = 0] = "NONE";
    AttestorStatus[AttestorStatus["ACTIVE"] = 1] = "ACTIVE";
    AttestorStatus[AttestorStatus["SUSPENDED"] = 2] = "SUSPENDED";
    AttestorStatus[AttestorStatus["REVOKED"] = 3] = "REVOKED";
})(AttestorStatus || (exports.AttestorStatus = AttestorStatus = {}));
/** ITradeSettlement.OrderStatus */
var OrderStatus;
(function (OrderStatus) {
    OrderStatus[OrderStatus["NONE"] = 0] = "NONE";
    OrderStatus[OrderStatus["CREATED"] = 1] = "CREATED";
    OrderStatus[OrderStatus["FUNDED"] = 2] = "FUNDED";
    OrderStatus[OrderStatus["COMPLETED"] = 3] = "COMPLETED";
    OrderStatus[OrderStatus["CANCELLED"] = 4] = "CANCELLED";
})(OrderStatus || (exports.OrderStatus = OrderStatus = {}));
/** ITradeSettlement.MilestoneStatus */
var MilestoneStatus;
(function (MilestoneStatus) {
    MilestoneStatus[MilestoneStatus["NONE"] = 0] = "NONE";
    MilestoneStatus[MilestoneStatus["PENDING"] = 1] = "PENDING";
    MilestoneStatus[MilestoneStatus["SETTLED"] = 2] = "SETTLED";
    MilestoneStatus[MilestoneStatus["CANCELLED"] = 3] = "CANCELLED";
    /** a milestone of a market order replaced by `amendMilestones` (final) */
    MilestoneStatus[MilestoneStatus["REPLACED"] = 4] = "REPLACED";
})(MilestoneStatus || (exports.MilestoneStatus = MilestoneStatus = {}));
/**
 * ITradeSettlement.AllocationStatus. Stored: OFFERED, ACCEPTED, REVOKED. Derived by
 * `getAllocations`, never stored: PAID (ACCEPTED on a SETTLED milestone), LAPSED (OFFERED on a
 * SETTLED milestone), VOID (OFFERED or ACCEPTED on a CANCELLED or REPLACED milestone).
 */
var AllocationStatus;
(function (AllocationStatus) {
    AllocationStatus[AllocationStatus["NONE"] = 0] = "NONE";
    AllocationStatus[AllocationStatus["OFFERED"] = 1] = "OFFERED";
    AllocationStatus[AllocationStatus["ACCEPTED"] = 2] = "ACCEPTED";
    AllocationStatus[AllocationStatus["REVOKED"] = 3] = "REVOKED";
    AllocationStatus[AllocationStatus["PAID"] = 4] = "PAID";
    AllocationStatus[AllocationStatus["LAPSED"] = 5] = "LAPSED";
    AllocationStatus[AllocationStatus["VOID"] = 6] = "VOID";
})(AllocationStatus || (exports.AllocationStatus = AllocationStatus = {}));
/** ITradeSettlement.RevokeReason. An ACCEPTED allocation needs SUB_SUPPLIER_CONSENT or DISPUTE_DECISION. */
var RevokeReason;
(function (RevokeReason) {
    RevokeReason[RevokeReason["OFFER_WITHDRAWN"] = 0] = "OFFER_WITHDRAWN";
    RevokeReason[RevokeReason["SUB_SUPPLIER_CONSENT"] = 1] = "SUB_SUPPLIER_CONSENT";
    RevokeReason[RevokeReason["DISPUTE_DECISION"] = 2] = "DISPUTE_DECISION";
})(RevokeReason || (exports.RevokeReason = RevokeReason = {}));
/** IEDSD.LockState */
var LockState;
(function (LockState) {
    LockState[LockState["NONE"] = 0] = "NONE";
    LockState[LockState["LOCKED"] = 1] = "LOCKED";
    LockState[LockState["RELEASED"] = 2] = "RELEASED";
    LockState[LockState["RECLAIMED"] = 3] = "RECLAIMED";
})(LockState || (exports.LockState = LockState = {}));
/** IEDSD.RedemptionState */
var RedemptionState;
(function (RedemptionState) {
    RedemptionState[RedemptionState["NONE"] = 0] = "NONE";
    RedemptionState[RedemptionState["PENDING"] = 1] = "PENDING";
    RedemptionState[RedemptionState["SETTLED"] = 2] = "SETTLED";
    RedemptionState[RedemptionState["REJECTED"] = 3] = "REJECTED";
})(RedemptionState || (exports.RedemptionState = RedemptionState = {}));
// ─── BurnReserve ───────────────────────────────────────────────────────────────
/** IBurnReserve.BuybackState */
var BuybackState;
(function (BuybackState) {
    BuybackState[BuybackState["NONE"] = 0] = "NONE";
    BuybackState[BuybackState["OPEN"] = 1] = "OPEN";
    BuybackState[BuybackState["CLOSED"] = 2] = "CLOSED";
    BuybackState[BuybackState["CANCELLED"] = 3] = "CANCELLED";
})(BuybackState || (exports.BuybackState = BuybackState = {}));
// ─── Energy ────────────────────────────────────────────────────────────────────
/** IEnergyCertificate.Family */
var CertificateFamily;
(function (CertificateFamily) {
    CertificateFamily[CertificateFamily["NONE"] = 0] = "NONE";
    CertificateFamily[CertificateFamily["CLE"] = 1] = "CLE";
    CertificateFamily[CertificateFamily["GRO"] = 2] = "GRO";
})(CertificateFamily || (exports.CertificateFamily = CertificateFamily = {}));
//# sourceMappingURL=types.js.map