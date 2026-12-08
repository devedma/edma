// ── Struct conversion ──────────────────────────────────────────────────────────
// ethers returns Solidity structs as `Result` objects. These functions turn them into the plain
// objects of types.ts: uint256 stays bigint; timestamps, enums and uint16/uint32 become number.

import type {
  Allocation,
  AttestorInfo,
  Buyback,
  CarbonIssue,
  Certificate,
  Device,
  FeeConfig,
  LedgerConsumption,
  LedgerEntry,
  Lock,
  MarketMilestone,
  MarketOrder,
  MeterWindow,
  Milestone,
  Order,
  Receipt,
  Record,
  Redemption,
  Schema,
} from "./types";

export function toRecord(r: any): Record {
  return {
    recordId: r.recordId,
    appId: r.appId,
    subject: r.subject,
    schemaId: r.schemaId,
    povHash: r.povHash,
    factHash: r.factHash,
    uniquenessKey: r.uniquenessKey,
    attestorsHash: r.attestorsHash,
    consumer: r.consumer,
    verifiedAt: Number(r.verifiedAt),
    status: Number(r.status),
  };
}

export function toSchema(r: any): Schema {
  return {
    requiredRoles: Array.from(r.requiredRoles as string[]),
    minAttestations: Number(r.minAttestations),
    maxAgeSeconds: Number(r.maxAgeSeconds),
    factType: r.factType,
    purpose: r.purpose,
    globalFact: r.globalFact,
    active: r.active,
  };
}

export function toAttestorInfo(r: any): AttestorInfo {
  return {
    orgId: r.orgId,
    status: Number(r.status),
    networkSuspended: r.networkSuspended,
    admittedAt: Number(r.admittedAt),
    passCount: r.passCount,
    failCount: r.failCount,
    reversalCount: r.reversalCount,
  };
}

export function toOrder(r: any): Order {
  return {
    supplier: r.supplier,
    corridorId: r.corridorId,
    totalValue: r.totalValue,
    status: Number(r.status),
    feesCharged: r.feesCharged,
    milestoneCount: Number(r.milestoneCount),
    openCount: Number(r.openCount),
    paymentRef: r.paymentRef,
  };
}

export function toMilestone(r: any): Milestone {
  return {
    weightBps: Number(r.weightBps),
    schemaId: r.schemaId,
    status: Number(r.status),
    frozen: r.frozen,
    amount: r.amount,
    recordId: r.recordId,
    receiptId: r.receiptId,
  };
}

export function toMarketOrder(r: any): MarketOrder {
  return {
    clientOrg: r.clientOrg,
    arbiterOrg: r.arbiterOrg,
    maxAdvanceBps: Number(r.maxAdvanceBps),
    transferFeeBps: Number(r.transferFeeBps),
    transferFeeCapBps: Number(r.transferFeeCapBps),
    transferFeesCharged: r.transferFeesCharged,
  };
}

export function toMarketMilestone(r: any): MarketMilestone {
  return {
    independentOrg: r.independentOrg,
    allocatedLive: r.allocatedLive,
    allocationCount: Number(r.allocationCount),
    transferFee: r.transferFee,
  };
}

export function toAllocation(r: any, index: number): Allocation {
  return { index, subSupplier: r.subSupplier, status: Number(r.status), amount: r.amount };
}

export function toReceipt(r: any): Receipt {
  return {
    receiptId: r.receiptId,
    recordId: r.recordId,
    orderId: r.orderId,
    milestoneId: r.milestoneId,
    corridorId: r.corridorId,
    povHash: r.povHash,
    supplier: r.supplier,
    trancheGross: r.trancheGross,
    fee: r.fee,
    treasuryAmount: r.treasuryAmount,
    burnReserveAmount: r.burnReserveAmount,
    netToSupplier: r.netToSupplier,
    settledAt: Number(r.settledAt),
  };
}

export function toLock(r: any): Lock {
  return { controller: r.controller, holder: r.holder, amount: r.amount, state: Number(r.state) };
}

export function toRedemption(r: any): Redemption {
  return { holder: r.holder, amount: r.amount, payoutRef: r.payoutRef, state: Number(r.state), fee: r.fee };
}

export function toFeeConfig(r: any): FeeConfig {
  return { rateBps: Number(r.rateBps), cumulativeCapBps: Number(r.cumulativeCapBps), active: r.active };
}

export function toBuyback(r: any): Buyback {
  return {
    state: Number(r.state),
    to: r.to,
    openedAt: Number(r.openedAt),
    dueAt: Number(r.dueAt),
    resolvedAt: Number(r.resolvedAt),
    edsdAmount: r.edsdAmount,
    edmBought: r.edmBought,
    edmBurned: r.edmBurned,
    priceE18: r.priceE18,
    ref: r.ref,
    resolveRef: r.resolveRef,
    edsdCovered: r.edsdCovered,
  };
}

export function toDevice(r: any): Device {
  return {
    producer: r.producer,
    metadataHash: r.metadataHash,
    retired: r.retired,
    maxPowerWatts: r.maxPowerWatts,
    registeredAt: Number(r.registeredAt),
    validFrom: Number(r.validFrom),
    validUntil: Number(r.validUntil),
    replaces: r.replaces,
    replacedBy: r.replacedBy,
    firstEntryId: r.firstEntryId,
    lastEntryId: r.lastEntryId,
    lastWindowEnd: Number(r.lastWindowEnd),
    windowCount: r.windowCount,
    totalKWh: r.totalKWh,
  };
}

export function toMeterWindow(r: any): MeterWindow {
  return {
    windowStart: Number(r.windowStart),
    windowEnd: Number(r.windowEnd),
    prevEntryId: r.prevEntryId,
    nextEntryId: r.nextEntryId,
  };
}

export function toLedgerEntry(r: any): LedgerEntry {
  return {
    id: r.id,
    deviceId: r.deviceId,
    producer: r.producer,
    windowStart: Number(r.windowStart),
    windowEnd: Number(r.windowEnd),
    kWh: r.kWh,
    units: r.units,
    recordId: r.recordId,
    mintedAt: Number(r.mintedAt),
  };
}

export function toLedgerConsumption(r: any): LedgerConsumption {
  return { id: r.id, producer: r.producer, units: r.units, reason: r.reason, consumedAt: Number(r.consumedAt) };
}

export function toCertificate(r: any): Certificate {
  return {
    family: Number(r.family),
    quantity: r.quantity,
    programmeType: r.programmeType,
    registryId: r.registryId,
    serial: r.serial,
    recordId: r.recordId,
    bindRecordId: r.bindRecordId,
    sourceConsumptionId: r.sourceConsumptionId,
    issuedTo: r.issuedTo,
    mintedAt: Number(r.mintedAt),
    retired: r.retired,
    retirementRef: r.retirementRef,
    retiredAt: Number(r.retiredAt),
    retiredBy: r.retiredBy,
  };
}

export function toCarbonIssue(r: any): CarbonIssue {
  return {
    projectId: r.projectId,
    vintage: Number(r.vintage),
    povHash: r.povHash,
    recordId: r.recordId,
    beneficiary: r.beneficiary,
  };
}
