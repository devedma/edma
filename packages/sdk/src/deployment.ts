// ── Reading the address file ───────────────────────────────────────────────────
// deployments/<network>/addresses.json, written by packages/contracts/script/Deploy.s.js
// (script/lib/deploy.js; the `bridge` section by script/lib/bridge.js `bridgeSection`). Every
// client's `fromDeployment` goes through `deploymentAddress`, so a missing key is reported by
// its path ("deployment file has no bridge.L1EDSD"), never as an `undefined` address further on.

import { ethers } from "ethers";
import type { DeploymentFile, Hex } from "./types";

/** Thrown when the address file lacks a key a client needs. `key` is the first path tried. */
export class DeploymentKeyError extends Error {
  readonly key: string;
  readonly tried: readonly string[];
  constructor(what: string, tried: readonly string[]) {
    super(
      `deployment file has no ${tried[0]}${tried.length > 1 ? ` (also tried: ${tried.slice(1).join(", ")})` : ""}: ${what}`
    );
    this.name = "DeploymentKeyError";
    this.key = tried[0];
    this.tried = tried;
  }
}

function at(object: unknown, path: string): unknown {
  let cur: unknown = object;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as { [k: string]: unknown })[part];
  }
  return cur;
}

/**
 * The first non-zero address found under `paths` (dotted, e.g. "bridge.edsd.l1Token"), checksummed.
 * Throws a `DeploymentKeyError` naming the first path when none holds an address.
 */
export function deploymentAddress(deployment: DeploymentFile | unknown, paths: readonly string[], what: string): Hex {
  if (!deployment || typeof deployment !== "object") throw new Error("not a deployment file (expected the parsed addresses.json)");
  for (const p of paths) {
    const v = at(deployment, p);
    if (typeof v === "string" && ethers.isAddress(v) && v !== ethers.ZeroAddress) return ethers.getAddress(v);
  }
  throw new DeploymentKeyError(what, paths);
}

/** Like `deploymentAddress`, but undefined instead of an error. */
export function optionalDeploymentAddress(deployment: DeploymentFile | unknown, paths: readonly string[]): Hex | undefined {
  try {
    return deploymentAddress(deployment, paths, "");
  } catch (e) {
    if (e instanceof DeploymentKeyError) return undefined;
    throw e;
  }
}

/** The `bridge` section; a clear error when the deployment has none. */
function bridgeSection(deployment: DeploymentFile): void {
  const b = (deployment as { bridge?: unknown }).bridge;
  if (b === undefined || b === null) {
    throw new DeploymentKeyError(
      "this deployment has no bridge tokens (deployed with L1_STANDARD_BRIDGE, or added by script/bridge/deploy-*.js)",
      ["bridge"]
    );
  }
}

/** Addresses of the USDvf bridge pair, from the address file. */
export function edsdBridgeAddressesFromDeployment(deployment: DeploymentFile): {
  edsd: Hex;
  l1Edsd: Hex;
  l2Bridge: Hex;
  l1Bridge?: Hex;
} {
  bridgeSection(deployment);
  return {
    edsd: deploymentAddress(deployment, ["bridge.edsd.l2Token", "contracts.EDSD"], "USDvf on L2"),
    l1Edsd: deploymentAddress(deployment, ["bridge.L1EDSD", "bridge.edsd.l1Token"], "L1EDSD (USDvf on Ethereum)"),
    l2Bridge: deploymentAddress(deployment, ["bridge.l2StandardBridge"], "the L2StandardBridge"),
    l1Bridge: optionalDeploymentAddress(deployment, ["bridge.l1StandardBridge"]),
  };
}

/** Addresses of the EDM pair (L2EDM, the L1 ledger), from the address file. */
export function edmAddressesFromDeployment(deployment: DeploymentFile): {
  l2Edm: Hex;
  ledger?: Hex;
  l1Edm?: Hex;
  l2Bridge?: Hex;
  l1Bridge?: Hex;
} {
  bridgeSection(deployment);
  return {
    l2Edm: deploymentAddress(deployment, ["bridge.L2EDM", "bridge.edm.l2Token"], "L2EDM (EDM on EDMA L2)"),
    ledger: optionalDeploymentAddress(deployment, ["bridge.L1EDMBurnLedger", "bridge.edm.ledger"]),
    l1Edm: optionalDeploymentAddress(deployment, ["bridge.L1EDM", "bridge.edm.l1Token"]),
    l2Bridge: optionalDeploymentAddress(deployment, ["bridge.l2StandardBridge"]),
    l1Bridge: optionalDeploymentAddress(deployment, ["bridge.l1StandardBridge"]),
  };
}
