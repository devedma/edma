"use strict";
// ── Reading the address file ───────────────────────────────────────────────────
// deployments/<network>/addresses.json, written by packages/contracts/script/Deploy.s.js
// (script/lib/deploy.js; the `bridge` section by script/lib/bridge.js `bridgeSection`). Every
// client's `fromDeployment` goes through `deploymentAddress`, so a missing key is reported by
// its path ("deployment file has no bridge.L1EDSD"), never as an `undefined` address further on.
Object.defineProperty(exports, "__esModule", { value: true });
exports.EdsdNotBridgedError = exports.DeploymentKeyError = void 0;
exports.deploymentAddress = deploymentAddress;
exports.optionalDeploymentAddress = optionalDeploymentAddress;
exports.closedLoopFromDeployment = closedLoopFromDeployment;
exports.isEdsdBridged = isEdsdBridged;
exports.edsdBridgeAddressesFromDeployment = edsdBridgeAddressesFromDeployment;
exports.edmAddressesFromDeployment = edmAddressesFromDeployment;
const ethers_1 = require("ethers");
/** Thrown when the address file lacks a key a client needs. `key` is the first path tried. */
class DeploymentKeyError extends Error {
    constructor(what, tried) {
        super(`deployment file has no ${tried[0]}${tried.length > 1 ? ` (also tried: ${tried.slice(1).join(", ")})` : ""}: ${what}`);
        this.name = "DeploymentKeyError";
        this.key = tried[0];
        this.tried = tried;
    }
}
exports.DeploymentKeyError = DeploymentKeyError;
function at(object, path) {
    let cur = object;
    for (const part of path.split(".")) {
        if (cur === null || typeof cur !== "object")
            return undefined;
        cur = cur[part];
    }
    return cur;
}
/**
 * The first non-zero address found under `paths` (dotted, e.g. "bridge.edsd.l1Token"), checksummed.
 * Throws a `DeploymentKeyError` naming the first path when none holds an address.
 */
function deploymentAddress(deployment, paths, what) {
    if (!deployment || typeof deployment !== "object")
        throw new Error("not a deployment file (expected the parsed addresses.json)");
    for (const p of paths) {
        const v = at(deployment, p);
        if (typeof v === "string" && ethers_1.ethers.isAddress(v) && v !== ethers_1.ethers.ZeroAddress)
            return ethers_1.ethers.getAddress(v);
    }
    throw new DeploymentKeyError(what, paths);
}
/** Like `deploymentAddress`, but undefined instead of an error. */
function optionalDeploymentAddress(deployment, paths) {
    try {
        return deploymentAddress(deployment, paths, "");
    }
    catch (e) {
        if (e instanceof DeploymentKeyError)
            return undefined;
        throw e;
    }
}
/** The `bridge` section; a clear error when the deployment has none. */
function bridgeSection(deployment) {
    const b = deployment.bridge;
    if (b === undefined || b === null) {
        throw new DeploymentKeyError("this deployment has no bridge tokens (deployed with L1_STANDARD_BRIDGE, or added by script/bridge/deploy-*.js)", ["bridge"]);
    }
}
/**
 * Thrown by `edsdBridgeAddressesFromDeployment` (and so `EdsdBridgeClient.fromDeployment`) when
 * the deployment has a bridge section but USDvf is not bridged: `bridge.L1EDSD` is null (or
 * missing along with `bridge.edsd`). That is the case while USDvf is in its closed loop
 * (decision D-30): L1EDSD is not deployed, and the L2StandardBridge (an OP Stack predeploy)
 * can never be a participant, so a bridge-out would revert `RecipientNotParticipant` anyway.
 * A `DeploymentKeyError` (key "bridge.L1EDSD"), so existing handlers keep working.
 */
class EdsdNotBridgedError extends DeploymentKeyError {
    constructor(transfersOpen) {
        super(transfersOpen === false
            ? "L1EDSD (USDvf on Ethereum) is not deployed: USDvf is in its closed loop (D-30, closedLoop.transfersOpen = false) and is not bridged while closed. Bridging USDvf needs openTransfers and an L1EDSD deployment"
            : "L1EDSD (USDvf on Ethereum) is not deployed: USDvf is not bridged in this deployment — the case while USDvf is in its closed loop (D-30)", ["bridge.L1EDSD", "bridge.edsd.l1Token"]);
        this.name = "EdsdNotBridgedError";
        this.transfersOpen = transfersOpen;
    }
}
exports.EdsdNotBridgedError = EdsdNotBridgedError;
/**
 * The `closedLoop` section of the address file, checked and checksummed; null when the file has
 * none (a deployment made before SDK 0.6.0 / decision D-30). A snapshot of deployment time: the
 * chain is the authority (`EdmaClient.transfersOpen`, `isParticipant`, `closedLoopState`).
 */
function closedLoopFromDeployment(deployment) {
    if (!deployment || typeof deployment !== "object")
        throw new Error("not a deployment file (expected the parsed addresses.json)");
    const section = deployment.closedLoop;
    if (section === undefined || section === null)
        return null;
    if (typeof section !== "object")
        throw new Error("deployment file: closedLoop must be an object");
    const { transfersOpen, participants } = section;
    if (typeof transfersOpen !== "boolean")
        throw new Error("deployment file: closedLoop.transfersOpen must be true or false");
    const list = participants === undefined || participants === null ? [] : participants;
    if (!Array.isArray(list))
        throw new Error("deployment file: closedLoop.participants must be a list of addresses");
    return {
        transfersOpen,
        participants: list.map((a, i) => {
            if (typeof a !== "string" || !ethers_1.ethers.isAddress(a))
                throw new Error(`deployment file: closedLoop.participants[${i}] is not an address`);
            return ethers_1.ethers.getAddress(a);
        }),
    };
}
/**
 * True when the address file has a USDvf bridge pair (an L1EDSD address). False for a
 * deployment without a bridge section and for one where USDvf is not bridged (closed loop, D-30).
 */
function isEdsdBridged(deployment) {
    return optionalDeploymentAddress(deployment, ["bridge.L1EDSD", "bridge.edsd.l1Token"]) !== undefined;
}
/**
 * Addresses of the USDvf bridge pair, from the address file. Throws `EdsdNotBridgedError` when
 * the bridge section has no L1EDSD (null while USDvf is in its closed loop, D-30).
 */
function edsdBridgeAddressesFromDeployment(deployment) {
    bridgeSection(deployment);
    if (!isEdsdBridged(deployment)) {
        const loop = closedLoopFromDeployment(deployment);
        throw new EdsdNotBridgedError(loop ? loop.transfersOpen : undefined);
    }
    return {
        edsd: deploymentAddress(deployment, ["bridge.edsd.l2Token", "contracts.EDSD"], "USDvf on L2"),
        l1Edsd: deploymentAddress(deployment, ["bridge.L1EDSD", "bridge.edsd.l1Token"], "L1EDSD (USDvf on Ethereum)"),
        l2Bridge: deploymentAddress(deployment, ["bridge.l2StandardBridge"], "the L2StandardBridge"),
        l1Bridge: optionalDeploymentAddress(deployment, ["bridge.l1StandardBridge"]),
    };
}
/** Addresses of the EDM pair (L2EDM, the L1 ledger), from the address file. */
function edmAddressesFromDeployment(deployment) {
    bridgeSection(deployment);
    return {
        l2Edm: deploymentAddress(deployment, ["bridge.L2EDM", "bridge.edm.l2Token"], "L2EDM (EDM on EDMA L2)"),
        ledger: optionalDeploymentAddress(deployment, ["bridge.L1EDMBurnLedger", "bridge.edm.ledger"]),
        l1Edm: optionalDeploymentAddress(deployment, ["bridge.L1EDM", "bridge.edm.l1Token"]),
        l2Bridge: optionalDeploymentAddress(deployment, ["bridge.l2StandardBridge"]),
        l1Bridge: optionalDeploymentAddress(deployment, ["bridge.l1StandardBridge"]),
    };
}
//# sourceMappingURL=deployment.js.map