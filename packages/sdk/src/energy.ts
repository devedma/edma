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
import type { DeploymentFile } from "./types";
import { deploymentAddress } from "./deployment";
import {
  toCarbonIssue,
  toCertificate,
  toDevice,
  toLedgerConsumption,
  toLedgerEntry,
  toMeterWindow,
} from "./convert";
import { describeOutcome, findEvent, isRevert } from "./decode";
import {
  assertCanonicalSerial,
  bindSubjectOf,
  canonicalSerial,
  carbonSubjectOf,
  meterFactOf,
  meterSubjectOf,
  serialKeyOf,
  fitsSerialFormat,
  SerialNotCanonicalError,
} from "./evidence";
import { simulateVerifyAs } from "./gate";
import { RoleAdmin } from "./roles";
import { AttestorSigner, isSignedFor } from "./signer";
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
  type DeviceInput,
  type Hex,
  type LedgerConsumption,
  type LedgerEntry,
  type MeterWindow,
  type MeterWindowInput,
  type MeterWindowResult,
  type MintCLEResult,
  type SerialBindingInput,
  type SimulatedVerdict,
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
  /** how far in the future a device's validFrom may lie at registration, seconds (1 day) */
  maxValidFromLead: bigint;
  /** longest serial the certificate contract stores, bytes (128) */
  maxSerialLength: bigint;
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

/** Options of the calls that take a registry serial. */
export interface SerialOptions {
  /**
   * Send the serial exactly as given, without the client-side check that it is canonical. The
   * chain then decides (it reverts `SerialNotCanonical`, `EmptySerial` or `SerialTooLong`).
   * Default false: a serial the chain would refuse is refused here, before anything is sent.
   */
  skipSerialCheck?: boolean;
}

/** What `EnergyClient.simulateMeterWindow` returns. */
export interface SimulatedMeterWindow extends SimulatedVerdict {
  minted: boolean;
  /** the ledger entry the window would get; 0 when not minted */
  entryId: bigint;
  /** the hint the simulation was made with */
  prevEntryId: bigint;
}

/** What `EnergyClient.simulateBindSerial` returns. */
export interface SimulatedBindSerial extends SimulatedVerdict {
  bound: boolean;
}

/** What `EnergyClient.simulateCarbonClaim` returns. */
export interface SimulatedCarbonClaim extends SimulatedVerdict {
  issued: boolean;
  /** the token the GRO certificate would get; 0 when not issued */
  tokenId: bigint;
}

export class EnergyClient extends ContractClient {
  /** Roles of EnergyApplication: DEFAULT_ADMIN_ROLE, OPERATOR_ROLE, PAUSER_ROLE. */
  readonly roles: RoleAdmin;
  readonly addresses: EnergyAddresses;
  readonly ledger: ethers.Contract;
  readonly certificate: ethers.Contract;
  readonly gate: ethers.Contract;

  private cachedAppId?: Hex;
  private cachedMaxSerialLength?: number;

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
    this.roles = new RoleAdmin("EnergyApplication", this.address, runner);
  }

  /**
   * From the address file: `contracts.EnergyApplication`, `contracts.PoVGate`,
   * `contracts.EnergyLedger`, `contracts.EnergyCertificate`. A missing key throws a
   * `DeploymentKeyError` naming it.
   */
  static fromDeployment(deployment: DeploymentFile, runner: Runner): EnergyClient {
    return new EnergyClient(
      {
        application: deploymentAddress(deployment, ["contracts.EnergyApplication"], "the energy application"),
        gate: deploymentAddress(deployment, ["contracts.PoVGate"], "the PoV gate"),
        ledger: deploymentAddress(deployment, ["contracts.EnergyLedger"], "the energy ledger"),
        certificate: deploymentAddress(deployment, ["contracts.EnergyCertificate"], "the energy certificate"),
      },
      runner
    );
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
      maxValidFromLead,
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
        "MAX_VALID_FROM_LEAD",
        "WATT_SECONDS_PER_KWH",
        "METER_WINDOW_FACT_TYPE",
        "ETT_MINT_PURPOSE",
        "REGISTRY_SERIAL_FACT_TYPE",
        "GRO_ISSUE_PURPOSE",
        "CLE_BIND_PURPOSE",
        "CLE_MINT_REASON",
      ].map((m) => this.view(m))
    );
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
  async maxSerialLength(): Promise<number> {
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
  async registryFormat(registryId: Hex, blockTag?: number): Promise<number> {
    return Number(await this.view("registryFormat", registryId, ...(blockTag === undefined ? [] : [{ blockTag }])));
  }

  /**
   * Admin: give a registry a fixed serial format, before its first serial (`RegistryFormatLocked`
   * after). At most 64 fields, the most a serial of 128 bytes can have (`RegistryFormatUnsatisfiable`
   * above). Emits RegistryFormatSet.
   */
  async setRegistryFormat(registryId: Hex, fieldCount: number): Promise<TxResult> {
    return this.send("setRegistryFormat", registryId, fieldCount);
  }

  /**
   * The client-side serial check (unless `skipSerialCheck`): canonical, not too long, fits the
   * registry's format. Returns the registry's format (read in any case: the fact hash needs it).
   */
  private async checkSerial(registryId: Hex, serial: string, options: SerialOptions & { blockTag?: number }): Promise<number> {
    const format = await this.registryFormat(registryId, options.blockTag);
    if (!options.skipSerialCheck) {
      assertCanonicalSerial(serial, await this.maxSerialLength());
      if (!fitsSerialFormat(serial, format)) {
        throw new SerialNotCanonicalError(
          serial,
          "SerialFormatMismatch",
          `"${serial}" does not fit the format of its registry (${format === 1 ? "no hyphen allowed" : `exactly ${format} fields, ${format - 1} hyphens`})`
        );
      }
    }
    return format;
  }

  async registryAllowed(registryId: Hex): Promise<boolean> {
    return this.view("registryAllowed", registryId);
  }

  /**
   * Whether a CLE may be labelled with this programme type in `mintCLE`. The zero hash
   * ("unlabelled") is always accepted by `mintCLE` and reads false here.
   */
  async energyProgrammeAllowed(programmeType: Hex): Promise<boolean> {
    return this.view("energyProgrammeAllowed", programmeType);
  }

  /** The device that carries, or last carried, this metadata hash (device file); zero hash if none. */
  async deviceOfMetadata(metadataHash: Hex): Promise<Hex> {
    return this.view("deviceOfMetadata", metadataHash);
  }

  /**
   * The consumer every attestation for an energy claim must be signed for: this
   * EnergyApplication contract (it is the one that calls `PoVGate.verify`).
   */
  get consumer(): Hex {
    return this.address;
  }

  /**
   * An attestation signer for claims of THIS EnergyApplication: bound to the gate, the runner's
   * chain and this contract as consumer.
   */
  async attestorSigner(signer: ethers.Signer): Promise<AttestorSigner> {
    return new AttestorSigner(signer, await this.chainId(), this.addresses.gate, this.address);
  }

  /**
   * For each attestation, whether its signature recovers to its `attestor` for this claim AND
   * this EnergyApplication as consumer (the gate's check 3a, done locally).
   */
  async checkSignatures(claim: Claim, attestations: readonly Attestation[]): Promise<boolean[]> {
    const chainId = await this.chainId();
    return attestations.map((a) => isSignedFor(chainId, this.addresses.gate, claim, this.address, a));
  }

  /**
   * A registry serial in the one spelling the chain accepts, bounded by the certificate
   * contract's own length limit. See `canonicalSerial` of evidence.ts for the rule.
   */
  async canonicalSerial(raw: string): Promise<string> {
    return canonicalSerial(raw, await this.maxSerialLength());
  }

  /** `EnergyCertificate.isCanonicalSerial` as the chain computes it (it ignores the length limit). */
  async isCanonicalSerialOnChain(serial: string): Promise<boolean> {
    return this.readCertificate("isCanonicalSerial", serial);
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
   * The PoV claim the application builds for a meter window. The reading and the producer the
   * device is registered to (read from the chain) are in the subject, so the attestors sign who
   * receives the units and how many; neither is in the fact hash (a minted window cannot be
   * claimed again with another reading). Throws for an unknown device and when no meter schema
   * is configured.
   */
  async meterClaimFor(window: MeterWindowInput, povHash: Hex, at: { blockTag?: number } = {}): Promise<Claim> {
    const [appId, schemaId, device] = await Promise.all([
      this.appId(),
      this.view("meterSchemaId", at),
      this.view("getDevice", window.deviceId, at),
    ]);
    if (schemaId === ethers.ZeroHash) throw new Error("EnergyApplication has no meter schema configured");
    if (device.producer === ethers.ZeroAddress) throw new Error(`device ${window.deviceId} is not registered`);
    return {
      appId,
      subject: meterSubjectOf(window.deviceId, device.producer, window.windowStart, window.windowEnd, window.kWh),
      schemaId,
      povHash,
      factHash: meterFactOf(window.deviceId, window.windowStart, window.windowEnd),
    };
  }

  /**
   * The PoV claim the application builds for a serial binding. The programme type the
   * certificate is labelled with (read from the certificate contract, never supplied by the
   * submitter) is in the subject, so the registry attestor confirms the label. Throws when the
   * serial is not canonical, the token does not exist (the certificate contract's revert) or no
   * binding schema is configured.
   */
  async bindClaimFor(
    binding: SerialBindingInput,
    povHash: Hex,
    options: SerialOptions & { blockTag?: number } = {}
  ): Promise<Claim> {
    const format = await this.checkSerial(binding.registryId, binding.serial, options);
    const at = options.blockTag === undefined ? {} : { blockTag: options.blockTag };
    const [appId, schemaId] = await Promise.all([this.appId(), this.view("serialBindSchemaId", at)]);
    if (schemaId === ethers.ZeroHash) throw new Error("EnergyApplication has no serial-binding schema configured");
    const certificate = await this.readCertificate("getCertificate", binding.tokenId, at);
    return {
      appId,
      subject: bindSubjectOf(binding.tokenId, binding.registryId, binding.serial, certificate.programmeType),
      schemaId,
      povHash,
      factHash: serialKeyOf(binding.registryId, binding.serial, format),
    };
  }

  /**
   * The PoV claim the application builds for a carbon claim. Throws when the serial is not
   * canonical or no carbon schema is configured.
   */
  async carbonClaimFor(
    claim: CarbonClaimInput,
    povHash: Hex,
    options: SerialOptions & { blockTag?: number } = {}
  ): Promise<Claim> {
    const format = await this.checkSerial(claim.registryId, claim.serial, options);
    const at = options.blockTag === undefined ? {} : { blockTag: options.blockTag };
    const [appId, schemaId] = await Promise.all([this.appId(), this.view("carbonSchemaId", at)]);
    if (schemaId === ethers.ZeroHash) throw new Error("EnergyApplication has no carbon schema configured");
    return {
      appId,
      subject: carbonSubjectOf(claim),
      schemaId,
      povHash,
      factHash: serialKeyOf(claim.registryId, claim.serial, format),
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
   * Default admin: put a registry id on, or take it off, the list of registries whose serials
   * are accepted by `submitCarbonClaim` and `bindSerial` (else they revert `RegistryNotAllowed`).
   * One registry must have ONE id. Certificates that already carry a serial keep it.
   */
  async setRegistryAllowed(registryId: Hex, allowed: boolean): Promise<TxResult> {
    return this.send("setRegistryAllowed", registryId, allowed);
  }

  /**
   * Default admin: put a programme type on, or take it off, the list of ENERGY programmes a CLE
   * may be labelled with in `mintCLE` (else a non-zero label reverts `ProgrammeNotAllowed`).
   * Energy-attribute programmes only (REC, GO, I-REC…), never a carbon programme.
   */
  async setEnergyProgramme(programmeType: Hex, allowed: boolean): Promise<TxResult> {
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
  async registerDevice(device: DeviceInput): Promise<TxResult> {
    return this.send(
      "registerDevice",
      device.deviceId,
      device.producer,
      device.metadataHash,
      device.maxPowerWatts,
      device.validFrom,
      device.replaces ?? ethers.ZeroHash
    );
  }

  /**
   * OPERATOR_ROLE: take a device out of service FOR GOOD: no window ending after `validUntil`
   * will ever be minted for it (windows inside its validity interval can still be submitted).
   * `validUntil` must lie between max(validFrom, end of the latest minted window) and
   * max(block time, validFrom). There is no way back and no temporary switch-off: to pause a
   * device, retire it and register its successor with `replaces`.
   */
  async retireDevice(deviceId: Hex, validUntil: number): Promise<TxResult> {
    return this.send("retireDevice", deviceId, validUntil);
  }

  /**
   * OPERATOR_ROLE: change a device's maximum power (non-zero), for windows submitted from now
   * on. Reverts for a retired device.
   */
  async setDeviceMaxPower(deviceId: Hex, maxPowerWatts: bigint | number): Promise<TxResult> {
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

  /**
   * What `submitMeterWindow` would return right now, without sending a transaction — the
   * outcome AND its E_* reason. The reason is derived at the same block the way the contract
   * derives it: the exact window of an existing ledger entry → E_WINDOW_ALREADY_MINTED (the
   * application answers itself); otherwise the claim the application would build is sent to
   * `PoVGate.verify` in an `eth_call` made AS the EnergyApplication contract, which returns the
   * gate's full result. Caller errors revert exactly as the submission would.
   */
  async simulateMeterWindow(
    window: MeterWindowInput,
    povHash: Hex,
    attestations: Attestation[],
    options: { prevEntryId?: bigint; blockTag?: number } = {}
  ): Promise<SimulatedMeterWindow> {
    const blockNumber = options.blockTag ?? (await this.currentBlock());
    const at = { blockTag: blockNumber };
    const prevEntryId =
      options.prevEntryId ?? ((await this.view("findWindowHint", window.deviceId, window.windowStart, at)) as bigint);
    const r = await this.view(
      "submitMeterWindow",
      window.deviceId,
      window.windowStart,
      window.windowEnd,
      window.kWh,
      prevEntryId,
      povHash,
      attestations,
      at
    );
    if (r.minted) {
      return {
        ...describeOutcome(Outcome.PASS, "PASS"),
        reasonFrom: "gate",
        blockNumber,
        minted: true,
        entryId: r.entryId,
        prevEntryId,
      };
    }
    const outcome = Number(r.outcome) as Outcome;
    const existing: bigint = await this.readLedger(
      "entryOfWindow",
      window.deviceId,
      window.windowStart,
      window.windowEnd,
      at
    );
    let verdict: { reason: string; reasonFrom: "application" | "gate" };
    if (outcome === Outcome.FAIL_DUPLICATE && existing !== 0n) {
      verdict = { reason: "E_WINDOW_ALREADY_MINTED", reasonFrom: "application" };
    } else {
      const claim = await this.meterClaimFor(window, povHash, at);
      verdict = await this.gateReason("simulateMeterWindow", claim, attestations, outcome, blockNumber);
    }
    return {
      ...describeOutcome(outcome, verdict.reason),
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
   * with the outcome and its reason; attestations made for another programme type than the
   * certificate's label give FAIL_SIG); caller errors do.
   *
   * The serial must be canonical (`canonicalSerial`): a serial the chain would refuse is
   * refused HERE, with a `SerialNotCanonicalError`, before anything is sent, unless
   * `skipSerialCheck` is set (then the chain reverts `SerialNotCanonical`).
   */
  async bindSerial(
    binding: SerialBindingInput,
    povHash: Hex,
    attestations: Attestation[],
    options: SerialOptions = {}
  ): Promise<BindSerialResult> {
    await this.checkSerial(binding.registryId, binding.serial, options);
    const tx = await this.send("bindSerial", binding.tokenId, binding.registryId, binding.serial, povHash, attestations);
    const bound = findEvent(tx.events, "CLESerialBound", "EnergyApplication");
    if (bound) {
      return {
        ...tx,
        ...describeOutcome(Outcome.PASS, "PASS"),
        bound: true,
        recordId: bound.args.recordId as Hex,
        programmeType: bound.args.programmeType as Hex,
      };
    }
    const rejected = findEvent(tx.events, "SerialBindRejected", "EnergyApplication");
    if (!rejected) {
      throw new Error(`bindSerial: transaction ${tx.txHash} has neither CLESerialBound nor SerialBindRejected`);
    }
    return {
      ...tx,
      ...describeOutcome(rejected.args.outcome as bigint, rejected.args.reason as string),
      bound: false,
      recordId: ethers.ZeroHash,
      programmeType: ethers.ZeroHash,
    };
  }

  /** What `bindSerial` would return right now, without sending a transaction, with the E_* reason. */
  async simulateBindSerial(
    binding: SerialBindingInput,
    povHash: Hex,
    attestations: Attestation[],
    options: SerialOptions & { blockTag?: number } = {}
  ): Promise<SimulatedBindSerial> {
    await this.checkSerial(binding.registryId, binding.serial, options);
    const blockNumber = options.blockTag ?? (await this.currentBlock());
    const at = { blockTag: blockNumber };
    const r = await this.view("bindSerial", binding.tokenId, binding.registryId, binding.serial, povHash, attestations, at);
    if (r.bound) {
      return { ...describeOutcome(Outcome.PASS, "PASS"), reasonFrom: "gate", blockNumber, bound: true };
    }
    const outcome = Number(r.outcome) as Outcome;
    const claim = await this.bindClaimFor(binding, povHash, { skipSerialCheck: true, blockTag: blockNumber });
    const verdict = await this.gateReason("simulateBindSerial", claim, attestations, outcome, blockNumber);
    return { ...describeOutcome(outcome, verdict.reason), reasonFrom: verdict.reasonFrom, blockNumber, bound: false };
  }

  // ─── Anyone: carbon claims ──────────────────────────────────────────────────

  /**
   * Verify a carbon claim and, on PASS, mint ONE GRO certificate carrying `tCO2Amount` whole
   * tonnes to the beneficiary — ONE transaction. A rejected claim does not revert. The registry
   * id must be on the admin's allow-list (`RegistryNotAllowed`) and the serial canonical: as in
   * `bindSerial`, a non-canonical serial is refused here before anything is sent unless
   * `skipSerialCheck` is set.
   */
  async submitCarbonClaim(
    claim: CarbonClaimInput,
    povHash: Hex,
    attestations: Attestation[],
    options: SerialOptions = {}
  ): Promise<CarbonClaimResult> {
    await this.checkSerial(claim.registryId, claim.serial, options);
    const tx = await this.send("submitCarbonClaim", ...this.carbonArgs(claim), povHash, attestations);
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

  /** What `submitCarbonClaim` would return right now, without sending a transaction, with the E_* reason. */
  async simulateCarbonClaim(
    claim: CarbonClaimInput,
    povHash: Hex,
    attestations: Attestation[],
    options: SerialOptions & { blockTag?: number } = {}
  ): Promise<SimulatedCarbonClaim> {
    await this.checkSerial(claim.registryId, claim.serial, options);
    const blockNumber = options.blockTag ?? (await this.currentBlock());
    const at = { blockTag: blockNumber };
    const r = await this.view("submitCarbonClaim", ...this.carbonArgs(claim), povHash, attestations, at);
    if (r.issued) {
      return {
        ...describeOutcome(Outcome.PASS, "PASS"),
        reasonFrom: "gate",
        blockNumber,
        issued: true,
        tokenId: r.tokenId,
      };
    }
    const outcome = Number(r.outcome) as Outcome;
    const povClaim = await this.carbonClaimFor(claim, povHash, { skipSerialCheck: true, blockTag: blockNumber });
    const verdict = await this.gateReason("simulateCarbonClaim", povClaim, attestations, outcome, blockNumber);
    return {
      ...describeOutcome(outcome, verdict.reason),
      reasonFrom: verdict.reasonFrom,
      blockNumber,
      issued: false,
      tokenId: 0n,
    };
  }

  // ─── Certificate owner ──────────────────────────────────────────────────────

  /** Owner or approved: retire a certificate for good (it can no longer be transferred). */
  async retireCertificate(tokenId: bigint, retirementRef: Hex): Promise<TxResult> {
    return sendTx(this.certificate, "EnergyCertificate", "retire", [tokenId, retirementRef], this.book, this.writeState);
  }

  /** Owner or approved: transfer a certificate (reverts for a retired one). */
  async transferCertificate(from: Hex, to: Hex, tokenId: bigint): Promise<TxResult> {
    return sendTx(this.certificate, "EnergyCertificate", "transferFrom", [from, to, tokenId], this.book, this.writeState);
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

  private carbonArgs(claim: CarbonClaimInput): unknown[] {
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

  private async currentBlock(): Promise<number> {
    const provider = this.runner.provider;
    if (!provider) throw new Error("the runner has no provider");
    return provider.getBlockNumber();
  }

  /**
   * The gate's reason for a rejection the application reported: `PoVGate.verify` simulated as
   * this application, at `blockNumber`. The two outcomes must agree.
   */
  private async gateReason(
    where: string,
    claim: Claim,
    attestations: Attestation[],
    outcome: Outcome,
    blockNumber: number
  ): Promise<{ reason: string; reasonFrom: "gate" }> {
    const verdict = await simulateVerifyAs(this.gate, this.address, claim, attestations, blockNumber);
    if (verdict.outcome !== outcome) {
      throw new Error(
        `${where}: the application answered ${Outcome[outcome]} but the gate answered ${verdict.outcomeName} ` +
          `[${verdict.reason}] at block ${blockNumber}`
      );
    }
    return { reason: verdict.reason, reasonFrom: "gate" };
  }

  private readLedger(method: string, ...args: unknown[]): Promise<any> {
    return callView(this.ledger, "EnergyLedger", method, args);
  }

  private readCertificate(method: string, ...args: unknown[]): Promise<any> {
    return callView(this.certificate, "EnergyCertificate", method, args);
  }
}
