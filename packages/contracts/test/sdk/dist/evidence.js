"use strict";
// ── Evidence normalisation ─────────────────────────────────────────────────────
// Everything here is deterministic: the same evidence gives the same hash on every machine,
// in every locale, at any time. Nothing in this file reads the clock.
//
//   povHash  = keccak256(utf8(canonicalJson(evidence)))
//   factHash = keccak256(abi.encode(...identifying fields of the fact...))
//   subject  = keccak256(abi.encode(orderId, milestoneId))          (TradeSettlement.subjectOf)
//   key      = keccak256(abi.encode(scope, factType, purpose, factHash))  (PoVGate.uniquenessKeyFor)
//   attestorsHash = keccak256(abi.encode(address[] attestors, bytes32[] roles))  (PoVGate.attestorsHashOf)
//   recordHash    = keccak256(abi.encode(RECORD_TYPEHASH, version, chainId, gate, ...10 record fields))
//                                                                        (PoVGate.recordHash)
// and the subjects and fact hashes of the energy application (EnergyApplication.*Of).
Object.defineProperty(exports, "__esModule", { value: true });
exports.carbonFactOf = exports.bindFactOf = exports.RECORD_VERSION = exports.RECORD_TYPEHASH = exports.RECORD_TYPE = void 0;
exports.canonicalJson = canonicalJson;
exports.sortedSet = sortedSet;
exports.povHashOf = povHashOf;
exports.billOfLadingFactHash = billOfLadingFactHash;
exports.normalizeBillOfLading = normalizeBillOfLading;
exports.subjectOf = subjectOf;
exports.uniquenessKeyOf = uniquenessKeyOf;
exports.idOf = idOf;
exports.attestorsHashOf = attestorsHashOf;
exports.recordHashOf = recordHashOf;
exports.recordIdOf = recordIdOf;
exports.receiptIdOf = receiptIdOf;
exports.serialHashOf = serialHashOf;
exports.meterSubjectOf = meterSubjectOf;
exports.meterFactOf = meterFactOf;
exports.serialKeyOf = serialKeyOf;
exports.bindSubjectOf = bindSubjectOf;
exports.carbonSubjectOf = carbonSubjectOf;
exports.maxKWhOf = maxKWhOf;
exports.impliedPrice = impliedPrice;
const ethers_1 = require("ethers");
const coder = ethers_1.ethers.AbiCoder.defaultAbiCoder();
/** Compare by UTF-16 code units: identical everywhere, unlike `localeCompare`. */
function byCodeUnit(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}
/**
 * Canonical JSON: object keys sorted (by code unit), no whitespace, properties whose value is
 * `undefined` dropped, bigint written as a decimal string. Arrays keep their order: an array
 * that is really a set must be passed through `sortedSet` first. Throws on values JSON cannot
 * represent exactly (non-finite numbers, functions, symbols).
 */
function canonicalJson(value) {
    if (value === null)
        return "null";
    switch (typeof value) {
        case "string":
            return JSON.stringify(value);
        case "boolean":
            return value ? "true" : "false";
        case "bigint":
            return JSON.stringify(value.toString());
        case "number":
            if (!Number.isFinite(value))
                throw new Error("canonicalJson: non-finite number");
            return JSON.stringify(value);
        case "object": {
            if (Array.isArray(value)) {
                return "[" + value.map((v) => canonicalJson(v === undefined ? null : v)).join(",") + "]";
            }
            const obj = value;
            return ("{" +
                Object.keys(obj)
                    .filter((k) => obj[k] !== undefined)
                    .sort(byCodeUnit)
                    .map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k]))
                    .join(",") +
                "}");
        }
        default:
            throw new Error(`canonicalJson: unsupported value of type ${typeof value}`);
    }
}
/** A set of strings as a sorted array without duplicates. */
function sortedSet(items) {
    return Array.from(new Set(items)).sort(byCodeUnit);
}
/** `povHash = keccak256(utf8(canonicalJson(evidence)))`. */
function povHashOf(evidence) {
    return ethers_1.ethers.keccak256(ethers_1.ethers.toUtf8Bytes(canonicalJson(evidence)));
}
/**
 * Fact hash of a bill of lading:
 * `keccak256(abi.encode(string blId, string[] sortedContainerIds, string voyageId))`.
 * `abi.encode` (not `encodePacked`) so that adjacent strings cannot run into each other.
 */
function billOfLadingFactHash(bl) {
    return ethers_1.ethers.keccak256(coder.encode(["string", "string[]", "string"], [bl.blId, sortedSet(bl.containerIds), bl.voyageId]));
}
/**
 * The evidence document of a bill of lading in normal form (containers as a sorted set), ready
 * to embed in a larger evidence object before hashing.
 */
function normalizeBillOfLading(bl) {
    return { blId: bl.blId, containerIds: sortedSet(bl.containerIds), voyageId: bl.voyageId };
}
/** PoV subject and EDSD lock id of a milestone: `keccak256(abi.encode(orderId, milestoneId))`. */
function subjectOf(orderId, milestoneId) {
    return ethers_1.ethers.keccak256(coder.encode(["bytes32", "bytes32"], [orderId, milestoneId]));
}
/**
 * Uniqueness key of a fact under a schema, computed locally:
 * `keccak256(abi.encode(scope, factType, purpose, factHash))`, where `scope` is zero for a
 * global fact type and the application id otherwise. Equals `PoVGate.uniquenessKeyFor`.
 */
function uniquenessKeyOf(appId, schema, factHash) {
    const scope = schema.globalFact ? ethers_1.ethers.ZeroHash : appId;
    return ethers_1.ethers.keccak256(coder.encode(["bytes32", "bytes32", "bytes32", "bytes32"], [scope, schema.factType, schema.purpose, factHash]));
}
/** `keccak256(utf8(text))` — how role, purpose, schema and fact-type ids are derived from names. */
function idOf(text) {
    return ethers_1.ethers.id(text);
}
// ─── PoV records ──────────────────────────────────────────────────────────────
/** The type string behind `PoVGate.RECORD_TYPEHASH` (no spaces after commas). */
exports.RECORD_TYPE = "PoVRecord(uint8 version,uint256 chainId,address gate,bytes32 recordId,bytes32 appId,bytes32 subject," +
    "bytes32 schemaId,bytes32 povHash,bytes32 factHash,bytes32 uniquenessKey,bytes32 attestorsHash," +
    "address consumer,uint64 verifiedAt)";
/** Equals `PoVGate.RECORD_TYPEHASH()` and `PoVMirror.RECORD_TYPEHASH()`. */
exports.RECORD_TYPEHASH = ethers_1.ethers.id(exports.RECORD_TYPE);
/** The record format version the SDK computes hashes for; equals `PoVGate.RECORD_VERSION()`. */
exports.RECORD_VERSION = 1;
/**
 * A record's commitment to who attested and as what, in submission order:
 * `keccak256(abi.encode(address[] attestors, bytes32[] roles))`. Equals `PoVGate.attestorsHashOf`.
 */
function attestorsHashOf(attestors, roles) {
    if (attestors.length !== roles.length) {
        throw new Error(`attestorsHashOf: ${attestors.length} attestors but ${roles.length} roles`);
    }
    return ethers_1.ethers.keccak256(coder.encode(["address[]", "bytes32[]"], [attestors, roles]));
}
/**
 * The chain-independent commitment to a record, recomputed off-chain. Equals
 * `PoVGate.recordHash(recordId)` on the gate at `gateAddress` on chain `chainId`, and what
 * `PoVMirror` checks on L1 with its `L2_CHAIN_ID` and `L2_GATE`.
 */
function recordHashOf(chainId, gateAddress, record, version = exports.RECORD_VERSION) {
    return ethers_1.ethers.keccak256(coder.encode([
        "bytes32",
        "uint8",
        "uint256",
        "address",
        "bytes32",
        "bytes32",
        "bytes32",
        "bytes32",
        "bytes32",
        "bytes32",
        "bytes32",
        "bytes32",
        "address",
        "uint64",
    ], [
        exports.RECORD_TYPEHASH,
        version,
        chainId,
        gateAddress,
        record.recordId,
        record.appId,
        record.subject,
        record.schemaId,
        record.povHash,
        record.factHash,
        record.uniquenessKey,
        record.attestorsHash,
        record.consumer,
        record.verifiedAt,
    ]));
}
/**
 * Id of the `nonce`-th record of a gate (nonce = `recordCount()` after the PASS):
 * `keccak256(abi.encode(chainId, gate, appId, subject, nonce))`.
 */
function recordIdOf(chainId, gateAddress, appId, subject, nonce) {
    return ethers_1.ethers.keccak256(coder.encode(["uint256", "address", "bytes32", "bytes32", "uint256"], [chainId, gateAddress, appId, subject, nonce]));
}
/**
 * Id of the `count`-th receipt of a TradeSettlement (count = `receiptCount()` after the settle):
 * `keccak256(abi.encode(chainId, settlement, orderId, milestoneId, count))`.
 */
function receiptIdOf(chainId, settlementAddress, orderId, milestoneId, count) {
    return ethers_1.ethers.keccak256(coder.encode(["uint256", "address", "bytes32", "bytes32", "uint256"], [chainId, settlementAddress, orderId, milestoneId, count]));
}
// ─── Energy application ───────────────────────────────────────────────────────
/** `keccak256(bytes(serial))`: how a registry serial appears in subjects, facts and events. */
function serialHashOf(serial) {
    return ethers_1.ethers.keccak256(ethers_1.ethers.toUtf8Bytes(serial));
}
/**
 * PoV subject of a meter window (the reading is part of it, so the attestors sign it):
 * `keccak256(abi.encode("METER_WINDOW", deviceId, windowStart, windowEnd, kWh))`.
 * Equals `EnergyApplication.meterSubjectOf`.
 */
function meterSubjectOf(deviceId, windowStart, windowEnd, kWh) {
    return ethers_1.ethers.keccak256(coder.encode(["string", "bytes32", "uint64", "uint64", "uint256"], ["METER_WINDOW", deviceId, windowStart, windowEnd, kWh]));
}
/**
 * PoV fact hash of a meter window (device + window, without the reading):
 * `keccak256(abi.encode(deviceId, windowStart, windowEnd))`. Equals
 * `EnergyApplication.meterFactOf` and `EnergyLedger.windowKey`.
 */
function meterFactOf(deviceId, windowStart, windowEnd) {
    return ethers_1.ethers.keccak256(coder.encode(["bytes32", "uint64", "uint64"], [deviceId, windowStart, windowEnd]));
}
/**
 * Key of a (registry, serial) pair: `keccak256(abi.encode(registryId, keccak256(bytes(serial))))`.
 * Equals `EnergyCertificate.serialKey`, `EnergyApplication.carbonFactOf` and `bindFactOf`.
 * Serials are compared byte for byte: normalise case and whitespace first.
 */
function serialKeyOf(registryId, serial) {
    return ethers_1.ethers.keccak256(coder.encode(["bytes32", "bytes32"], [registryId, serialHashOf(serial)]));
}
/** PoV fact hash of a serial binding; equals `EnergyApplication.bindFactOf`. */
exports.bindFactOf = serialKeyOf;
/** PoV fact hash of a carbon claim; equals `EnergyApplication.carbonFactOf`. */
exports.carbonFactOf = serialKeyOf;
/**
 * PoV subject of a serial binding:
 * `keccak256(abi.encode("CLE_BIND", tokenId, registryId, keccak256(bytes(serial))))`.
 * Equals `EnergyApplication.bindSubjectOf`.
 */
function bindSubjectOf(tokenId, registryId, serial) {
    return ethers_1.ethers.keccak256(coder.encode(["string", "uint256", "bytes32", "bytes32"], ["CLE_BIND", tokenId, registryId, serialHashOf(serial)]));
}
/**
 * PoV subject of a carbon claim (the programme type is part of it):
 * `keccak256(abi.encode("CARBON", projectId, vintage, registryId, keccak256(bytes(serial)),
 * tCO2Amount, beneficiary, programmeType))`. Equals `EnergyApplication.carbonSubjectOf`.
 */
function carbonSubjectOf(claim) {
    return ethers_1.ethers.keccak256(coder.encode(["string", "bytes32", "uint32", "bytes32", "bytes32", "uint256", "address", "bytes32"], [
        "CARBON",
        claim.projectId,
        claim.vintage,
        claim.registryId,
        serialHashOf(claim.serial),
        claim.tCO2Amount,
        claim.beneficiary,
        claim.programmeType,
    ]));
}
/** Most kWh a device of `maxPowerWatts` can deliver in `windowSeconds` (0 watts = no bound: null). */
function maxKWhOf(maxPowerWatts, windowSeconds) {
    const watts = BigInt(maxPowerWatts);
    if (watts === 0n)
        return null;
    return (watts * BigInt(windowSeconds)) / 3600000n;
}
// ─── Burn reserve ─────────────────────────────────────────────────────────────
/**
 * Implied purchase price of a buyback: EDSD (6 decimals) per 1 EDM (18 decimals), scaled by
 * 1e18, i.e. `edsdAmount × 1e30 / edmAmount` rounded down. Equals `BurnReserve.impliedPrice`.
 */
function impliedPrice(edsdAmount, edmAmount) {
    if (edmAmount === 0n)
        throw new Error("impliedPrice: edmAmount is zero");
    return (edsdAmount * 10n ** 30n) / edmAmount;
}
//# sourceMappingURL=evidence.js.map