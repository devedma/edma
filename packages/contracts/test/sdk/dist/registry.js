"use strict";
// ── RegistryClient ─────────────────────────────────────────────────────────────
// PoVRegistry: applications (two-step hand-over), their consumers, schemas and attestors, and
// the network administration (guardian, shared fact types and their allow-list).
Object.defineProperty(exports, "__esModule", { value: true });
exports.RegistryClient = void 0;
const ethers_1 = require("ethers");
const base_1 = require("./base");
const convert_1 = require("./convert");
class RegistryClient extends base_1.ContractClient {
    constructor(address, runner) {
        super("PoVRegistry", address, runner);
    }
    // ─── Reads ──────────────────────────────────────────────────────────────────
    async networkAdmin() {
        return this.view("networkAdmin");
    }
    /** The address that may accept the network administration; zero when none is pending. */
    async pendingNetworkAdmin() {
        return this.view("pendingNetworkAdmin");
    }
    async gateAddress() {
        return this.view("gate");
    }
    /** The address that may pause the gate besides the network admin; zero if none. */
    async guardian() {
        return this.view("guardian");
    }
    async openRegistration() {
        return this.view("openRegistration");
    }
    /** Owner of an application; zero for an unknown one. */
    async applicationOwner(appId) {
        return this.view("applicationOwner", appId);
    }
    /** The address that may accept the application; zero when no hand-over is pending. */
    async pendingApplicationOwner(appId) {
        return this.view("pendingApplicationOwner", appId);
    }
    async isApplicationActive(appId) {
        return this.view("isApplicationActive", appId);
    }
    async isConsumer(appId, consumer) {
        return this.view("isConsumer", appId, consumer);
    }
    async isFactTypeRegistered(factType) {
        return this.view("isFactTypeRegistered", factType);
    }
    /** True when the application may, right now, use the shared fact type (the gate checks this at every verification). */
    async isFactTypeAllowed(factType, appId) {
        return this.view("isFactTypeAllowed", factType, appId);
    }
    /** The schema; empty (no required roles) when it does not exist. */
    async getSchema(appId, schemaId) {
        return (0, convert_1.toSchema)(await this.view("getSchema", appId, schemaId));
    }
    async schemaExists(appId, schemaId) {
        return (await this.getSchema(appId, schemaId)).requiredRoles.length > 0;
    }
    async getAttestor(appId, attestor) {
        return (0, convert_1.toAttestorInfo)(await this.view("getAttestor", appId, attestor));
    }
    async hasRole(appId, attestor, role) {
        return this.view("hasRole", appId, attestor, role);
    }
    /** True when the attestor is ACTIVE in the application and not suspended network-wide. */
    async isAttestorActive(appId, attestor) {
        return this.view("isAttestorActive", appId, attestor);
    }
    /** What the gate looks at before a claim's attestations. */
    async claimContext(appId, schemaId, consumer) {
        const r = await this.view("claimContext", appId, schemaId, consumer);
        return { consumerOk: r.consumerOk, factTypeOk: r.factTypeOk, schema: (0, convert_1.toSchema)(r.schema) };
    }
    /** What the gate looks at for one attestation's signer. */
    async attestorContext(appId, attestor, role) {
        const r = await this.view("attestorContext", appId, attestor, role);
        return { orgId: r.orgId, status: Number(r.status), networkSuspended: r.networkSuspended, holdsRole: r.holdsRole };
    }
    // ─── Network administration ─────────────────────────────────────────────────
    /** Network admin, once: name the gate allowed to write attestor figures. */
    async setGate(gate) {
        return this.send("setGate", gate);
    }
    /** Network admin: set the guardian (can pause the gate, nothing else); zero removes it. */
    async setGuardian(guardian) {
        return this.send("setGuardian", guardian);
    }
    /** Network admin: remove the guardian. */
    async removeGuardian() {
        return this.send("setGuardian", ethers_1.ethers.ZeroAddress);
    }
    /** Network admin: when open, anyone can register an application. */
    async setOpenRegistration(open) {
        return this.send("setOpenRegistration", open);
    }
    /** Network admin: register (or unregister) a fact type whose uniqueness is shared by all applications. */
    async registerFactType(factType, registered = true) {
        return this.send("registerFactType", factType, registered);
    }
    /** Network admin: allow (or disallow) an application to define and use schemas on a shared fact type. */
    async setFactTypeApplication(factType, appId, allowed) {
        return this.send("setFactTypeApplication", factType, appId, allowed);
    }
    /** Network admin: emergency, network-wide suspension of an attestor key. */
    async setNetworkSuspended(attestor, suspended, reason) {
        return this.send("setNetworkSuspended", attestor, suspended, reason);
    }
    /** Network admin: deactivate or reactivate an application. */
    async setApplicationActive(appId, active) {
        return this.send("setApplicationActive", appId, active);
    }
    /** Network admin: start handing the network administration to `newAdmin` (two steps). */
    async transferNetworkAdmin(newAdmin) {
        return this.send("transferNetworkAdmin", newAdmin);
    }
    /** Pending network admin: complete the hand-over. */
    async acceptNetworkAdmin() {
        return this.send("acceptNetworkAdmin");
    }
    // ─── Applications ───────────────────────────────────────────────────────────
    /** Network admin (or anyone when registration is open): create an application space. */
    async registerApplication(appId, owner, name) {
        return this.send("registerApplication", appId, owner, name);
    }
    /**
     * Application owner: start handing the application to `newOwner`. Nothing changes until
     * `newOwner` calls `acceptApplication`.
     */
    async transferApplication(appId, newOwner) {
        return this.send("transferApplication", appId, newOwner);
    }
    /** Application owner: cancel a pending hand-over. */
    async cancelApplicationTransfer(appId) {
        return this.send("transferApplication", appId, ethers_1.ethers.ZeroAddress);
    }
    /** Pending owner: complete the hand-over. */
    async acceptApplication(appId) {
        return this.send("acceptApplication", appId);
    }
    /** Application owner: allow or disallow an address to call `PoVGate.verify` for the application. */
    async setConsumer(appId, consumer, allowed) {
        return this.send("setConsumer", appId, consumer, allowed);
    }
    /** Application owner: create a schema. A schema is immutable: it can only be deactivated. */
    async setSchema(appId, schemaId, schema) {
        return this.send("setSchema", appId, schemaId, { ...schema, active: true });
    }
    /** Application owner: deactivate a schema. Final. */
    async deactivateSchema(appId, schemaId) {
        return this.send("deactivateSchema", appId, schemaId);
    }
    /** Application owner: admit an attestor key with an organisation and roles. */
    async admitAttestor(appId, attestor, orgId, roles) {
        return this.send("admitAttestor", appId, attestor, orgId, roles);
    }
    /** Application owner: suspend, reinstate (ACTIVE) or revoke (final) an attestor. */
    async setAttestorStatus(appId, attestor, status, reason) {
        return this.send("setAttestorStatus", appId, attestor, status, reason);
    }
}
exports.RegistryClient = RegistryClient;
//# sourceMappingURL=registry.js.map