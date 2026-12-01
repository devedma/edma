// Deterministic evidence hashing for scripts. A JavaScript mirror of packages/sdk/src/evidence.ts
// (same formulas; test/sdk/Parity.test.js pins them against the contracts). Not a runnable script.
const { ethers } = require("ethers");

const coder = ethers.AbiCoder.defaultAbiCoder();

/// Compare by UTF-16 code units: the same on every machine, unlike localeCompare.
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/// Canonical JSON: object keys sorted, no whitespace. Arrays keep their order — an array that
/// is really a set must be sorted by the caller (see sortedSet). Rejects values JSON cannot
/// represent exactly (undefined, functions, non-finite numbers); bigint becomes a decimal string.
function canonicalJson(value) {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "bigint":
      return JSON.stringify(value.toString());
    case "number":
      if (!Number.isFinite(value)) throw new Error("canonicalJson: non-finite number");
      return JSON.stringify(value);
    case "object":
      if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v === undefined ? null : v)).join(",") + "]";
      return (
        "{" +
        Object.keys(value)
          .filter((k) => value[k] !== undefined)
          .sort(byCodeUnit)
          .map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k]))
          .join(",") +
        "}"
      );
    default:
      throw new Error(`canonicalJson: unsupported value of type ${typeof value}`);
  }
}

/// A set of strings as a sorted array without duplicates.
function sortedSet(items) {
  return Array.from(new Set(items)).sort(byCodeUnit);
}

/// povHash = keccak256(utf8(canonicalJson(evidence))).
function povHashOf(evidence) {
  return ethers.keccak256(ethers.toUtf8Bytes(canonicalJson(evidence)));
}

/// factHash of a bill of lading: keccak256(abi.encode(string blId, string[] sortedContainers, string voyageId)).
function billOfLadingFactHash(blId, containerIds, voyageId) {
  return ethers.keccak256(
    coder.encode(["string", "string[]", "string"], [blId, sortedSet(containerIds), voyageId])
  );
}

/// keccak256(abi.encode(orderId, milestoneId)) — TradeSettlement.subjectOf.
function subjectOf(orderId, milestoneId) {
  return ethers.keccak256(coder.encode(["bytes32", "bytes32"], [orderId, milestoneId]));
}

/// keccak256(abi.encode(scope, factType, purpose, factHash)); scope is zero for a global fact.
function uniquenessKey(appId, schema, factHash) {
  const scope = schema.globalFact ? ethers.ZeroHash : appId;
  return ethers.keccak256(
    coder.encode(["bytes32", "bytes32", "bytes32", "bytes32"], [scope, schema.factType, schema.purpose, factHash])
  );
}

module.exports = { canonicalJson, sortedSet, povHashOf, billOfLadingFactHash, subjectOf, uniquenessKey };
