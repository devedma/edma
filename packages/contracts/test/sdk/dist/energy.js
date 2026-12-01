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
const convert_1 = require("./convert");
const decode_1 = require("./decode");
const evidence_1 = require("./evidence");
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
        const [kWhPerEtt, ettPerCle, maxClePerCall, maxWindowSeconds, wattSecondsPerKWh, meterWindowFactType, ettMintPurpose, registrySerialFactType, groIssuePurpose, cleBindPurpose, cleMintReason,] = await Promise.all([
            "KWH_PER_ETT",
            "ETT_PER_CLE",
            "MAX_CLE_PER_CALL",
            "MAX_WINDOW_SECONDS",
            "WATT_SECONDS_PER_KWH",
            "METER_WINDOW_FACT_TYPE",
            "ETT_MINT_PURPOSE",
            "REGISTRY_SERIAL_FACT_TYPE",
            "GRO_ISSUE_PURPOSE",
            "CLE_BIND_PURPOSE",
            "CLE_MINT_REASON",
        ].map((m) => this.view(m)));
        return {
            kWhPerEtt,
            ettPerCle,
            maxClePerCall,
            maxWindowSeconds,
            wattSecondsPerKWh,
            meterWindowFactType,
            ettMintPurpose,
            registrySerialFactType,
            groIssuePurpose,
            cleBindPurpose,
            cleMintReason,
        };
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
     * The PoV claim the application builds for a meter window. The reading is in the subject (the
     * attestors sign it) but not in the fact hash (a minted window cannot be claimed again with
     * another reading). Throws when no meter schema is configured.
     */
    async meterClaimFor(window, povHash) {
        const [appId, schemaId] = await Promise.all([this.appId(), this.view("meterSchemaId")]);
        if (schemaId === ethers_1.ethers.ZeroHash)
            throw new Error("EnergyApplication has no meter schema configured");
        return {
            appId,
            subject: (0, evidence_1.meterSubjectOf)(window.deviceId, window.windowStart, window.windowEnd, window.kWh),
            schemaId,
            povHash,
            factHash: (0, evidence_1.meterFactOf)(window.deviceId, window.windowStart, window.windowEnd),
        };
    }
    /** The PoV claim the application builds for a serial binding. Throws when no binding schema is configured. */
    async bindClaimFor(binding, povHash) {
        const [appId, schemaId] = await Promise.all([this.appId(), this.view("serialBindSchemaId")]);
        if (schemaId === ethers_1.ethers.ZeroHash)
            throw new Error("EnergyApplication has no serial-binding schema configured");
        return {
            appId,
            subject: (0, evidence_1.bindSubjectOf)(binding.tokenId, binding.registryId, binding.serial),
            schemaId,
            povHash,
            factHash: (0, evidence_1.serialKeyOf)(binding.registryId, binding.serial),
        };
    }
    /** The PoV claim the application builds for a carbon claim. Throws when no carbon schema is configured. */
    async carbonClaimFor(claim, povHash) {
        const [appId, schemaId] = await Promise.all([this.appId(), this.view("carbonSchemaId")]);
        if (schemaId === ethers_1.ethers.ZeroHash)
            throw new Error("EnergyApplication has no carbon schema configured");
        return {
            appId,
            subject: (0, evidence_1.carbonSubjectOf)(claim),
            schemaId,
            povHash,
            factHash: (0, evidence_1.serialKeyOf)(claim.registryId, claim.serial),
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
     * OPERATOR_ROLE: register a device and bind it, for good, to the producer that will receive
     * its ETT. `maxPowerWatts` is the plausibility bound (0 = none).
     */
    async registerDevice(deviceId, producer, metadataHash, maxPowerWatts = 0) {
        return this.send("registerDevice", deviceId, producer, metadataHash, maxPowerWatts);
    }
    /** OPERATOR_ROLE: activate or deactivate a device (an inactive device cannot mint). */
    async setDeviceActive(deviceId, active) {
        return this.send("setDeviceActive", deviceId, active);
    }
    /** OPERATOR_ROLE: change a device's maximum power (0 = no bound), for windows submitted from now on. */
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
     * reason and an explanation. Caller errors revert (an `EdmaRevertError`): unknown or inactive
     * device, a window that is empty, too long, not ended or overlapping a minted one, a reading
     * that is zero, not a multiple of 10 or above the device's capacity, a paused contract or gate.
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
    /** What `submitMeterWindow` would return right now, without sending a transaction. */
    async simulateMeterWindow(window, povHash, attestations, options = {}) {
        const prevEntryId = options.prevEntryId ?? (await this.findWindowHint(window.deviceId, window.windowStart));
        const r = await this.view("submitMeterWindow", window.deviceId, window.windowStart, window.windowEnd, window.kWh, prevEntryId, povHash, attestations);
        const outcome = Number(r.outcome);
        return { minted: r.minted, outcome, outcomeName: types_1.Outcome[outcome], entryId: r.entryId, prevEntryId };
    }
    // ─── Producer: CLE certificates ─────────────────────────────────────────────
    /**
     * Convert the caller's own ETT into CLE certificates: consumes exactly `100 × count` units and
     * mints `count` certificates (1 MWh each) to the caller. The programme type is a label
     * declared by the producer; it is not attested.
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
     * with the outcome and its reason); caller errors do.
     */
    async bindSerial(binding, povHash, attestations) {
        const tx = await this.send("bindSerial", binding.tokenId, binding.registryId, binding.serial, povHash, attestations);
        const bound = (0, decode_1.findEvent)(tx.events, "SerialBound", "EnergyApplication");
        if (bound) {
            return { ...tx, ...(0, decode_1.describeOutcome)(types_1.Outcome.PASS, "PASS"), bound: true, recordId: bound.args.recordId };
        }
        const rejected = (0, decode_1.findEvent)(tx.events, "SerialBindRejected", "EnergyApplication");
        if (!rejected) {
            throw new Error(`bindSerial: transaction ${tx.txHash} has neither SerialBound nor SerialBindRejected`);
        }
        return {
            ...tx,
            ...(0, decode_1.describeOutcome)(rejected.args.outcome, rejected.args.reason),
            bound: false,
            recordId: ethers_1.ethers.ZeroHash,
        };
    }
    // ─── Anyone: carbon claims ──────────────────────────────────────────────────
    /**
     * Verify a carbon claim and, on PASS, mint ONE GRO certificate carrying `tCO2Amount` whole
     * tonnes to the beneficiary — ONE transaction. A rejected claim does not revert.
     */
    async submitCarbonClaim(claim, povHash, attestations) {
        const tx = await this.send("submitCarbonClaim", claim.beneficiary, claim.tCO2Amount, claim.programmeType, claim.registryId, claim.serial, claim.projectId, claim.vintage, povHash, attestations);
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
    // ─── Certificate owner ──────────────────────────────────────────────────────
    /** Owner or approved: retire a certificate for good (it can no longer be transferred). */
    async retireCertificate(tokenId, retirementRef) {
        return (0, base_1.sendTx)(this.certificate, "EnergyCertificate", "retire", [tokenId, retirementRef], this.book);
    }
    /** Owner or approved: transfer a certificate (reverts for a retired one). */
    async transferCertificate(from, to, tokenId) {
        return (0, base_1.sendTx)(this.certificate, "EnergyCertificate", "transferFrom", [from, to, tokenId], this.book);
    }
    // ─── Internal ───────────────────────────────────────────────────────────────
    sendMeterWindow(window, prevEntryId, povHash, attestations) {
        return this.send("submitMeterWindow", window.deviceId, window.windowStart, window.windowEnd, window.kWh, prevEntryId, povHash, attestations);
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