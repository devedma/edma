// ── Role administration ────────────────────────────────────────────────────────
// EDSD, TradeSettlement, FeeRouter, BurnReserve and EnergyApplication use OpenZeppelin
// AccessControlDefaultAdminRules:
//   - DEFAULT_ADMIN_ROLE has exactly one holder (a multisig). It is handed over in two steps
//     with a delay (begin → wait `defaultAdminDelay` → accept) and can never be renounced or
//     handed to the zero address (`DefaultAdminRequired`).
//   - the default admin grants and revokes every other role, with immediate effect.
// `RoleAdmin` is the typed access to that, for one contract. Each client exposes one:
// `EdmaClient.settlementRoles`, `.edsdRoles`, `.feeRouterRoles()`, `BurnReserveClient.roles`,
// `EnergyClient.roles`.
//
// PoVRegistry is not an AccessControl contract: its network admin, guardian and application
// owners are handled by `RegistryClient`.

import { ethers } from "ethers";
import { ContractClient, type Runner } from "./base";
import { rangeOf, scanLogs, type LogRange } from "./events";
import type { Hex, PendingDefaultAdmin, PendingDefaultAdminDelay, RoleHolders, RoleInfo, TxResult } from "./types";

/** `DEFAULT_ADMIN_ROLE` of every AccessControl contract: the zero hash. */
export const DEFAULT_ADMIN_ROLE: Hex = ethers.ZeroHash;

/**
 * The named roles of each contract (besides them only DEFAULT_ADMIN_ROLE exists).
 *   `EDSD` (USDvf)     CONTROLLER_ROLE (mintLocked; release / reclaim of its own locks),
 *                      REDEEMER_ROLE (settleRedemption, rejectRedemption), PAUSER_ROLE (pause)
 *   TradeSettlement    OPERATOR_ROLE (createOrder, fundOrder, setFrozen, cancelMilestone,
 *                      cancelOrder), PAUSER_ROLE (pause)
 *   FeeRouter          none: only the default admin changes fees
 *   BurnReserve        OPERATOR_ROLE (openBuyback, closeBuyback, cancelBuyback), PAUSER_ROLE (pause)
 *   EnergyApplication  OPERATOR_ROLE (devices), PAUSER_ROLE (pause)
 */
export const CONTRACT_ROLES: { readonly [contract: string]: readonly string[] } = {
  EDSD: ["DEFAULT_ADMIN_ROLE", "CONTROLLER_ROLE", "REDEEMER_ROLE", "PAUSER_ROLE"],
  TradeSettlement: ["DEFAULT_ADMIN_ROLE", "OPERATOR_ROLE", "PAUSER_ROLE"],
  FeeRouter: ["DEFAULT_ADMIN_ROLE"],
  BurnReserve: ["DEFAULT_ADMIN_ROLE", "OPERATOR_ROLE", "PAUSER_ROLE"],
  EnergyApplication: ["DEFAULT_ADMIN_ROLE", "OPERATOR_ROLE", "PAUSER_ROLE"],
};

/**
 * The bytes32 id of a role name: the zero hash for "DEFAULT_ADMIN_ROLE", `keccak256(name)`
 * otherwise (how every EDMA contract derives its role constants). Equals the contract's
 * `OPERATOR_ROLE()`, `PAUSER_ROLE()`, `CONTROLLER_ROLE()`, `REDEEMER_ROLE()`.
 */
export function roleId(name: string): Hex {
  return name === "DEFAULT_ADMIN_ROLE" ? DEFAULT_ADMIN_ROLE : ethers.id(name);
}

/** Role administration of one AccessControlDefaultAdminRules contract. */
export class RoleAdmin extends ContractClient {
  /** the named roles of this contract, DEFAULT_ADMIN_ROLE first */
  readonly roles: readonly RoleInfo[];

  constructor(contractName: string, address: Hex, runner: Runner) {
    const names = CONTRACT_ROLES[contractName];
    if (!names) {
      throw new Error(
        `${contractName} has no AccessControl roles (contracts that have: ${Object.keys(CONTRACT_ROLES).join(", ")})`
      );
    }
    super(contractName, address, runner);
    this.roles = names.map((name) => ({ name, id: roleId(name) }));
  }

  // ─── Roles ──────────────────────────────────────────────────────────────────

  /**
   * The bytes32 id of one of this contract's roles. Accepts the name with or without the
   * `_ROLE` suffix ("OPERATOR", "OPERATOR_ROLE", "DEFAULT_ADMIN") or the id itself. A name this
   * contract does not have is an error (so a typo cannot grant a role nobody checks).
   */
  roleId(role: string): Hex {
    return this.resolve(role).id;
  }

  /** The name of a role id of this contract, or the id itself when it is not one of its named roles. */
  roleName(role: Hex): string {
    const found = this.roles.find((r) => r.id.toLowerCase() === role.toLowerCase());
    return found ? found.name : role;
  }

  async hasRole(role: string, account: Hex): Promise<boolean> {
    return this.view("hasRole", this.resolve(role).id, account);
  }

  /** The role that may grant and revoke `role` (the default admin role for every EDMA role). */
  async getRoleAdmin(role: string): Promise<Hex> {
    return this.view("getRoleAdmin", this.resolve(role).id);
  }

  /**
   * Default admin: give `role` to `account`, with immediate effect. DEFAULT_ADMIN_ROLE itself
   * cannot be granted (reverts `AccessControlEnforcedDefaultAdminRules`): hand it over with
   * `beginDefaultAdminTransfer`.
   */
  async grantRole(role: string, account: Hex): Promise<TxResult> {
    return this.send("grantRole", this.resolve(role).id, account);
  }

  /** Default admin: take `role` from `account`, with immediate effect. */
  async revokeRole(role: string, account: Hex): Promise<TxResult> {
    return this.send("revokeRole", this.resolve(role).id, account);
  }

  /**
   * The caller gives up its own `role`. The default admin role cannot be given up: the contract
   * reverts `DefaultAdminRequired`.
   */
  async renounceRole(role: string): Promise<TxResult> {
    const signer = this.runner as ethers.Signer;
    if (typeof signer.getAddress !== "function") {
      throw new Error(`${this.contractName}.renounceRole needs a signer: this client was built on a provider and is read-only`);
    }
    return this.send("renounceRole", this.resolve(role).id, await signer.getAddress());
  }

  // ─── Default admin (two steps, with a delay) ────────────────────────────────

  /** The one holder of DEFAULT_ADMIN_ROLE. */
  async defaultAdmin(): Promise<Hex> {
    return this.view("defaultAdmin");
  }

  /** Seconds between `beginDefaultAdminTransfer` and the moment the new admin may accept. */
  async defaultAdminDelay(): Promise<number> {
    return Number(await this.view("defaultAdminDelay"));
  }

  /** The pending hand-over, if any: who may accept, and from when. */
  async pendingDefaultAdmin(): Promise<PendingDefaultAdmin> {
    const r = await this.view("pendingDefaultAdmin");
    return { newAdmin: r.newAdmin, acceptSchedule: Number(r.schedule) };
  }

  /** The pending change of the delay, if any. */
  async pendingDefaultAdminDelay(): Promise<PendingDefaultAdminDelay> {
    const r = await this.view("pendingDefaultAdminDelay");
    return { newDelay: Number(r.newDelay), effectSchedule: Number(r.schedule) };
  }

  /**
   * Default admin: start handing the role to `newAdmin`. Nothing changes until `newAdmin` calls
   * `acceptDefaultAdminTransfer`, which it may do once `acceptSchedule` (now + the delay) has
   * passed. Starting again replaces a pending hand-over.
   */
  async beginDefaultAdminTransfer(newAdmin: Hex): Promise<TxResult & PendingDefaultAdmin> {
    const tx = await this.send("beginDefaultAdminTransfer", newAdmin);
    const e = tx.events.find((x) => x.name === "DefaultAdminTransferScheduled");
    if (!e) throw new Error(`beginDefaultAdminTransfer: transaction ${tx.txHash} has no DefaultAdminTransferScheduled event`);
    return { ...tx, newAdmin: e.args.newAdmin as Hex, acceptSchedule: Number(e.args.acceptSchedule) };
  }

  /**
   * Pending admin: complete the hand-over. Reverts `AccessControlEnforcedDefaultAdminDelay`
   * before `acceptSchedule`, `AccessControlInvalidDefaultAdmin` for anyone else.
   */
  async acceptDefaultAdminTransfer(): Promise<TxResult> {
    return this.send("acceptDefaultAdminTransfer");
  }

  /** Default admin: cancel a pending hand-over. */
  async cancelDefaultAdminTransfer(): Promise<TxResult> {
    return this.send("cancelDefaultAdminTransfer");
  }

  /** Default admin: schedule a new delay (it takes effect later, see `pendingDefaultAdminDelay`). */
  async changeDefaultAdminDelay(newDelaySeconds: number): Promise<TxResult> {
    return this.send("changeDefaultAdminDelay", newDelaySeconds);
  }

  /** Default admin: cancel a scheduled change of the delay. */
  async rollbackDefaultAdminDelay(): Promise<TxResult> {
    return this.send("rollbackDefaultAdminDelay");
  }

  // ─── Who holds what ─────────────────────────────────────────────────────────

  /**
   * The current holders of `role`. AccessControl keeps no list, so the candidates are read from
   * the contract's `RoleGranted` logs between `fromBlock` and `toBlock` (default "latest"), read
   * in chunks of `chunkSize` blocks (see `LogRange`), and each one is then confirmed with
   * `hasRole`. For DEFAULT_ADMIN_ROLE the answer is `defaultAdmin()`. `fromBlock` defaults to 0,
   * NOT to the address file's `blockNumber`: the roles are granted by the constructors and the
   * deploy script, before that block. Either `(role, fromBlock, toBlock)` or `(role, LogRange)`.
   */
  async holdersOf(role: string, fromBlock?: ethers.BlockTag | LogRange, toBlock?: ethers.BlockTag): Promise<Hex[]> {
    const info = this.resolve(role);
    if (info.id === DEFAULT_ADMIN_ROLE) {
      const admin = (await this.defaultAdmin()) as Hex;
      return admin === ethers.ZeroAddress ? [] : [admin];
    }
    const provider = this.runner.provider;
    if (!provider) throw new Error("the runner has no provider");
    const topic = this.contract.interface.getEvent("RoleGranted")!.topicHash;
    const logs = await scanLogs(provider, { address: this.address, topics: [topic, info.id] }, rangeOf(fromBlock, toBlock, 0));
    const candidates: Hex[] = [];
    for (const log of logs) {
      const account = ethers.getAddress(ethers.dataSlice(log.topics[2], 12));
      if (!candidates.includes(account)) candidates.push(account);
    }
    const held = await Promise.all(candidates.map((account) => this.view("hasRole", info.id, account)));
    return candidates.filter((_, i) => held[i]);
  }

  /** Every named role of the contract with its current holders (see `holdersOf` for the block range). */
  async roleHolders(fromBlock?: ethers.BlockTag | LogRange, toBlock?: ethers.BlockTag): Promise<RoleHolders> {
    const lists = await Promise.all(this.roles.map((r) => this.holdersOf(r.id, fromBlock, toBlock)));
    const out: RoleHolders = {};
    this.roles.forEach((r, i) => (out[r.name] = lists[i]));
    return out;
  }

  /** The names of this contract's roles `account` holds right now. */
  async rolesOf(account: Hex): Promise<string[]> {
    const held = await Promise.all(this.roles.map((r) => this.view("hasRole", r.id, account)));
    return this.roles.filter((_, i) => held[i]).map((r) => r.name);
  }

  // ─── Internal ───────────────────────────────────────────────────────────────

  private resolve(role: string): RoleInfo {
    if (typeof role === "string" && /^0x[0-9a-fA-F]{64}$/.test(role)) {
      const found = this.roles.find((r) => r.id.toLowerCase() === role.toLowerCase());
      if (found) return found;
    } else if (typeof role === "string") {
      const name = role.endsWith("_ROLE") ? role : `${role}_ROLE`;
      const found = this.roles.find((r) => r.name === name);
      if (found) return found;
    }
    throw new Error(
      `${this.contractName} has no role "${role}" (its roles: ${this.roles.map((r) => r.name).join(", ")})`
    );
  }
}
