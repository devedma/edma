"use strict";
// ── EnergyClient ───────────────────────────────────────────────────────────────
// The energy stream: EnergyApplication (the only entry point that creates energy assets),
// the ETT ledger and the certificate contract.
//
//   meter window ──PoV──▶ ETT units (1 per 10 kWh, non-transferable)
//   100 ETT units ──────▶ 1 CLE certificate (1 MWh), no registry serial
//   serial binding ─PoV─▶ a registry serial attached to one existing CLE certificate
//   carbon claim ──PoV──▶ 1 GRO certificate carrying N whole tCO2
//
// The contract builds every PoV claim itself. `meterClaimFor`, `bindClaimFor` and
// `carbonClaimFor` build the same claim off-chain, for the attestors to sign.
Object.defineProperty(exports, "__esModule", { value: true });
exports.EnergyClient = void 0;
const ethers_1 = require("ethers");
const base_1 = require("./base");
const deployment_1 = require("./deployment");
const convert_1 = require("./convert");
const decode_1 = require("./decode");
const evidence_1 = require("./evidence");
const gate_1 = require("./gate");
const roles_1 = require("./roles");
const signer_1 = require("./signer");
const types_1 = require("./types");
class EnergyClient extends base_1.ContractClient {
    constructor(addresses, runner) {
        super("EnergyApplication", addresses.application, runner);
        this.addresses = {
            application: this.address,
            gate: ethers_1.ethers.getAddress(addresses.gate),
            ledger: ethers_1.ethers.getAddress(addresses.ledger),
            certificate: ethers_1.ethers.getAddress(addresses.certificate),
        };
        this.gate = (0, base_1.contractOf)("PoVGate", this.addresses.gate, runner);
        this.ledger = (0, base_1.contractOf)("EnergyLedger", this.addresses.ledger, runner);
        this.certificate = (0, base_1.contractOf)("EnergyCertificate", this.addresses.certificate, runner);
        this.book[this.addresses.gate] = "PoVGate";
        this.book[this.addresses.ledger] = "EnergyLedger";
        this.book[this.addresses.certificate] = "EnergyCertificate";
        this.roles = new roles_1.RoleAdmin("EnergyApplication", this.address, runner);
    }
    /**
     * From the address file: `contracts.EnergyApplication`, `contracts.PoVGate`,
     * `contracts.EnergyLedger`, `contracts.EnergyCertificate`. A missing key throws a
     * `DeploymentKeyError` naming it.
     */
    static fromDeployment(deployment, runner) {
        return new EnergyClient({
            application: (0, deployment_1.deploymentAddress)(deployment, ["contracts.EnergyApplication"], "the energy application"),
            gate: (0, deployment_1.deploymentAddress)(deployment, ["contracts.PoVGate"], "the PoV gate"),
            ledger: (0, deployment_1.deploymentAddress)(deployment, ["contracts.EnergyLedger"], "the energy ledger"),
            certificate: (0, deployment_1.deploymentAddress)(deployment, ["contracts.EnergyCertificate"], "the energy certificate"),
        }, runner);
    }
    /** Build a client from the EnergyApplication address alone; gate, ledger and certificate are read from it. */
    static async connect(applicationAddress, runner) {
        const app = (0, base_1.contractOf)("EnergyApplication", applicationAddress, runner);
        const [gate, ledger, certificate] = await Promise.all([app.gate(), app.ledger(), app.certificate()]);
        return new EnergyClient({ application: applicationAddress, gate, ledger, certificate }, runner);
    }
    // ─── Reads: application ─────────────────────────────────────────────────────
    /** The PoV application id the energy application is a consumer of (cached). */
    async appId() {
        if (this.cachedAppId === undefined)
            this.cachedAppId = (await this.view("appId"));
        return this.cachedAppId;
    }
    async paused() {
        return this.view("paused");
    }
    async schemas() {
        const [meter, carbon, serialBind] = await Promise.all([
            this.view("meterSchemaId"),
            this.view("carbonSchemaId"),
            this.view("serialBindSchemaId"),
        ]);
        return { meter, carbon, serialBind };
    }
    async constants() {
        const [kWhPerEtt, ettPerCle, maxClePerCall, maxWindowSeconds, maxValidFromLead, wattSecondsPerKWh, meterWindowFactType, ettMintPurpose, registrySerialFactType, groIssuePurpose, cleBindPurpose, cleMintReason,] = await Promise.all([
            "KWH_PER_ETT",
            "ETT_PER_CLE",
            "MAX_CLE_PER_CALL",
            "MAX_WINDOW_SECONDS",
            "MAX_VALID_FROM_LEAD",
            "WATT_SECONDS_PER_KWH",
            "METER_WINDOW_FACT_TYPE",
            "ETT_MINT_PURPOSE",
            "REGISTRY_SERIAL_FACT_TYPE",
            "GRO_ISSUE_PURPOSE",
            "CLE_BIND_PURPOSE",
            "CLE_MINT_REASON",
        ].map((m) => this.view(m)));
        const maxSerialLength = await this.maxSerialLength();
        return {
            kWhPerEtt,
            ettPerCle,
            maxClePerCall,
            maxWindowSeconds,
            maxValidFromLead,
            maxSerialLength: BigInt(maxSerialLength),
            wattSecondsPerKWh,
            meterWindowFactType,
            ettMintPurpose,
            registrySerialFactType,
            groIssuePurpose,
            cleBindPurpose,
            cleMintReason,
        };
    }
    /** Longest serial the certificate contract stores, in bytes (read from the chain once). */
    async maxSerialLength() {
        if (this.cachedMaxSerialLength === undefined) {
            this.cachedMaxSerialLength = Number(await this.readCertificate("MAX_SERIAL_LENGTH"));
        }
        return this.cachedMaxSerialLength;
    }
    /** Whether serials of this registry id are accepted by `submitCarbonClaim` and `bindSerial`. */
    /**
     * The serial format of a registry (`EnergyApplication.registryFormat`): 0 free (default), 1 no
     * hyphen, n >= 2 exactly n fields with the key hashed as spelled. See `serialKeyHashOf`.
     */
    async registryFormat(registryId, blockTag) {
        return Number(await this.view("registryFormat", registryId, ...(blockTag === undefined ? [] : [{ blockTag }])));
    }
    /**
     * Admin: give a registry a fixed serial format, before its first serial (`RegistryFormatLocked`
     * after). At most 64 fields, the most a serial of 128 bytes can have (`RegistryFormatUnsatisfiable`
     * above). Emits RegistryFormatSet.
     */
    async setRegistryFormat(registryId, fieldCount) {
        return this.send("setRegistryFormat", registryId, fieldCount);
    }
    /**
     * The client-side serial check (unless `skipSerialCheck`): canonical, not too long, fits the
     * registry's format. Returns the registry's format (read in any case: the fact hash needs it).
     */
    async checkSerial(registryId, serial, options) {
        const format = await this.registryFormat(registryId, options.blockTag);
        if (!options.skipSerialCheck) {
            (0, evidence_1.assertCanonicalSerial)(serial, await this.maxSerialLength());
            if (!(0, evidence_1.fitsSerialFormat)(serial, format)) {
                throw new evidence_1.SerialNotCanonicalError(serial, "SerialFormatMismatch", `"${serial}" does not fit the format of its registry (${format === 1 ? "no hyphen allowed" : `exactly ${format} fields, ${format - 1} hyphens`})`);
            }
        }
        return format;
    }
    async registryAllowed(registryId) {
        return this.view("registryAllowed", registryId);
    }
    /**
     * Whether a CLE may be labelled with this programme type in `mintCLE`. The zero hash
     * ("unlabelled") is always accepted by `mintCLE` and reads false here.
     */
    async energyProgrammeAllowed(programmeType) {
        return this.view("energyProgrammeAllowed", programmeType);
    }
    /** The device that carries, or last carried, this metadata hash (device file); zero hash if none. */
    async deviceOfMetadata(metadataHash) {
        return this.view("deviceOfMetadata", metadataHash);
    }
    /**
     * The consumer every attestation for an energy claim must be signed for: this
     * EnergyApplication contract (it is the one that calls `PoVGate.verify`).
     */
    get consumer() {
        return this.address;
    }
    /**
     * An attestation signer for claims of THIS EnergyApplication: bound to the gate, the runner's
     * chain and this contract as consumer.
     */
    async attestorSigner(signer) {
        return new signer_1.AttestorSigner(signer, await this.chainId(), this.addresses.gate, this.address);
    }
    /**
     * For each attestation, whether its signature recovers to its `attestor` for this claim AND
     * this EnergyApplication as consumer (the gate's check 3a, done locally).
     */
    async checkSignatures(claim, attestations) {
        const chainId = await this.chainId();
        return attestations.map((a) => (0, signer_1.isSignedFor)(chainId, this.addresses.gate, claim, this.address, a));
    }
    /**
     * A registry serial in the one spelling the chain accepts, bounded by the certificate
     * contract's own length limit. See `canonicalSerial` of evidence.ts for the rule.
     */
    async canonicalSerial(raw) {
        return (0, evidence_1.canonicalSerial)(raw, await this.maxSerialLength());
    }
    /** `EnergyCertificate.isCanonicalSerial` as the chain computes it (it ignores the length limit). */
    async isCanonicalSerialOnChain(serial) {
        return this.readCertificate("isCanonicalSerial", serial);
    }
    /** Device data; `producer` is the zero address for an unknown device. */
    async getDevice(deviceId) {
        return (0, convert_1.toDevice)(await this.view("getDevice", deviceId));
    }
    async deviceCount() {
        return this.view("deviceCount");
    }
    /** Device ids in registration order, 0-based. */
    async deviceIdAt(index) {
        return this.view("deviceIdAt", index);
    }
    /** Every device registered to a producer. */
    async devicesOf(producer) {
        const count = Number(await this.view("deviceCountOf", producer));
        return Promise.all(Array.from({ length: count }, (_, i) => this.view("deviceOfProducerAt", producer, i)));
    }
    /** The window of ledger entry `entryId` in the device's list; all zero if it is not a window of this device. */
    async getWindow(deviceId, entryId) {
        return (0, convert_1.toMeterWindow)(await this.view("getWindow", deviceId, entryId));
    }
    /**
     * The `prevEntryId` hint `submitMeterWindow` needs for a window starting at `windowStart`:
     * the entry of the device's minted window with the greatest start <= windowStart, or 0.
     * An eth_call: it walks the device's list from the latest window backwards.
     */
    async findWindowHint(deviceId, windowStart) {
        return this.view("findWindowHint", deviceId, windowStart);
    }
    /** The minted windows of a device in time order (walks the list from the earliest; one call per window). */
    async windowsOf(deviceId, limit = 1000) {
        const device = await this.getDevice(deviceId);
        const out = [];
        let entryId = device.firstEntryId;
        while (entryId !== 0n && out.length < limit) {
            const w = await this.getWindow(deviceId, entryId);
            out.push({ ...w, entryId });
            entryId = w.nextEntryId;
        }
        return out;
    }
    /** ETT units consumed by `mintCLE` so far; always 100 × the number of CLE certificates. */
    async ettConsumedForCLE() {
        return this.view("ettConsumedForCLE");
    }
    /** Attested data of a GRO certificate; empty for a CLE or an unknown token. */
    async getCarbonIssue(tokenId) {
        return (0, convert_1.toCarbonIssue)(await this.view("getCarbonIssue", tokenId));
    }
    // ─── Reads: ETT ledger ──────────────────────────────────────────────────────
    /** ETT units of a producer: held, ever minted, ever consumed. */
    async ettOf(producer) {
        const [balance, minted, consumed] = await Promise.all([
            this.readLedger("balanceOf", producer),
            this.readLedger("mintedOf", producer),
            this.readLedger("consumedOf", producer),
        ]);
        return { balance, minted, consumed };
    }
    /** ETT units of the whole ledger: in existence, ever minted, ever consumed. */
    async ettTotals() {
        const [balance, minted, consumed] = await Promise.all([
            this.readLedger("totalAvailable"),
            this.readLedger("totalMinted"),
            this.readLedger("totalConsumed"),
        ]);
        return { balance, minted, consumed };
    }
    /** Ledger entry by id (1..entryCount); an unknown id returns an empty entry (id 0). */
    async getEntry(entryId) {
        return (0, convert_1.toLedgerEntry)(await this.readLedger("getEntry", entryId));
    }
    async entryCount() {
        return this.readLedger("entryCount");
    }
    /** Consumption by id; an unknown id returns an empty one (id 0). */
    async getConsumption(consumptionId) {
        return (0, convert_1.toLedgerConsumption)(await this.readLedger("getConsumption", consumptionId));
    }
    /** Entry id of a device's window, or 0 if that exact window was never minted. */
    async entryOfWindow(deviceId, windowStart, windowEnd) {
        return this.readLedger("entryOfWindow", deviceId, windowStart, windowEnd);
    }
    /** Entry id authorised by a PoV record, or 0. */
    async entryOfRecord(recordId) {
        return this.readLedger("entryOfRecord", recordId);
    }
    // ─── Reads: certificates ────────────────────────────────────────────────────
    /** Certificate data (reverts ERC721NonexistentToken for a token that does not exist). */
    async getCertificate(tokenId) {
        return (0, convert_1.toCertificate)(await this.readCertificate("getCertificate", tokenId));
    }
    async ownerOfCertificate(tokenId) {
        return this.readCertificate("ownerOf", tokenId);
    }
    async isRetired(tokenId) {
        return this.readCertificate("isRetired", tokenId);
    }
    /** True when a certificate (of either family, retired or not) holds this serial. */
    async serialUsed(registryId, serial) {
        return this.readCertificate("serialUsed", registryId, serial);
    }
    /** Token holding this serial, or 0. */
    async tokenOfSerial(registryId, serial) {
        return this.readCertificate("tokenOfSerial", registryId, serial);
    }
    /** Counters of the certificate contract, for one family. */
    async certificateTotals(family) {
        const [count, quantity, retiredCount, retiredQuantity] = await Promise.all([
            this.readCertificate("countOf", family),
            this.readCertificate("quantityOf", family),
            this.readCertificate("retiredCountOf", family),
            this.readCertificate("retiredQuantityOf", family),
        ]);
        return { count, quantity, retiredCount, retiredQuantity };
    }
    // ─── Claims (what the attestors sign) ───────────────────────────────────────
    /**
     * The PoV claim the application builds for a meter window. The reading and the producer the
     * device is registered to (read from the chain) are in the subject, so the attestors sign who
     * receives the units and how many; neither is in the fact hash (a minted window cannot be
     * claimed again with another reading). Throws for an unknown device and when no meter schema
     * is configured.
     */
    async meterClaimFor(window, povHash, at = {}) {
        const [appId, schemaId, device] = await Promise.all([
            this.appId(),
            this.view("meterSchemaId", at),
            this.view("getDevice", window.deviceId, at),
        ]);
        if (schemaId === ethers_1.ethers.ZeroHash)
            throw new Error("EnergyApplication has no meter schema configured");
        if (device.producer === ethers_1.ethers.ZeroAddress)
            throw new Error(`device ${window.deviceId} is not registered`);
        return {
            appId,
            subject: (0, evidence_1.meterSubjectOf)(window.deviceId, device.producer, window.windowStart, window.windowEnd, window.kWh),
            schemaId,
            povHash,
            factHash: (0, evidence_1.meterFactOf)(window.deviceId, window.windowStart, window.windowEnd),
        };
    }
    /**
     * The PoV claim the application builds for a serial binding. The programme type the
     * certificate is labelled with (read from the certificate contract, never supplied by the
     * submitter) is in the subject, so the registry attestor confirms the label. Throws when the
     * serial is not canonical, the token does not exist (the certificate contract's revert) or no
     * binding schema is configured.
     */
    async bindClaimFor(binding, povHash, options = {}) {
        const format = await this.checkSerial(binding.registryId, binding.serial, options);
        const at = options.blockTag === undefined ? {} : { blockTag: options.blockTag };
        const [appId, schemaId] = await Promise.all([this.appId(), this.view("serialBindSchemaId", at)]);
        if (schemaId === ethers_1.ethers.ZeroHash)
            throw new Error("EnergyApplication has no serial-binding schema configured");
        const certificate = await this.readCertificate("getCertificate", binding.tokenId, at);
        return {
            appId,
            subject: (0, evidence_1.bindSubjectOf)(binding.tokenId, binding.registryId, binding.serial, certificate.programmeType),
            schemaId,
            povHash,
            factHash: (0, evidence_1.serialKeyOf)(binding.registryId, binding.serial, format),
        };
    }
    /**
     * The PoV claim the application builds for a carbon claim. Throws when the serial is not
     * canonical or no carbon schema is configured.
     */
    async carbonClaimFor(claim, povHash, options = {}) {
        const format = await this.checkSerial(claim.registryId, claim.serial, options);
        const at = options.blockTag === undefined ? {} : { blockTag: options.blockTag };
        const [appId, schemaId] = await Promise.all([this.appId(), this.view("carbonSchemaId", at)]);
        if (schemaId === ethers_1.ethers.ZeroHash)
            throw new Error("EnergyApplication has no carbon schema configured");
        return {
            appId,
            subject: (0, evidence_1.carbonSubjectOf)(claim),
            schemaId,
            povHash,
            factHash: (0, evidence_1.serialKeyOf)(claim.registryId, claim.serial, format),
        };
    }
    // ─── Admin and operator ─────────────────────────────────────────────────────
    /** Default admin: choose the PoV schema meter-window claims must satisfy. */
    async setMeterSchema(schemaId) {
        return this.send("setMeterSchema", schemaId);
    }
    /** Default admin: choose the PoV schema carbon claims must satisfy. */
    async setCarbonSchema(schemaId) {
        return this.send("setCarbonSchema", schemaId);
    }
    /** Default admin: choose the PoV schema serial-binding claims must satisfy. */
    async setSerialBindSchema(schemaId) {
        return this.send("setSerialBindSchema", schemaId);
    }
    /** PAUSER_ROLE: stop submitMeterWindow, mintCLE, bindSerial and submitCarbonClaim. */
    async pause() {
        return this.send("pause");
    }
    /** Default admin only: resume. */
    async unpause() {
        return this.send("unpause");
    }
    /**
     * Default admin: put a registry id on, or take it off, the list of registries whose serials
     * are accepted by `submitCarbonClaim` and `bindSerial` (else they revert `RegistryNotAllowed`).
     * One registry must have ONE id. Certificates that already carry a serial keep it.
     */
    async setRegistryAllowed(registryId, allowed) {
        return this.send("setRegistryAllowed", registryId, allowed);
    }
    /**
     * Default admin: put a programme type on, or take it off, the list of ENERGY programmes a CLE
     * may be labelled with in `mintCLE` (else a non-zero label reverts `ProgrammeNotAllowed`).
     * Energy-attribute programmes only (REC, GO, I-REC…), never a carbon programme.
     */
    async setEnergyProgramme(programmeType, allowed) {
        return this.send("setEnergyProgramme", programmeType, allowed);
    }
    /**
     * OPERATOR_ROLE: register a device, bind it for good to the producer that will receive its
     * ETT and state when it was commissioned.
     *   - `metadataHash` (the device file) is non-zero and must not belong to a device in service;
     *     registering the hash last carried by a RETIRED device is a hand-over from that device.
     *   - `maxPowerWatts` is non-zero: the plausibility bound of every window.
     *   - `validFrom` is non-zero and at most one day ahead of the chain; no window may start before it.
     *   - `replaces` (optional) names the retired device this one succeeds: it must be retired,
     *     have no successor yet, and `validFrom` must be >= its `validUntil`.
     * The `DeviceRegistered` event carries the predecessor that was recorded.
     */
    async registerDevice(device) {
        return this.send("registerDevice", device.deviceId, device.producer, device.metadataHash, device.maxPowerWatts, device.validFrom, device.replaces ?? ethers_1.ethers.ZeroHash);
    }
    /**
     * OPERATOR_ROLE: take a device out of service FOR GOOD: no window ending after `validUntil`
     * will ever be minted for it (windows inside its validity interval can still be submitted).
     * `validUntil` must lie between max(validFrom, end of the latest minted window) and
     * max(block time, validFrom). There is no way back and no temporary switch-off: to pause a
     * device, retire it and register its successor with `replaces`.
     */
    async retireDevice(deviceId, validUntil) {
        return this.send("retireDevice", deviceId, validUntil);
    }
    /**
     * OPERATOR_ROLE: change a device's maximum power (non-zero), for windows submitted from now
     * on. Reverts for a retired device.
     */
    async setDeviceMaxPower(deviceId, maxPowerWatts) {
        return this.send("setDeviceMaxPower", deviceId, maxPowerWatts);
    }
    // ─── Anyone: meter windows ──────────────────────────────────────────────────
    /**
     * Verify a device's meter window and, on PASS, mint `kWh / 10` ETT units to the device's
     * producer — ONE transaction. Anyone may submit.
     *
     * The `prevEntryId` hint is looked up with `findWindowHint` unless given. A looked-up hint can
     * go stale if another window of the device is minted in between: the submission then reverts
     * with `InvalidWindowHint` and is sent once more with a fresh hint.
     *
     * A rejected claim does not revert: the result has `minted: false` with the outcome, its E_*
     * reason and an explanation. The exact window of an existing entry is answered by the
     * application itself (FAIL_DUPLICATE, E_WINDOW_ALREADY_MINTED; the gate is not asked). Caller
     * errors revert (an `EdmaRevertError`): unknown device, a window that is empty, too long, not
     * ended, outside the device's validity interval or overlapping a minted one, a reading that
     * is zero, not a multiple of 10 or above the device's capacity, a paused contract or gate.
     */
    async submitMeterWindow(window, povHash, attestations, options = {}) {
        const given = options.prevEntryId !== undefined;
        let prevEntryId = given ? options.prevEntryId : await this.findWindowHint(window.deviceId, window.windowStart);
        let tx;
        try {
            tx = await this.sendMeterWindow(window, prevEntryId, povHash, attestations);
        }
        catch (error) {
            if (given || !(0, decode_1.isRevert)(error, "InvalidWindowHint"))
                throw error;
            prevEntryId = await this.findWindowHint(window.deviceId, window.windowStart);
            tx = await this.sendMeterWindow(window, prevEntryId, povHash, attestations);
        }
        const minted = (0, decode_1.findEvent)(tx.events, "MeterWindowMinted", "EnergyApplication");
        if (minted) {
            return {
                ...tx,
                ...(0, decode_1.describeOutcome)(types_1.Outcome.PASS, "PASS"),
                minted: true,
                entryId: minted.args.entryId,
                units: minted.args.units,
                recordId: minted.args.recordId,
                prevEntryId,
            };
        }
        const rejected = (0, decode_1.findEvent)(tx.events, "MeterWindowRejected", "EnergyApplication");
        if (!rejected) {
            throw new Error(`submitMeterWindow: transaction ${tx.txHash} has neither MeterWindowMinted nor MeterWindowRejected`);
        }
        return {
            ...tx,
            ...(0, decode_1.describeOutcome)(rejected.args.outcome, rejected.args.reason),
            minted: false,
            entryId: 0n,
            units: 0n,
            recordId: ethers_1.ethers.ZeroHash,
            prevEntryId,
        };
    }
    /**
     * What `submitMeterWindow` would return right now, without sending a transaction — the
     * outcome AND its E_* reason. The reason is derived at the same block the way the contract
     * derives it: the exact window of an existing ledger entry → E_WINDOW_ALREADY_MINTED (the
     * application answers itself); otherwise the claim the application would build is sent to
     * `PoVGate.verify` in an `eth_call` made AS the EnergyApplication contract, which returns the
     * gate's full result. Caller errors revert exactly as the submission would.
     */
    async simulateMeterWindow(window, povHash, attestations, options = {}) {
        const blockNumber = options.blockTag ?? (await this.currentBlock());
        const at = { blockTag: blockNumber };
        const prevEntryId = options.prevEntryId ?? (await this.view("findWindowHint", window.deviceId, window.windowStart, at));
        const r = await this.view("submitMeterWindow", window.deviceId, window.windowStart, window.windowEnd, window.kWh, prevEntryId, povHash, attestations, at);
        if (r.minted) {
            return {
                ...(0, decode_1.describeOutcome)(types_1.Outcome.PASS, "PASS"),
                reasonFrom: "gate",
                blockNumber,
                minted: true,
                entryId: r.entryId,
                prevEntryId,
            };
        }
        const outcome = Number(r.outcome);
        const existing = await this.readLedger("entryOfWindow", window.deviceId, window.windowStart, window.windowEnd, at);
        let verdict;
        if (outcome === types_1.Outcome.FAIL_DUPLICATE && existing !== 0n) {
            verdict = { reason: "E_WINDOW_ALREADY_MINTED", reasonFrom: "application" };
        }
        else {
            const claim = await this.meterClaimFor(window, povHash, at);
            verdict = await this.gateReason("simulateMeterWindow", claim, attestations, outcome, blockNumber);
        }
        return {
            ...(0, decode_1.describeOutcome)(outcome, verdict.reason),
            reasonFrom: verdict.reasonFrom,
            blockNumber,
            minted: false,
            entryId: 0n,
            prevEntryId,
        };
    }
    // ─── Producer: CLE certificates ─────────────────────────────────────────────
    /**
     * Convert the caller's own ETT into CLE certificates: consumes exactly `100 × count` units and
     * mints `count` certificates (1 MWh each) to the caller. The programme type is a label
     * declared by the producer: the zero hash (unlabelled) or an ENERGY programme on the admin's
     * allow-list (else `ProgrammeNotAllowed`). It becomes attested when a serial is bound.
     */
    async mintCLE(count, programmeType = ethers_1.ethers.ZeroHash) {
        const tx = await this.send("mintCLE", count, programmeType);
        const e = (0, decode_1.findEvent)(tx.events, "CLEMinted", "EnergyApplication");
        if (!e)
            throw new Error(`mintCLE: transaction ${tx.txHash} has no CLEMinted event`);
        const firstTokenId = e.args.firstTokenId;
        const minted = e.args.count;
        return {
            ...tx,
            firstTokenId,
            count: minted,
            tokenIds: Array.from({ length: Number(minted) }, (_, i) => firstTokenId + BigInt(i)),
            consumptionId: e.args.consumptionId,
            unitsConsumed: e.args.unitsConsumed,
        };
    }
    /**
     * Verify that a registry serial belongs to an existing CLE certificate and, on PASS, attach
     * it — ONE transaction. Anyone may submit. A rejected claim does not revert (`bound: false`
     * with the outcome and its reason; attestations made for another programme type than the
     * certificate's label give FAIL_SIG); caller errors do.
     *
     * The serial must be canonical (`canonicalSerial`): a serial the chain would refuse is
     * refused HERE, with a `SerialNotCanonicalError`, before anything is sent, unless
     * `skipSerialCheck` is set (then the chain reverts `SerialNotCanonical`).
     */
    async bindSerial(binding, povHash, attestations, options = {}) {
        await this.checkSerial(binding.registryId, binding.serial, options);
        const tx = await this.send("bindSerial", binding.tokenId, binding.registryId, binding.serial, povHash, attestations);
        const bound = (0, decode_1.findEvent)(tx.events, "CLESerialBound", "EnergyApplication");
        if (bound) {
            return {
                ...tx,
                ...(0, decode_1.describeOutcome)(types_1.Outcome.PASS, "PASS"),
                bound: true,
                recordId: bound.args.recordId,
                programmeType: bound.args.programmeType,
            };
        }
        const rejected = (0, decode_1.findEvent)(tx.events, "SerialBindRejected", "EnergyApplication");
        if (!rejected) {
            throw new Error(`bindSerial: transaction ${tx.txHash} has neither CLESerialBound nor SerialBindRejected`);
        }
        return {
            ...tx,
            ...(0, decode_1.describeOutcome)(rejected.args.outcome, rejected.args.reason),
            bound: false,
            recordId: ethers_1.ethers.ZeroHash,
            programmeType: ethers_1.ethers.ZeroHash,
        };
    }
    /** What `bindSerial` would return right now, without sending a transaction, with the E_* reason. */
    async simulateBindSerial(binding, povHash, attestations, options = {}) {
        await this.checkSerial(binding.registryId, binding.serial, options);
        const blockNumber = options.blockTag ?? (await this.currentBlock());
        const at = { blockTag: blockNumber };
        const r = await this.view("bindSerial", binding.tokenId, binding.registryId, binding.serial, povHash, attestations, at);
        if (r.bound) {
            return { ...(0, decode_1.describeOutcome)(types_1.Outcome.PASS, "PASS"), reasonFrom: "gate", blockNumber, bound: true };
        }
        const outcome = Number(r.outcome);
        const claim = await this.bindClaimFor(binding, povHash, { skipSerialCheck: true, blockTag: blockNumber });
        const verdict = await this.gateReason("simulateBindSerial", claim, attestations, outcome, blockNumber);
        return { ...(0, decode_1.describeOutcome)(outcome, verdict.reason), reasonFrom: verdict.reasonFrom, blockNumber, bound: false };
    }
    // ─── Anyone: carbon claims ──────────────────────────────────────────────────
    /**
     * Verify a carbon claim and, on PASS, mint ONE GRO certificate carrying `tCO2Amount` whole
     * tonnes to the beneficiary — ONE transaction. A rejected claim does not revert. The registry
     * id must be on the admin's allow-list (`RegistryNotAllowed`) and the serial canonical: as in
     * `bindSerial`, a non-canonical serial is refused here before anything is sent unless
     * `skipSerialCheck` is set.
     */
    async submitCarbonClaim(claim, povHash, attestations, options = {}) {
        await this.checkSerial(claim.registryId, claim.serial, options);
        const tx = await this.send("submitCarbonClaim", ...this.carbonArgs(claim), povHash, attestations);
        const issued = (0, decode_1.findEvent)(tx.events, "CarbonCertificateIssued", "EnergyApplication");
        if (issued) {
            return {
                ...tx,
                ...(0, decode_1.describeOutcome)(types_1.Outcome.PASS, "PASS"),
                issued: true,
                tokenId: issued.args.tokenId,
                recordId: issued.args.recordId,
            };
        }
        const rejected = (0, decode_1.findEvent)(tx.events, "CarbonClaimRejected", "EnergyApplication");
        if (!rejected) {
            throw new Error(`submitCarbonClaim: transaction ${tx.txHash} has neither CarbonCertificateIssued nor CarbonClaimRejected`);
        }
        return {
            ...tx,
            ...(0, decode_1.describeOutcome)(rejected.args.outcome, rejected.args.reason),
            issued: false,
            tokenId: 0n,
            recordId: ethers_1.ethers.ZeroHash,
        };
    }
    /** What `submitCarbonClaim` would return right now, without sending a transaction, with the E_* reason. */
    async simulateCarbonClaim(claim, povHash, attestations, options = {}) {
        await this.checkSerial(claim.registryId, claim.serial, options);
        const blockNumber = options.blockTag ?? (await this.currentBlock());
        const at = { blockTag: blockNumber };
        const r = await this.view("submitCarbonClaim", ...this.carbonArgs(claim), povHash, attestations, at);
        if (r.issued) {
            return {
                ...(0, decode_1.describeOutcome)(types_1.Outcome.PASS, "PASS"),
                reasonFrom: "gate",
                blockNumber,
                issued: true,
                tokenId: r.tokenId,
            };
        }
        const outcome = Number(r.outcome);
        const povClaim = await this.carbonClaimFor(claim, povHash, { skipSerialCheck: true, blockTag: blockNumber });
        const verdict = await this.gateReason("simulateCarbonClaim", povClaim, attestations, outcome, blockNumber);
        return {
            ...(0, decode_1.describeOutcome)(outcome, verdict.reason),
            reasonFrom: verdict.reasonFrom,
            blockNumber,
            issued: false,
            tokenId: 0n,
        };
    }
    // ─── Certificate owner ──────────────────────────────────────────────────────
    /** Owner or approved: retire a certificate for good (it can no longer be transferred). */
    async retireCertificate(tokenId, retirementRef) {
        return (0, base_1.sendTx)(this.certificate, "EnergyCertificate", "retire", [tokenId, retirementRef], this.book, this.writeState);
    }
    /** Owner or approved: transfer a certificate (reverts for a retired one). */
    async transferCertificate(from, to, tokenId) {
        return (0, base_1.sendTx)(this.certificate, "EnergyCertificate", "transferFrom", [from, to, tokenId], this.book, this.writeState);
    }
    // ─── Internal ───────────────────────────────────────────────────────────────
    sendMeterWindow(window, prevEntryId, povHash, attestations) {
        return this.send("submitMeterWindow", window.deviceId, window.windowStart, window.windowEnd, window.kWh, prevEntryId, povHash, attestations);
    }
    carbonArgs(claim) {
        return [
            claim.beneficiary,
            claim.tCO2Amount,
            claim.programmeType,
            claim.registryId,
            claim.serial,
            claim.projectId,
            claim.vintage,
        ];
    }
    async currentBlock() {
        const provider = this.runner.provider;
        if (!provider)
            throw new Error("the runner has no provider");
        return provider.getBlockNumber();
    }
    /**
     * The gate's reason for a rejection the application reported: `PoVGate.verify` simulated as
     * this application, at `blockNumber`. The two outcomes must agree.
     */
    async gateReason(where, claim, attestations, outcome, blockNumber) {
        const verdict = await (0, gate_1.simulateVerifyAs)(this.gate, this.address, claim, attestations, blockNumber);
        if (verdict.outcome !== outcome) {
            throw new Error(`${where}: the application answered ${types_1.Outcome[outcome]} but the gate answered ${verdict.outcomeName} ` +
                `[${verdict.reason}] at block ${blockNumber}`);
        }
        return { reason: verdict.reason, reasonFrom: "gate" };
    }
    readLedger(method, ...args) {
        return (0, base_1.callView)(this.ledger, "EnergyLedger", method, args);
    }
    readCertificate(method, ...args) {
        return (0, base_1.callView)(this.certificate, "EnergyCertificate", method, args);
    }
}
exports.EnergyClient = EnergyClient;
//# sourceMappingURL=energy.js.map