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

import { ethers } from "ethers";
import { ContractClient, callView, contractOf, sendTx, type Runner } from "./base";
import {
  toCarbonIssue,
  toCertificate,
  toDevice,
  toLedgerConsumption,
  toLedgerEntry,
  toMeterWindow,
} from "./convert";
import { describeOutcome, findEvent, isRevert } from "./decode";
import { bindSubjectOf, carbonSubjectOf, meterFactOf, meterSubjectOf, serialKeyOf } from "./evidence";
import {
  Outcome,
  type Attestation,
  type BindSerialResult,
  type CarbonClaimInput,
  type CarbonClaimResult,
  type CarbonIssue,
  type Certificate,
  type CertificateFamily,
  type Claim,
  type Device,
  type Hex,
  type LedgerConsumption,
  type LedgerEntry,
  type MeterWindow,
  type MeterWindowInput,
  type MeterWindowResult,
  type MintCLEResult,
  type SerialBindingInput,
  type TxResult,
} from "./types";

/** Addresses of the energy stream (see `EnergyClient.connect` to discover them on-chain). */
export interface EnergyAddresses {
  /** EnergyApplication */
  application: Hex;
  /** PoVGate */
  gate: Hex;
  /** EnergyLedger */
  ledger: Hex;
  /** EnergyCertificate */
  certificate: Hex;
}

/** Constants of the energy application. */
export interface EnergyConstants {
  kWhPerEtt: bigint;
  ettPerCle: bigint;
  maxClePerCall: bigint;
  maxWindowSeconds: bigint;
  wattSecondsPerKWh: bigint;
  meterWindowFactType: Hex;
  ettMintPurpose: Hex;
  registrySerialFactType: Hex;
  groIssuePurpose: Hex;
  cleBindPurpose: Hex;
  cleMintReason: Hex;
}

/** The three PoV schemas the application currently uses; zero hash = not configured. */
export interface EnergySchemas {
  meter: Hex;
  carbon: Hex;
  serialBind: Hex;
}

/** ETT counters: per producer or for the whole ledger. */
export interface EttBalance {
  /** units held and not consumed */
  balance: bigint;
  minted: bigint;
  consumed: bigint;
}

export class EnergyClient extends ContractClient {
  readonly addresses: EnergyAddresses;
  readonly ledger: ethers.Contract;
  readonly certificate: ethers.Contract;
  readonly gate: ethers.Contract;

  private cachedAppId?: Hex;

  constructor(addresses: EnergyAddresses, runner: Runner) {
    super("EnergyApplication", addresses.application, runner);
    this.addresses = {
      application: this.address,
      gate: ethers.getAddress(addresses.gate),
      ledger: ethers.getAddress(addresses.ledger),
      certificate: ethers.getAddress(addresses.certificate),
    };
    this.gate = contractOf("PoVGate", this.addresses.gate, runner);
    this.ledger = contractOf("EnergyLedger", this.addresses.ledger, runner);
    this.certificate = contractOf("EnergyCertificate", this.addresses.certificate, runner);
    this.book[this.addresses.gate] = "PoVGate";
    this.book[this.addresses.ledger] = "EnergyLedger";
    this.book[this.addresses.certificate] = "EnergyCertificate";
  }

  /** Build a client from the EnergyApplication address alone; gate, ledger and certificate are read from it. */
  static async connect(applicationAddress: Hex, runner: Runner): Promise<EnergyClient> {
    const app = contractOf("EnergyApplication", applicationAddress, runner);
    const [gate, ledger, certificate] = await Promise.all([app.gate(), app.ledger(), app.certificate()]);
    return new EnergyClient({ application: applicationAddress, gate, ledger, certificate }, runner);
  }

  // ─── Reads: application ─────────────────────────────────────────────────────

  /** The PoV application id the energy application is a consumer of (cached). */
  async appId(): Promise<Hex> {
    if (this.cachedAppId === undefined) this.cachedAppId = (await this.view("appId")) as Hex;
    return this.cachedAppId;
  }

  async paused(): Promise<boolean> {
    return this.view("paused");
  }

  async schemas(): Promise<EnergySchemas> {
    const [meter, carbon, serialBind] = await Promise.all([
      this.view("meterSchemaId"),
      this.view("carbonSchemaId"),
      this.view("serialBindSchemaId"),
    ]);
    return { meter, carbon, serialBind };
  }

  async constants(): Promise<EnergyConstants> {
    const [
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
    ] = await Promise.all(
      [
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
      ].map((m) => this.view(m))
    );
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
  async getDevice(deviceId: Hex): Promise<Device> {
    return toDevice(await this.view("getDevice", deviceId));
  }

  async deviceCount(): Promise<bigint> {
    return this.view("deviceCount");
  }

  /** Device ids in registration order, 0-based. */
  async deviceIdAt(index: bigint | number): Promise<Hex> {
    return this.view("deviceIdAt", index);
  }

  /** Every device registered to a producer. */
  async devicesOf(producer: Hex): Promise<Hex[]> {
    const count = Number(await this.view("deviceCountOf", producer));
    return Promise.all(Array.from({ length: count }, (_, i) => this.view("deviceOfProducerAt", producer, i)));
  }

  /** The window of ledger entry `entryId` in the device's list; all zero if it is not a window of this device. */
  async getWindow(deviceId: Hex, entryId: bigint): Promise<MeterWindow> {
    return toMeterWindow(await this.view("getWindow", deviceId, entryId));
  }

  /**
   * The `prevEntryId` hint `submitMeterWindow` needs for a window starting at `windowStart`:
   * the entry of the device's minted window with the greatest start <= windowStart, or 0.
   * An eth_call: it walks the device's list from the latest window backwards.
   */
  async findWindowHint(deviceId: Hex, windowStart: number): Promise<bigint> {
    return this.view("findWindowHint", deviceId, windowStart);
  }

  /** The minted windows of a device in time order (walks the list from the earliest; one call per window). */
  async windowsOf(deviceId: Hex, limit = 1000): Promise<(MeterWindow & { entryId: bigint })[]> {
    const device = await this.getDevice(deviceId);
    const out: (MeterWindow & { entryId: bigint })[] = [];
    let entryId = device.firstEntryId;
    while (entryId !== 0n && out.length < limit) {
      const w = await this.getWindow(deviceId, entryId);
      out.push({ ...w, entryId });
      entryId = w.nextEntryId;
    }
    return out;
  }

  /** ETT units consumed by `mintCLE` so far; always 100 × the number of CLE certificates. */
  async ettConsumedForCLE(): Promise<bigint> {
    return this.view("ettConsumedForCLE");
  }

  /** Attested data of a GRO certificate; empty for a CLE or an unknown token. */
  async getCarbonIssue(tokenId: bigint): Promise<CarbonIssue> {
    return toCarbonIssue(await this.view("getCarbonIssue", tokenId));
  }

  // ─── Reads: ETT ledger ──────────────────────────────────────────────────────

  /** ETT units of a producer: held, ever minted, ever consumed. */
  async ettOf(producer: Hex): Promise<EttBalance> {
    const [balance, minted, consumed] = await Promise.all([
      this.readLedger("balanceOf", producer),
      this.readLedger("mintedOf", producer),
      this.readLedger("consumedOf", producer),
    ]);
    return { balance, minted, consumed };
  }

  /** ETT units of the whole ledger: in existence, ever minted, ever consumed. */
  async ettTotals(): Promise<EttBalance> {
    const [balance, minted, consumed] = await Promise.all([
      this.readLedger("totalAvailable"),
      this.readLedger("totalMinted"),
      this.readLedger("totalConsumed"),
    ]);
    return { balance, minted, consumed };
  }

  /** Ledger entry by id (1..entryCount); an unknown id returns an empty entry (id 0). */
  async getEntry(entryId: bigint): Promise<LedgerEntry> {
    return toLedgerEntry(await this.readLedger("getEntry", entryId));
  }

  async entryCount(): Promise<bigint> {
    return this.readLedger("entryCount");
  }

  /** Consumption by id; an unknown id returns an empty one (id 0). */
  async getConsumption(consumptionId: bigint): Promise<LedgerConsumption> {
    return toLedgerConsumption(await this.readLedger("getConsumption", consumptionId));
  }

  /** Entry id of a device's window, or 0 if that exact window was never minted. */
  async entryOfWindow(deviceId: Hex, windowStart: number, windowEnd: number): Promise<bigint> {
    return this.readLedger("entryOfWindow", deviceId, windowStart, windowEnd);
  }

  /** Entry id authorised by a PoV record, or 0. */
  async entryOfRecord(recordId: Hex): Promise<bigint> {
    return this.readLedger("entryOfRecord", recordId);
  }

  // ─── Reads: certificates ────────────────────────────────────────────────────

  /** Certificate data (reverts ERC721NonexistentToken for a token that does not exist). */
  async getCertificate(tokenId: bigint): Promise<Certificate> {
    return toCertificate(await this.readCertificate("getCertificate", tokenId));
  }

  async ownerOfCertificate(tokenId: bigint): Promise<Hex> {
    return this.readCertificate("ownerOf", tokenId);
  }

  async isRetired(tokenId: bigint): Promise<boolean> {
    return this.readCertificate("isRetired", tokenId);
  }

  /** True when a certificate (of either family, retired or not) holds this serial. */
  async serialUsed(registryId: Hex, serial: string): Promise<boolean> {
    return this.readCertificate("serialUsed", registryId, serial);
  }

  /** Token holding this serial, or 0. */
  async tokenOfSerial(registryId: Hex, serial: string): Promise<bigint> {
    return this.readCertificate("tokenOfSerial", registryId, serial);
  }

  /** Counters of the certificate contract, for one family. */
  async certificateTotals(
    family: CertificateFamily
  ): Promise<{ count: bigint; quantity: bigint; retiredCount: bigint; retiredQuantity: bigint }> {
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
  async meterClaimFor(window: MeterWindowInput, povHash: Hex): Promise<Claim> {
    const [appId, schemaId] = await Promise.all([this.appId(), this.view("meterSchemaId")]);
    if (schemaId === ethers.ZeroHash) throw new Error("EnergyApplication has no meter schema configured");
    return {
      appId,
      subject: meterSubjectOf(window.deviceId, window.windowStart, window.windowEnd, window.kWh),
      schemaId,
      povHash,
      factHash: meterFactOf(window.deviceId, window.windowStart, window.windowEnd),
    };
  }

  /** The PoV claim the application builds for a serial binding. Throws when no binding schema is configured. */
  async bindClaimFor(binding: SerialBindingInput, povHash: Hex): Promise<Claim> {
    const [appId, schemaId] = await Promise.all([this.appId(), this.view("serialBindSchemaId")]);
    if (schemaId === ethers.ZeroHash) throw new Error("EnergyApplication has no serial-binding schema configured");
    return {
      appId,
      subject: bindSubjectOf(binding.tokenId, binding.registryId, binding.serial),
      schemaId,
      povHash,
      factHash: serialKeyOf(binding.registryId, binding.serial),
    };
  }

  /** The PoV claim the application builds for a carbon claim. Throws when no carbon schema is configured. */
  async carbonClaimFor(claim: CarbonClaimInput, povHash: Hex): Promise<Claim> {
    const [appId, schemaId] = await Promise.all([this.appId(), this.view("carbonSchemaId")]);
    if (schemaId === ethers.ZeroHash) throw new Error("EnergyApplication has no carbon schema configured");
    return {
      appId,
      subject: carbonSubjectOf(claim),
      schemaId,
      povHash,
      factHash: serialKeyOf(claim.registryId, claim.serial),
    };
  }

  // ─── Admin and operator ─────────────────────────────────────────────────────

  /** Default admin: choose the PoV schema meter-window claims must satisfy. */
  async setMeterSchema(schemaId: Hex): Promise<TxResult> {
    return this.send("setMeterSchema", schemaId);
  }

  /** Default admin: choose the PoV schema carbon claims must satisfy. */
  async setCarbonSchema(schemaId: Hex): Promise<TxResult> {
    return this.send("setCarbonSchema", schemaId);
  }

  /** Default admin: choose the PoV schema serial-binding claims must satisfy. */
  async setSerialBindSchema(schemaId: Hex): Promise<TxResult> {
    return this.send("setSerialBindSchema", schemaId);
  }

  /** PAUSER_ROLE: stop submitMeterWindow, mintCLE, bindSerial and submitCarbonClaim. */
  async pause(): Promise<TxResult> {
    return this.send("pause");
  }

  /** Default admin only: resume. */
  async unpause(): Promise<TxResult> {
    return this.send("unpause");
  }

  /**
   * OPERATOR_ROLE: register a device and bind it, for good, to the producer that will receive
   * its ETT. `maxPowerWatts` is the plausibility bound (0 = none).
   */
  async registerDevice(deviceId: Hex, producer: Hex, metadataHash: Hex, maxPowerWatts = 0): Promise<TxResult> {
    return this.send("registerDevice", deviceId, producer, metadataHash, maxPowerWatts);
  }

  /** OPERATOR_ROLE: activate or deactivate a device (an inactive device cannot mint). */
  async setDeviceActive(deviceId: Hex, active: boolean): Promise<TxResult> {
    return this.send("setDeviceActive", deviceId, active);
  }

  /** OPERATOR_ROLE: change a device's maximum power (0 = no bound), for windows submitted from now on. */
  async setDeviceMaxPower(deviceId: Hex, maxPowerWatts: number): Promise<TxResult> {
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
  async submitMeterWindow(
    window: MeterWindowInput,
    povHash: Hex,
    attestations: Attestation[],
    options: { prevEntryId?: bigint } = {}
  ): Promise<MeterWindowResult> {
    const given = options.prevEntryId !== undefined;
    let prevEntryId = given ? options.prevEntryId! : await this.findWindowHint(window.deviceId, window.windowStart);
    let tx: TxResult;
    try {
      tx = await this.sendMeterWindow(window, prevEntryId, povHash, attestations);
    } catch (error) {
      if (given || !isRevert(error, "InvalidWindowHint")) throw error;
      prevEntryId = await this.findWindowHint(window.deviceId, window.windowStart);
      tx = await this.sendMeterWindow(window, prevEntryId, povHash, attestations);
    }
    const minted = findEvent(tx.events, "MeterWindowMinted", "EnergyApplication");
    if (minted) {
      return {
        ...tx,
        ...describeOutcome(Outcome.PASS, "PASS"),
        minted: true,
        entryId: minted.args.entryId as bigint,
        units: minted.args.units as bigint,
        recordId: minted.args.recordId as Hex,
        prevEntryId,
      };
    }
    const rejected = findEvent(tx.events, "MeterWindowRejected", "EnergyApplication");
    if (!rejected) {
      throw new Error(`submitMeterWindow: transaction ${tx.txHash} has neither MeterWindowMinted nor MeterWindowRejected`);
    }
    return {
      ...tx,
      ...describeOutcome(rejected.args.outcome as bigint, rejected.args.reason as string),
      minted: false,
      entryId: 0n,
      units: 0n,
      recordId: ethers.ZeroHash,
      prevEntryId,
    };
  }

  /** What `submitMeterWindow` would return right now, without sending a transaction. */
  async simulateMeterWindow(
    window: MeterWindowInput,
    povHash: Hex,
    attestations: Attestation[],
    options: { prevEntryId?: bigint } = {}
  ): Promise<{ minted: boolean; outcome: Outcome; outcomeName: string; entryId: bigint; prevEntryId: bigint }> {
    const prevEntryId = options.prevEntryId ?? (await this.findWindowHint(window.deviceId, window.windowStart));
    const r = await this.view(
      "submitMeterWindow",
      window.deviceId,
      window.windowStart,
      window.windowEnd,
      window.kWh,
      prevEntryId,
      povHash,
      attestations
    );
    const outcome = Number(r.outcome) as Outcome;
    return { minted: r.minted, outcome, outcomeName: Outcome[outcome], entryId: r.entryId, prevEntryId };
  }

  // ─── Producer: CLE certificates ─────────────────────────────────────────────

  /**
   * Convert the caller's own ETT into CLE certificates: consumes exactly `100 × count` units and
   * mints `count` certificates (1 MWh each) to the caller. The programme type is a label
   * declared by the producer; it is not attested.
   */
  async mintCLE(count: bigint | number, programmeType: Hex = ethers.ZeroHash): Promise<MintCLEResult> {
    const tx = await this.send("mintCLE", count, programmeType);
    const e = findEvent(tx.events, "CLEMinted", "EnergyApplication");
    if (!e) throw new Error(`mintCLE: transaction ${tx.txHash} has no CLEMinted event`);
    const firstTokenId = e.args.firstTokenId as bigint;
    const minted = e.args.count as bigint;
    return {
      ...tx,
      firstTokenId,
      count: minted,
      tokenIds: Array.from({ length: Number(minted) }, (_, i) => firstTokenId + BigInt(i)),
      consumptionId: e.args.consumptionId as bigint,
      unitsConsumed: e.args.unitsConsumed as bigint,
    };
  }

  /**
   * Verify that a registry serial belongs to an existing CLE certificate and, on PASS, attach
   * it — ONE transaction. Anyone may submit. A rejected claim does not revert (`bound: false`
   * with the outcome and its reason); caller errors do.
   */
  async bindSerial(binding: SerialBindingInput, povHash: Hex, attestations: Attestation[]): Promise<BindSerialResult> {
    const tx = await this.send("bindSerial", binding.tokenId, binding.registryId, binding.serial, povHash, attestations);
    const bound = findEvent(tx.events, "SerialBound", "EnergyApplication");
    if (bound) {
      return { ...tx, ...describeOutcome(Outcome.PASS, "PASS"), bound: true, recordId: bound.args.recordId as Hex };
    }
    const rejected = findEvent(tx.events, "SerialBindRejected", "EnergyApplication");
    if (!rejected) {
      throw new Error(`bindSerial: transaction ${tx.txHash} has neither SerialBound nor SerialBindRejected`);
    }
    return {
      ...tx,
      ...describeOutcome(rejected.args.outcome as bigint, rejected.args.reason as string),
      bound: false,
      recordId: ethers.ZeroHash,
    };
  }

  // ─── Anyone: carbon claims ──────────────────────────────────────────────────

  /**
   * Verify a carbon claim and, on PASS, mint ONE GRO certificate carrying `tCO2Amount` whole
   * tonnes to the beneficiary — ONE transaction. A rejected claim does not revert.
   */
  async submitCarbonClaim(
    claim: CarbonClaimInput,
    povHash: Hex,
    attestations: Attestation[]
  ): Promise<CarbonClaimResult> {
    const tx = await this.send(
      "submitCarbonClaim",
      claim.beneficiary,
      claim.tCO2Amount,
      claim.programmeType,
      claim.registryId,
      claim.serial,
      claim.projectId,
      claim.vintage,
      povHash,
      attestations
    );
    const issued = findEvent(tx.events, "CarbonCertificateIssued", "EnergyApplication");
    if (issued) {
      return {
        ...tx,
        ...describeOutcome(Outcome.PASS, "PASS"),
        issued: true,
        tokenId: issued.args.tokenId as bigint,
        recordId: issued.args.recordId as Hex,
      };
    }
    const rejected = findEvent(tx.events, "CarbonClaimRejected", "EnergyApplication");
    if (!rejected) {
      throw new Error(`submitCarbonClaim: transaction ${tx.txHash} has neither CarbonCertificateIssued nor CarbonClaimRejected`);
    }
    return {
      ...tx,
      ...describeOutcome(rejected.args.outcome as bigint, rejected.args.reason as string),
      issued: false,
      tokenId: 0n,
      recordId: ethers.ZeroHash,
    };
  }

  // ─── Certificate owner ──────────────────────────────────────────────────────

  /** Owner or approved: retire a certificate for good (it can no longer be transferred). */
  async retireCertificate(tokenId: bigint, retirementRef: Hex): Promise<TxResult> {
    return sendTx(this.certificate, "EnergyCertificate", "retire", [tokenId, retirementRef], this.book);
  }

  /** Owner or approved: transfer a certificate (reverts for a retired one). */
  async transferCertificate(from: Hex, to: Hex, tokenId: bigint): Promise<TxResult> {
    return sendTx(this.certificate, "EnergyCertificate", "transferFrom", [from, to, tokenId], this.book);
  }

  // ─── Internal ───────────────────────────────────────────────────────────────

  private sendMeterWindow(
    window: MeterWindowInput,
    prevEntryId: bigint,
    povHash: Hex,
    attestations: Attestation[]
  ): Promise<TxResult> {
    return this.send(
      "submitMeterWindow",
      window.deviceId,
      window.windowStart,
      window.windowEnd,
      window.kWh,
      prevEntryId,
      povHash,
      attestations
    );
  }

  private readLedger(method: string, ...args: unknown[]): Promise<any> {
    return callView(this.ledger, "EnergyLedger", method, args);
  }

  private readCertificate(method: string, ...args: unknown[]): Promise<any> {
    return callView(this.certificate, "EnergyCertificate", method, args);
  }
}
