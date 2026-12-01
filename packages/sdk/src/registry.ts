// ── RegistryClient ─────────────────────────────────────────────────────────────
// PoVRegistry: applications (two-step hand-over), their consumers, schemas and attestors, and
// the network administration (guardian, shared fact types and their allow-list).

import { ethers } from "ethers";
import { ContractClient, type Runner } from "./base";
import { toAttestorInfo, toSchema } from "./convert";
import type { AttestorInfo, AttestorStatus, Hex, Schema, TxResult } from "./types";

/** A schema as `setSchema` takes it; `active` is ignored by the contract (always stored active). */
export type SchemaInput = Omit<Schema, "active"> & { active?: boolean };

export class RegistryClient extends ContractClient {
  constructor(address: Hex, runner: Runner) {
    super("PoVRegistry", address, runner);
  }

  // ─── Reads ──────────────────────────────────────────────────────────────────

  async networkAdmin(): Promise<Hex> {
    return this.view("networkAdmin");
  }

  /** The address that may accept the network administration; zero when none is pending. */
  async pendingNetworkAdmin(): Promise<Hex> {
    return this.view("pendingNetworkAdmin");
  }

  async gateAddress(): Promise<Hex> {
    return this.view("gate");
  }

  /** The address that may pause the gate besides the network admin; zero if none. */
  async guardian(): Promise<Hex> {
    return this.view("guardian");
  }

  async openRegistration(): Promise<boolean> {
    return this.view("openRegistration");
  }

  /** Owner of an application; zero for an unknown one. */
  async applicationOwner(appId: Hex): Promise<Hex> {
    return this.view("applicationOwner", appId);
  }

  /** The address that may accept the application; zero when no hand-over is pending. */
  async pendingApplicationOwner(appId: Hex): Promise<Hex> {
    return this.view("pendingApplicationOwner", appId);
  }

  async isApplicationActive(appId: Hex): Promise<boolean> {
    return this.view("isApplicationActive", appId);
  }

  async isConsumer(appId: Hex, consumer: Hex): Promise<boolean> {
    return this.view("isConsumer", appId, consumer);
  }

  async isFactTypeRegistered(factType: Hex): Promise<boolean> {
    return this.view("isFactTypeRegistered", factType);
  }

  /** True when the application may, right now, use the shared fact type (the gate checks this at every verification). */
  async isFactTypeAllowed(factType: Hex, appId: Hex): Promise<boolean> {
    return this.view("isFactTypeAllowed", factType, appId);
  }

  /** The schema; empty (no required roles) when it does not exist. */
  async getSchema(appId: Hex, schemaId: Hex): Promise<Schema> {
    return toSchema(await this.view("getSchema", appId, schemaId));
  }

  async schemaExists(appId: Hex, schemaId: Hex): Promise<boolean> {
    return (await this.getSchema(appId, schemaId)).requiredRoles.length > 0;
  }

  async getAttestor(appId: Hex, attestor: Hex): Promise<AttestorInfo> {
    return toAttestorInfo(await this.view("getAttestor", appId, attestor));
  }

  async hasRole(appId: Hex, attestor: Hex, role: Hex): Promise<boolean> {
    return this.view("hasRole", appId, attestor, role);
  }

  /** True when the attestor is ACTIVE in the application and not suspended network-wide. */
  async isAttestorActive(appId: Hex, attestor: Hex): Promise<boolean> {
    return this.view("isAttestorActive", appId, attestor);
  }

  /** What the gate looks at before a claim's attestations. */
  async claimContext(
    appId: Hex,
    schemaId: Hex,
    consumer: Hex
  ): Promise<{ consumerOk: boolean; factTypeOk: boolean; schema: Schema }> {
    const r = await this.view("claimContext", appId, schemaId, consumer);
    return { consumerOk: r.consumerOk, factTypeOk: r.factTypeOk, schema: toSchema(r.schema) };
  }

  /** What the gate looks at for one attestation's signer. */
  async attestorContext(
    appId: Hex,
    attestor: Hex,
    role: Hex
  ): Promise<{ orgId: Hex; status: AttestorStatus; networkSuspended: boolean; holdsRole: boolean }> {
    const r = await this.view("attestorContext", appId, attestor, role);
    return { orgId: r.orgId, status: Number(r.status), networkSuspended: r.networkSuspended, holdsRole: r.holdsRole };
  }

  // ─── Network administration ─────────────────────────────────────────────────

  /** Network admin, once: name the gate allowed to write attestor figures. */
  async setGate(gate: Hex): Promise<TxResult> {
    return this.send("setGate", gate);
  }

  /** Network admin: set the guardian (can pause the gate, nothing else); zero removes it. */
  async setGuardian(guardian: Hex): Promise<TxResult> {
    return this.send("setGuardian", guardian);
  }

  /** Network admin: remove the guardian. */
  async removeGuardian(): Promise<TxResult> {
    return this.send("setGuardian", ethers.ZeroAddress);
  }

  /** Network admin: when open, anyone can register an application. */
  async setOpenRegistration(open: boolean): Promise<TxResult> {
    return this.send("setOpenRegistration", open);
  }

  /** Network admin: register (or unregister) a fact type whose uniqueness is shared by all applications. */
  async registerFactType(factType: Hex, registered = true): Promise<TxResult> {
    return this.send("registerFactType", factType, registered);
  }

  /** Network admin: allow (or disallow) an application to define and use schemas on a shared fact type. */
  async setFactTypeApplication(factType: Hex, appId: Hex, allowed: boolean): Promise<TxResult> {
    return this.send("setFactTypeApplication", factType, appId, allowed);
  }

  /** Network admin: emergency, network-wide suspension of an attestor key. */
  async setNetworkSuspended(attestor: Hex, suspended: boolean, reason: string): Promise<TxResult> {
    return this.send("setNetworkSuspended", attestor, suspended, reason);
  }

  /** Network admin: deactivate or reactivate an application. */
  async setApplicationActive(appId: Hex, active: boolean): Promise<TxResult> {
    return this.send("setApplicationActive", appId, active);
  }

  /** Network admin: start handing the network administration to `newAdmin` (two steps). */
  async transferNetworkAdmin(newAdmin: Hex): Promise<TxResult> {
    return this.send("transferNetworkAdmin", newAdmin);
  }

  /** Pending network admin: complete the hand-over. */
  async acceptNetworkAdmin(): Promise<TxResult> {
    return this.send("acceptNetworkAdmin");
  }

  // ─── Applications ───────────────────────────────────────────────────────────

  /** Network admin (or anyone when registration is open): create an application space. */
  async registerApplication(appId: Hex, owner: Hex, name: string): Promise<TxResult> {
    return this.send("registerApplication", appId, owner, name);
  }

  /**
   * Application owner: start handing the application to `newOwner`. Nothing changes until
   * `newOwner` calls `acceptApplication`.
   */
  async transferApplication(appId: Hex, newOwner: Hex): Promise<TxResult> {
    return this.send("transferApplication", appId, newOwner);
  }

  /** Application owner: cancel a pending hand-over. */
  async cancelApplicationTransfer(appId: Hex): Promise<TxResult> {
    return this.send("transferApplication", appId, ethers.ZeroAddress);
  }

  /** Pending owner: complete the hand-over. */
  async acceptApplication(appId: Hex): Promise<TxResult> {
    return this.send("acceptApplication", appId);
  }

  /** Application owner: allow or disallow an address to call `PoVGate.verify` for the application. */
  async setConsumer(appId: Hex, consumer: Hex, allowed: boolean): Promise<TxResult> {
    return this.send("setConsumer", appId, consumer, allowed);
  }

  /** Application owner: create a schema. A schema is immutable: it can only be deactivated. */
  async setSchema(appId: Hex, schemaId: Hex, schema: SchemaInput): Promise<TxResult> {
    return this.send("setSchema", appId, schemaId, { ...schema, active: true });
  }

  /** Application owner: deactivate a schema. Final. */
  async deactivateSchema(appId: Hex, schemaId: Hex): Promise<TxResult> {
    return this.send("deactivateSchema", appId, schemaId);
  }

  /** Application owner: admit an attestor key with an organisation and roles. */
  async admitAttestor(appId: Hex, attestor: Hex, orgId: Hex, roles: Hex[]): Promise<TxResult> {
    return this.send("admitAttestor", appId, attestor, orgId, roles);
  }

  /** Application owner: suspend, reinstate (ACTIVE) or revoke (final) an attestor. */
  async setAttestorStatus(appId: Hex, attestor: Hex, status: AttestorStatus, reason: string): Promise<TxResult> {
    return this.send("setAttestorStatus", appId, attestor, status, reason);
  }
}
