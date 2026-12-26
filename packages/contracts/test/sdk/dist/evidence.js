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
exports.SerialNotCanonicalError = exports.MAX_SERIAL_LENGTH = exports.carbonFactOf = exports.bindFactOf = exports.RECORD_VERSION = exports.RECORD_TYPEHASH = exports.RECORD_TYPE = void 0;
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
exports.serialKeyHashOf = serialKeyHashOf;
exports.fitsSerialFormat = fitsSerialFormat;
exports.sameSerialKey = sameSerialKey;
exports.meterSubjectOf = meterSubjectOf;
exports.meterFactOf = meterFactOf;
exports.serialKeyOf = serialKeyOf;
exports.bindSubjectOf = bindSubjectOf;
exports.carbonSubjectOf = carbonSubjectOf;
exports.maxKWhOf = maxKWhOf;
exports.isCanonicalSerial = isCanonicalSerial;
exports.serialProblem = serialProblem;
exports.canonicalSerial = canonicalSerial;
exports.assertCanonicalSerial = assertCanonicalSerial;
exports.impliedPrice = impliedPrice;
exports.minEdmFor = minEdmFor;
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
/** PoV subject and USDvf lock id of a milestone: `keccak256(abi.encode(orderId, milestoneId))`. */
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
/**
 * `keccak256(bytes(serial))`: how a registry serial appears in SUBJECTS (`bindSubjectOf`,
 * `carbonSubjectOf`) and in the `serialHash` of the rejection events — the spelling as
 * submitted, hyphens included. Keys and facts use `serialKeyHashOf` instead.
 */
function serialHashOf(serial) {
    return ethers_1.ethers.keccak256(ethers_1.ethers.toUtf8Bytes(serial));
}
/**
 * What uniqueness keys and PoV fact hashes of a serial are built on (`EnergySerial.keyHashFor`
 * on-chain), for a registry of format `fieldCount` (`EnergyApplication.registryFormat`):
 *   - 0 (free, the default) and 1 (no hyphen allowed): keccak256 of the serial with every hyphen
 *     removed. The hyphen is a separator, not part of identity: `ABC-123`, `AB-C123` and
 *     `ABC123` give the same value;
 *   - n >= 2 (exactly n fields): keccak256 of the serial AS SPELLED, hyphens included:
 *     `AB-1-23` and `AB-12-3` are two units (a spelling with another number of hyphens is
 *     refused by the chain, `SerialFormatMismatch`; see `fitsSerialFormat`).
 */
function serialKeyHashOf(serial, fieldCount = 0) {
    if (fieldCount >= 2)
        return ethers_1.ethers.keccak256(ethers_1.ethers.toUtf8Bytes(serial));
    return ethers_1.ethers.keccak256(ethers_1.ethers.toUtf8Bytes(serial.split("-").join("")));
}
/**
 * Does a canonical serial fit a registry format (`EnergySerial.fitsFormat`)? 0: any; 1: no
 * hyphen; n >= 2: exactly n - 1 hyphens. Assumes the serial is canonical.
 */
function fitsSerialFormat(serial, fieldCount) {
    if (fieldCount === 0)
        return true;
    return serial.split("-").length === fieldCount;
}
/**
 * True when two serials name the same unit on chain in a registry of format `fieldCount`
 * (default 0, free): their keys are equal (`serialKeyHashOf(a, f) === serialKeyHashOf(b, f)`).
 * In the free format hyphens do not count; in a fixed format of n >= 2 fields they do. `"ABC-123"` and `"ABC123"` are the same serial;
 * `"ABC-123"` and `"abc-123"` are not (letters are compared as given: pass both through
 * `canonicalSerial` first to compare what a person typed).
 */
function sameSerialKey(a, b, fieldCount = 0) {
    return serialKeyHashOf(a, fieldCount) === serialKeyHashOf(b, fieldCount);
}
/**
 * PoV subject of a meter window: the device, the producer the device is registered to (who
 * receives the units), the window and the reading, so the attestors sign all of them:
 * `keccak256(abi.encode("METER_WINDOW", deviceId, producer, windowStart, windowEnd, kWh))`.
 * Equals `EnergyApplication.meterSubjectOf`.
 */
function meterSubjectOf(deviceId, producer, windowStart, windowEnd, kWh) {
    return ethers_1.ethers.keccak256(coder.encode(["string", "bytes32", "address", "uint64", "uint64", "uint256"], ["METER_WINDOW", deviceId, producer, windowStart, windowEnd, kWh]));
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
 * Key of a (registry, serial) pair: `keccak256(abi.encode(registryId, serialKeyHashOf(S, fieldCount)))`:
 * the serial with its hyphens removed in the free format (0, the default) and format 1, as spelled
 * for a fixed format of n >= 2 fields. Pass the registry's format (`EnergyClient.registryFormat`).
 * Equals `EnergyCertificate.serialKey`, `EnergyApplication.carbonFactOf` and `bindFactOf`.
 * Two spellings that differ only in hyphens are ONE key; the chain accepts only canonical
 * serials: pass the serial through `canonicalSerial` first. (This function hashes whatever it
 * is given.)
 */
function serialKeyOf(registryId, serial, fieldCount = 0) {
    return ethers_1.ethers.keccak256(coder.encode(["bytes32", "bytes32"], [registryId, serialKeyHashOf(serial, fieldCount)]));
}
/** PoV fact hash of a serial binding; equals `EnergyApplication.bindFactOf`. */
exports.bindFactOf = serialKeyOf;
/** PoV fact hash of a carbon claim; equals `EnergyApplication.carbonFactOf`. */
exports.carbonFactOf = serialKeyOf;
/**
 * PoV subject of a serial binding: the token, the serial and the programme type the token is
 * labelled with (so the registry attestor confirms the label):
 * `keccak256(abi.encode("CLE_BIND", tokenId, registryId, keccak256(bytes(serial)), programmeType))`.
 * Equals `EnergyApplication.bindSubjectOf`.
 */
function bindSubjectOf(tokenId, registryId, serial, programmeType) {
    return ethers_1.ethers.keccak256(coder.encode(["string", "uint256", "bytes32", "bytes32", "bytes32"], ["CLE_BIND", tokenId, registryId, serialHashOf(serial), programmeType]));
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
/**
 * Most kWh a device of `maxPowerWatts` can deliver in `windowSeconds`: the bound of
 * `ReadingAboveCapacity`, floor(watts × seconds / 3,600,000). Every registered device has a
 * non-zero maximum power.
 */
function maxKWhOf(maxPowerWatts, windowSeconds) {
    return (BigInt(maxPowerWatts) * BigInt(windowSeconds)) / 3600000n;
}
// ─── Registry serials ─────────────────────────────────────────────────────────
/** Longest serial the certificate contract stores, in bytes; equals `EnergyCertificate.MAX_SERIAL_LENGTH()`. */
exports.MAX_SERIAL_LENGTH = 128;
/**
 * True when `serial` is in the canonical form the chain accepts: at least one character, every
 * one of them ASCII `0-9`, `A-Z` or `-`, and a hyphen only between two alphanumeric characters
 * (none leading, none trailing, never two in a row). Mirrors `EnergyCertificate.isCanonicalSerial`
 * exactly (which, like this function, does not look at the length limit).
 */
function isCanonicalSerial(serial) {
    if (typeof serial !== "string" || serial.length === 0)
        return false;
    let previousHyphen = true; // as if a hyphen preceded the serial: a leading one is refused
    for (let i = 0; i < serial.length; i++) {
        const c = serial.charCodeAt(i);
        if (c === 0x2d) {
            if (previousHyphen)
                return false; // leading or doubled
            previousHyphen = true;
        }
        else {
            if (!isSerialAlphanumeric(c))
                return false;
            previousHyphen = false;
        }
    }
    return !previousHyphen; // trailing
}
/** ASCII `0-9` or `A-Z`. */
function isSerialAlphanumeric(charCode) {
    return (charCode >= 0x30 && charCode <= 0x39) || (charCode >= 0x41 && charCode <= 0x5a);
}
/**
 * The custom error `EnergyApplication` would revert with for this serial, checked in the
 * contract's order, or null when the serial is acceptable: "EmptySerial", "SerialTooLong"
 * (more than `maxLength` bytes) or "SerialNotCanonical".
 */
function serialProblem(serial, maxLength = exports.MAX_SERIAL_LENGTH) {
    if (typeof serial !== "string")
        return "SerialNotCanonical";
    if (serial.length === 0)
        return "EmptySerial";
    let bytes;
    try {
        bytes = ethers_1.ethers.toUtf8Bytes(serial).length;
    }
    catch {
        return "SerialNotCanonical"; // not valid UTF-16 (a lone surrogate): it cannot be sent at all
    }
    if (bytes > maxLength)
        return "SerialTooLong";
    return isCanonicalSerial(serial) ? null : "SerialNotCanonical";
}
/** Thrown by `canonicalSerial` and by the energy client before a non-canonical serial is sent. */
class SerialNotCanonicalError extends Error {
    constructor(serial, errorName, detail) {
        super(`${errorName}: ${detail}`);
        this.name = "SerialNotCanonicalError";
        this.serial = serial;
        this.errorName = errorName;
    }
}
exports.SerialNotCanonicalError = SerialNotCanonicalError;
/**
 * A registry serial in the ONE spelling the chain accepts (ASCII `0-9`, `A-Z`, `-`), from the
 * way a registry or a person writes it:
 *   1. leading and trailing whitespace is dropped;
 *   2. ASCII letters are upper-cased;
 *   3. each separator inside the serial — `/`, `_`, `.` and each run of whitespace — becomes `-`;
 *   4. a run of hyphens becomes one hyphen, and hyphens at the two ends are dropped (the chain
 *      refuses a leading, trailing or doubled hyphen).
 * No alphanumeric character is ever dropped or changed, and nothing else is touched: if a
 * character outside the canonical alphabet remains (an accented letter, `#`, `:`, …), or the
 * result is empty or longer than `maxLength` bytes, this throws a `SerialNotCanonicalError`. A
 * canonical serial comes back unchanged. The conversion is an off-chain convention (the chain
 * only refuses what is not canonical): the attestors of a registry must apply the same one, or
 * they sign another spelling. Two converters that disagree only on separators still name the
 * same KEY (`serialKeyOf` ignores hyphens), so the same registry unit cannot be issued twice.
 *
 * Two spellings, one key. The chain identifies a serial by `serialKeyHashOf` — keccak256 of the
 * serial with every hyphen removed (`EnergySerial.keyHash`) — not by its spelling:
 * `canonicalSerial("IREC 2025/000123")` is `"IREC-2025-000123"`, and that, `"IREC2025000123"`
 * and `"IREC-2025000123"` are three canonical spellings of ONE key; whichever is bound first, the
 * others are refused as `SerialAlreadyUsed`. So never compare serials as strings: compare
 * `serialKeyHashOf(a) === serialKeyHashOf(b)` (or `sameSerialKey(a, b)`), or the keys
 * `serialKeyOf(registryId, s)` within a registry. Subjects (`bindSubjectOf`, `carbonSubjectOf`)
 * and the `serialHash` of the rejection events still hash the spelling as submitted. (This holds
 * for the free format, the default. A registry given a fixed format of n >= 2 fields
 * (`setRegistryFormat`) keys serials WITH their hyphens and accepts only n fields: pass its
 * format to `serialKeyHashOf` / `sameSerialKey` / `serialKeyOf`.)
 */
function canonicalSerial(raw, maxLength = exports.MAX_SERIAL_LENGTH) {
    if (typeof raw !== "string")
        throw new SerialNotCanonicalError(String(raw), "SerialNotCanonical", "not a string");
    const serial = raw
        .trim()
        .replace(/[a-z]/g, (c) => c.toUpperCase())
        .replace(/[/_.]/g, "-")
        .replace(/\s+/g, "-")
        .replace(/-{2,}/g, "-")
        .replace(/^-|-$/g, "");
    const problem = serialProblem(serial, maxLength);
    if (problem === "EmptySerial")
        throw new SerialNotCanonicalError(raw, problem, "the serial is empty");
    if (problem === "SerialTooLong") {
        throw new SerialNotCanonicalError(raw, problem, `the serial is longer than ${maxLength} bytes`);
    }
    if (problem !== null) {
        const bad = Array.from(serial).filter((ch) => ch !== "-" && !(ch.length === 1 && isSerialAlphanumeric(ch.charCodeAt(0))));
        throw new SerialNotCanonicalError(raw, problem, `"${raw}" cannot be written with 0-9, A-Z and "-" only (offending: ${Array.from(new Set(bad))
            .map((ch) => JSON.stringify(ch))
            .join(", ")})`);
    }
    return serial;
}
/**
 * Throws a `SerialNotCanonicalError` unless `serial` is already acceptable to the chain
 * (non-empty, at most `maxLength` bytes, canonical). Unlike `canonicalSerial` it converts nothing.
 */
function assertCanonicalSerial(serial, maxLength = exports.MAX_SERIAL_LENGTH) {
    const problem = serialProblem(serial, maxLength);
    if (problem === null)
        return;
    const detail = problem === "EmptySerial"
        ? "the serial is empty"
        : problem === "SerialTooLong"
            ? `the serial is longer than ${maxLength} bytes`
            : `"${serial}" is not in canonical form (0-9, A-Z and "-" only, no leading, trailing or doubled "-"); convert it with canonicalSerial() first`;
    throw new SerialNotCanonicalError(serial, problem, detail);
}
// ─── Burn reserve ─────────────────────────────────────────────────────────────
/**
 * Implied purchase price of a buyback: USDvf (6 decimals) per 1 EDM (18 decimals), scaled by
 * 1e18, i.e. `edsdAmount × 1e30 / edmAmount` rounded down. Equals `BurnReserve.impliedPrice`.
 */
function impliedPrice(edsdAmount, edmAmount) {
    if (edmAmount === 0n)
        throw new Error("impliedPrice: edmAmount is zero");
    return (edsdAmount * 10n ** 30n) / edmAmount;
}
/**
 * Least EDM (18 decimals) a close must declare for `edsdAmount` USDvf (6 decimals) under a price
 * bound of `minEdmPerEdsd` EDM base units per whole USDvf: `ceil(edsdAmount × minEdmPerEdsd / 1e6)`.
 * Equals `BurnReserve.minEdmFor` with that bound in force.
 */
function minEdmFor(edsdAmount, minEdmPerEdsd) {
    const product = edsdAmount * minEdmPerEdsd;
    return (product + 999999n) / 1000000n;
}
//# sourceMappingURL=evidence.js.map