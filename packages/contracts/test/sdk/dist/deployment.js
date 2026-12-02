"use strict";
// ── Reading the address file ───────────────────────────────────────────────────
// deployments/<network>/addresses.json, written by packages/contracts/script/Deploy.s.js
// (script/lib/deploy.js; the `bridge` section by script/lib/bridge.js `bridgeSection`). Every
// client's `fromDeployment` goes through `deploymentAddress`, so a missing key is reported by
// its path ("deployment file has no bridge.L1EDSD"), never as an `undefined` address further on.
Object.defineProperty(exports, "__esModule", { value: true });
exports.DeploymentKeyError = void 0;
exports.deploymentAddress = deploymentAddress;
exports.optionalDeploymentAddress = optionalDeploymentAddress;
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
/** Addresses of the USDvf bridge pair, from the address file. */
function edsdBridgeAddressesFromDeployment(deployment) {
    bridgeSection(deployment);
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