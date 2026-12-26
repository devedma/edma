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

/**
 * Thrown by `edsdBridgeAddressesFromDeployment` (and so `EdsdBridgeClient.fromDeployment`) when
 * the deployment has a bridge section but USDvf is not bridged: `bridge.L1EDSD` is null (or
 * missing along with `bridge.edsd`). That is the case while USDvf is in its closed loop
 * (decision D-30): L1EDSD is not deployed, and the L2StandardBridge (an OP Stack predeploy)
 * can never be a participant, so a bridge-out would revert `RecipientNotParticipant` anyway.
 * A `DeploymentKeyError` (key "bridge.L1EDSD"), so existing handlers keep working.
 */
export class EdsdNotBridgedError extends DeploymentKeyError {
  /** `closedLoop.transfersOpen` of the address file, when it has the section */
  readonly transfersOpen?: boolean;
  constructor(transfersOpen?: boolean) {
    super(
      transfersOpen === false
        ? "L1EDSD (USDvf on Ethereum) is not deployed: USDvf is in its closed loop (D-30, closedLoop.transfersOpen = false) and is not bridged while closed. Bridging USDvf needs openTransfers and an L1EDSD deployment"
        : "L1EDSD (USDvf on Ethereum) is not deployed: USDvf is not bridged in this deployment — the case while USDvf is in its closed loop (D-30)",
      ["bridge.L1EDSD", "bridge.edsd.l1Token"]
    );
    this.name = "EdsdNotBridgedError";
    this.transfersOpen = transfersOpen;
  }
}

/** The closed loop of USDvf as the address file recorded it at deployment (D-30). */
export interface ClosedLoopFromDeployment {
  /** false: deployed closed (only participants can receive USDvf) */
  transfersOpen: boolean;
  /** the participants the deploy script admitted, checksummed */
  participants: Hex[];
}

/**
 * The `closedLoop` section of the address file, checked and checksummed; null when the file has
 * none (a deployment made before SDK 0.6.0 / decision D-30). A snapshot of deployment time: the
 * chain is the authority (`EdmaClient.transfersOpen`, `isParticipant`, `closedLoopState`).
 */
export function closedLoopFromDeployment(deployment: DeploymentFile): ClosedLoopFromDeployment | null {
  if (!deployment || typeof deployment !== "object") throw new Error("not a deployment file (expected the parsed addresses.json)");
  const section = (deployment as { closedLoop?: unknown }).closedLoop;
  if (section === undefined || section === null) return null;
  if (typeof section !== "object") throw new Error("deployment file: closedLoop must be an object");
  const { transfersOpen, participants } = section as { transfersOpen?: unknown; participants?: unknown };
  if (typeof transfersOpen !== "boolean") throw new Error("deployment file: closedLoop.transfersOpen must be true or false");
  const list = participants === undefined || participants === null ? [] : participants;
  if (!Array.isArray(list)) throw new Error("deployment file: closedLoop.participants must be a list of addresses");
  return {
    transfersOpen,
    participants: list.map((a, i) => {
      if (typeof a !== "string" || !ethers.isAddress(a)) throw new Error(`deployment file: closedLoop.participants[${i}] is not an address`);
      return ethers.getAddress(a);
    }),
  };
}

/**
 * True when the address file has a USDvf bridge pair (an L1EDSD address). False for a
 * deployment without a bridge section and for one where USDvf is not bridged (closed loop, D-30).
 */
export function isEdsdBridged(deployment: DeploymentFile): boolean {
  return optionalDeploymentAddress(deployment, ["bridge.L1EDSD", "bridge.edsd.l1Token"]) !== undefined;
}

/**
 * Addresses of the USDvf bridge pair, from the address file. Throws `EdsdNotBridgedError` when
 * the bridge section has no L1EDSD (null while USDvf is in its closed loop, D-30).
 */
export function edsdBridgeAddressesFromDeployment(deployment: DeploymentFile): {
  edsd: Hex;
  l1Edsd: Hex;
  l2Bridge: Hex;
  l1Bridge?: Hex;
} {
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
