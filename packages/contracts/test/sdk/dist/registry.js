"use strict";
// ── RegistryClient ─────────────────────────────────────────────────────────────
// PoVRegistry: applications (two-step hand-over), their consumers, schemas and attestors, and
// the network administration (guardian, shared fact types and their allow-list).
Object.defineProperty(exports, "__esModule", { value: true });
exports.RegistryClient = void 0;
const ethers_1 = require("ethers");
const base_1 = require("./base");
const deployment_1 = require("./deployment");
const convert_1 = require("./convert");
class RegistryClient extends base_1.ContractClient {
    constructor(address, runner) {
        super("PoVRegistry", address, runner);
    }
    /** From the address file: `contracts.PoVRegistry`. */
    static fromDeployment(deployment, runner) {
        return new RegistryClient((0, deployment_1.deploymentAddress)(deployment, ["contracts.PoVRegistry"], "the PoV registry"), runner);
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
    /** True when the network admin registered `purpose` for the shared fact type (needed by a global schema). */
    async isFactPurposeRegistered(factType, purpose) {
        return this.view("isFactPurposeRegistered", factType, purpose);
    }
    /**
     * True when the fact type is registered and the network admin approved `attestor` for it:
     * what the gate requires of every attestor of a claim under a global schema (besides its
     * admission by the application).
     */
    async isFactTypeAttestor(factType, attestor) {
        return this.view("isFactTypeAttestor", factType, attestor);
    }
    /**
     * Start of the attestor's current active period in the application (unix seconds): the later
     * of its admission there (a suspended key cannot be reinstated, so this never moves) and the
     * last lifting of a network-wide suspension. The gate refuses an attestation issued before it
     * (FAIL_STALE, E_SIGNED_WHILE_INACTIVE). 0 for a key that is not admitted. For a claim under
     * a global schema the gate uses the later of this and `approvedSince(factType, attestor)`:
     * see `earliestIssuedAt`.
     */
    async activeSince(appId, attestor) {
        return Number(await this.view("activeSince", appId, attestor));
    }
    /**
     * The moment (unix seconds) the network admin last approved `attestor` for the shared fact
     * type — the last change from not approved to approved; 0 if it never did. It keeps its value
     * while the approval is withdrawn (`isFactTypeAttestor` says whether the key is approved now).
     * Under a global schema of the fact type an attestation issued before it is refused
     * (FAIL_STALE, E_SIGNED_WHILE_INACTIVE).
     */
    async approvedSince(factType, attestor) {
        return Number(await this.view("approvedSince", factType, attestor));
    }
    /** The last time (unix seconds) a network-wide suspension of the key was lifted; 0 if none ever was. */
    async networkSuspensionLiftedAt(attestor) {
        return Number(await this.view("networkSuspensionLiftedAt", attestor));
    }
    /**
     * The earliest `issuedAt` the gate accepts from `attestor` for a claim of `appId`: its
     * `activeSince` there and, when `sharedFactType` is given (the fact type of a global schema),
     * the later of that and `approvedSince(sharedFactType, attestor)`. 0 for a key that is not
     * admitted in the application.
     */
    async earliestIssuedAt(appId, attestor, sharedFactType) {
        const since = await this.activeSince(appId, attestor);
        if (since === 0 || sharedFactType === undefined || sharedFactType === ethers_1.ethers.ZeroHash)
            return since;
        return Math.max(since, await this.approvedSince(sharedFactType, attestor));
    }
    /** Largest `minAttestations`, and largest number of required roles, a schema may have (16). */
    async maxAttestations() {
        return Number(await this.view("MAX_ATTESTATIONS"));
    }
    /** Smallest `maxAgeSeconds` a schema may set (60). */
    async minMaxAgeSeconds() {
        return Number(await this.view("MIN_MAX_AGE_SECONDS"));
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
    /**
     * What the gate looks at for one attestation's signer.
     * @param sharedFactType the schema's fact type when the schema is global; the zero hash (the
     *        default) for a local schema: no network approval is needed and `networkApproved` is true.
     */
    async attestorContext(appId, attestor, role, sharedFactType = ethers_1.ethers.ZeroHash) {
        const r = await this.view("attestorContext", appId, attestor, role, sharedFactType);
        return {
            orgId: r.orgId,
            status: Number(r.status),
            networkSuspended: r.networkSuspended,
            holdsRole: r.holdsRole,
            networkApproved: r.networkApproved,
            activeSince: Number(r.activeSince_),
        };
    }
    /**
     * `attestorContext` for a schema: the shared fact type is taken from the schema itself (its
     * fact type when it is global, none when it is local), as the gate does.
     */
    async attestorContextFor(appId, schemaId, attestor, role) {
        const schema = await this.getSchema(appId, schemaId);
        return this.attestorContext(appId, attestor, role, schema.globalFact ? schema.factType : ethers_1.ethers.ZeroHash);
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
    /**
     * Network admin: register a purpose of a shared fact type. A `globalFact` schema can only be
     * created on a registered (factType, purpose). Permanent; registering twice is a no-op.
     */
    async registerFactPurpose(factType, purpose) {
        return this.send("registerFactPurpose", factType, purpose);
    }
    /**
     * Network admin: approve `attestor` (or withdraw its approval) for claims under global schemas
     * of `factType`. The application still admits the key and gives it roles; for a global schema
     * the gate requires this approval too (else FAIL_SIG, E_ATTESTOR_NOT_NETWORK_APPROVED).
     */
    async setFactTypeAttestor(factType, attestor, approved) {
        return this.send("setFactTypeAttestor", factType, attestor, approved);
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
    /**
     * Application owner: create a schema. A schema is immutable: it can only be deactivated.
     * 1 to 16 required roles (none zero, no duplicates), `requiredRoles.length <= minAttestations
     * <= 16`, `maxAgeSeconds >= 60`; a `globalFact` schema needs its fact type registered, the
     * application allowed for it and the (factType, purpose) pair registered by the network.
     */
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
    /**
     * Application owner: suspend or revoke (final) an attestor. One-way: a SUSPENDED key cannot be
     * set back to ACTIVE (`ReinstatementNotAllowed`) — to bring the organisation back, admit a NEW
     * key with `admitAttestor`. Repeating the current status is allowed and changes nothing.
     */
    async setAttestorStatus(appId, attestor, status, reason) {
        return this.send("setAttestorStatus", appId, attestor, status, reason);
    }
}
exports.RegistryClient = RegistryClient;
//# sourceMappingURL=registry.js.map