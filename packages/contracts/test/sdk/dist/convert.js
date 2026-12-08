"use strict";
// ── Struct conversion ──────────────────────────────────────────────────────────
// ethers returns Solidity structs as `Result` objects. These functions turn them into the plain
// objects of types.ts: uint256 stays bigint; timestamps, enums and uint16/uint32 become number.
Object.defineProperty(exports, "__esModule", { value: true });
exports.toRecord = toRecord;
exports.toSchema = toSchema;
exports.toAttestorInfo = toAttestorInfo;
exports.toOrder = toOrder;
exports.toMilestone = toMilestone;
exports.toMarketOrder = toMarketOrder;
exports.toMarketMilestone = toMarketMilestone;
exports.toAllocation = toAllocation;
exports.toReceipt = toReceipt;
exports.toLock = toLock;
exports.toRedemption = toRedemption;
exports.toFeeConfig = toFeeConfig;
exports.toBuyback = toBuyback;
exports.toDevice = toDevice;
exports.toMeterWindow = toMeterWindow;
exports.toLedgerEntry = toLedgerEntry;
exports.toLedgerConsumption = toLedgerConsumption;
exports.toCertificate = toCertificate;
exports.toCarbonIssue = toCarbonIssue;
function toRecord(r) {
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
function toSchema(r) {
    return {
        requiredRoles: Array.from(r.requiredRoles),
        minAttestations: Number(r.minAttestations),
        maxAgeSeconds: Number(r.maxAgeSeconds),
        factType: r.factType,
        purpose: r.purpose,
        globalFact: r.globalFact,
        active: r.active,
    };
}
function toAttestorInfo(r) {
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
function toOrder(r) {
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
function toMilestone(r) {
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
function toMarketOrder(r) {
    return {
        clientOrg: r.clientOrg,
        arbiterOrg: r.arbiterOrg,
        maxAdvanceBps: Number(r.maxAdvanceBps),
        transferFeeBps: Number(r.transferFeeBps),
        transferFeeCapBps: Number(r.transferFeeCapBps),
        transferFeesCharged: r.transferFeesCharged,
    };
}
function toMarketMilestone(r) {
    return {
        independentOrg: r.independentOrg,
        allocatedLive: r.allocatedLive,
        allocationCount: Number(r.allocationCount),
        transferFee: r.transferFee,
    };
}
function toAllocation(r, index) {
    return { index, subSupplier: r.subSupplier, status: Number(r.status), amount: r.amount };
}
function toReceipt(r) {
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
function toLock(r) {
    return { controller: r.controller, holder: r.holder, amount: r.amount, state: Number(r.state) };
}
function toRedemption(r) {
    return { holder: r.holder, amount: r.amount, payoutRef: r.payoutRef, state: Number(r.state), fee: r.fee };
}
function toFeeConfig(r) {
    return { rateBps: Number(r.rateBps), cumulativeCapBps: Number(r.cumulativeCapBps), active: r.active };
}
function toBuyback(r) {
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
function toDevice(r) {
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
function toMeterWindow(r) {
    return {
        windowStart: Number(r.windowStart),
        windowEnd: Number(r.windowEnd),
        prevEntryId: r.prevEntryId,
        nextEntryId: r.nextEntryId,
    };
}
function toLedgerEntry(r) {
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
function toLedgerConsumption(r) {
    return { id: r.id, producer: r.producer, units: r.units, reason: r.reason, consumedAt: Number(r.consumedAt) };
}
function toCertificate(r) {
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
function toCarbonIssue(r) {
    return {
        projectId: r.projectId,
        vintage: Number(r.vintage),
        povHash: r.povHash,
        recordId: r.recordId,
        beneficiary: r.beneficiary,
    };
}
//# sourceMappingURL=convert.js.map