// The SDK's ABIs and its decoders, against the compiled contracts:
//   - abis.ts equals the artifacts (so no function, event or error is missing or out of date);
//   - every custom error of every contract decodes to its name and arguments;
//   - every event of every contract decodes to its name and arguments;
//   - every E_* reason code found in the Solidity sources has an explanation.
const { expect } = require("chai");
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
const { ethers } = hre;
const sdk = require("./_sdk");
const { CONTRACTS, fragmentsOf, constantName } = require("./gen-abis");

/** A deterministic sample value for an ABI type. */
function sample(type, seed = 1) {
  if (type.isArray()) {
    const n = type.arrayLength === -1 ? 2 : type.arrayLength;
    return Array.from({ length: n }, (_, i) => sample(type.arrayChildren, seed + i));
  }
  if (type.isTuple()) return type.components.map((c, i) => sample(c, seed + i));
  const t = type.type;
  if (t === "address") return ethers.getAddress(ethers.zeroPadValue(ethers.toBeHex(0xa11ce + seed), 20));
  if (t === "bool") return seed % 2 === 1;
  if (t === "string") return `sample-${seed}`;
  if (t === "bytes") return ethers.hexlify(ethers.toUtf8Bytes(`bytes-${seed}`));
  if (t.startsWith("bytes")) return ethers.zeroPadValue(ethers.toBeHex(seed), Number(t.slice(5)));
  if (t.startsWith("uint") || t.startsWith("int")) return BigInt(seed);
  throw new Error(`no sample for type ${t}`);
}

/** What the SDK should hand back for a sample value: tuples as objects, arrays as arrays. */
function expected(type, value) {
  if (type.isArray()) return value.map((v) => expected(type.arrayChildren, v));
  if (type.isTuple()) return Object.fromEntries(type.components.map((c, i) => [c.name, expected(c, value[i])]));
  return value;
}

describe("SDK ABIs and decoders against the compiled contracts", function () {
  const artifacts = {};

  before(async function () {
    for (const name of CONTRACTS) artifacts[name] = await hre.artifacts.readArtifact(name);
  });

  it("knows the sixteen contracts, the three bridge tokens and TradeSettlement's market module included", function () {
    expect([...sdk.CONTRACT_NAMES].sort()).to.deep.equal([...CONTRACTS].sort());
    expect(Object.keys(sdk.ABIS).sort()).to.deep.equal([...CONTRACTS].sort());
    expect(CONTRACTS).to.have.length(16);
    expect(CONTRACTS[CONTRACTS.length - 1]).to.equal("TradeSettlementMarket");
    expect(constantName("TradeSettlementMarket")).to.equal("TRADE_SETTLEMENT_MARKET_ABI");
    expect(CONTRACTS).to.include.members(["L1EDSD", "L2EDM", "L1EDMBurnLedger"]);
    expect(constantName("L1EDSD")).to.equal("L1_EDSD_ABI");
    expect(constantName("L2EDM")).to.equal("L2_EDM_ABI");
    expect(constantName("L1EDMBurnLedger")).to.equal("L1_EDM_BURN_LEDGER_ABI");
    expect(constantName("PoVGate")).to.equal("POV_GATE_ABI");
    expect(constantName("TradeSettlement")).to.equal("TRADE_SETTLEMENT_ABI");
  });

  it("the bridge tokens: events and errors specific to them decode by name and contract", function () {
    const l2Edm = sdk.interfaceOf("L2EDM");
    const ledger = sdk.interfaceOf("L1EDMBurnLedger");
    const l1Edsd = sdk.interfaceOf("L1EDSD");
    const a = ethers.getAddress("0x00000000000000000000000000000000000000a1");
    const b = ethers.getAddress("0x00000000000000000000000000000000000000b2");
    const burn = { address: a, ...l2Edm.encodeEventLog("PermanentBurn", [a, b, 5n, 9n]) };
    expect(sdk.decodeLog(burn)).to.include({ contract: "L2EDM", name: "PermanentBurn" });
    expect(sdk.decodeLog(burn).args).to.deep.equal({ account: a, operator: b, amount: 5n, totalBurned: 9n });
    const updated = { address: b, ...ledger.encodeEventLog("BurnedOnL2Updated", [1n, 2n]) };
    expect(sdk.decodeLog(updated)).to.include({ contract: "L1EDMBurnLedger", name: "BurnedOnL2Updated" });
    // Mint / Burn have one layout in both tokens: an address book tells them apart.
    const mint = { address: a, ...l1Edsd.encodeEventLog("Mint", [b, 3n]) };
    expect(sdk.decodeLog(mint, { [a]: "L2EDM" }).contract).to.equal("L2EDM");
    expect(sdk.decodeLog(mint, "L1EDSD").args).to.deep.equal({ account: b, amount: 3n });
    const range = sdk.decodeErrorData(l2Edm.encodeErrorResult("GasLimitOutOfRange", [1, 150000, 1000000]));
    expect(range).to.include({ name: "GasLimitOutOfRange", signature: "GasLimitOutOfRange(uint32,uint32,uint32)" });
    expect(range.contracts).to.deep.equal(["L2EDM"]);
    expect(sdk.decodeErrorData(ledger.encodeErrorResult("BurnedExceedsEscrow", [2n, 1n])).args).to.deep.equal({ reported: 2n, escrowed: 1n });
    expect(sdk.decodeErrorData(l1Edsd.encodeErrorResult("OnlyBridge", [a])).contracts).to.deep.equal(["L1EDSD", "L2EDM"]);
  });

  it("the OP Stack contracts the bridge tokens use: their events decode, they are not EDMA contracts", function () {
    expect([...sdk.OP_STACK_CONTRACT_NAMES]).to.deep.equal(["StandardBridge", "CrossDomainMessenger", "L2ToL1MessagePasser", "OptimismPortal2"]);
    for (const name of sdk.OP_STACK_CONTRACT_NAMES) expect(sdk.CONTRACT_NAMES).to.not.include(name);
    const bridge = new ethers.Interface(sdk.STANDARD_BRIDGE_ABI);
    const a = ethers.getAddress("0x00000000000000000000000000000000000000a1");
    const log = { address: a, ...bridge.encodeEventLog("ERC20BridgeInitiated", [a, a, a, a, 7n, "0x1234"]) };
    expect(sdk.decodeLog(log)).to.include({ contract: "StandardBridge", name: "ERC20BridgeInitiated" });
    expect(sdk.decodeLog(log, "StandardBridge").args).to.deep.equal({ localToken: a, remoteToken: a, from: a, to: a, amount: 7n, extraData: "0x1234" });
    // The selectors and topics the SDK uses are the OP Stack's (recomputed from the signatures).
    expect(bridge.getFunction("bridgeERC20To").selector).to.equal(ethers.id("bridgeERC20To(address,address,address,uint256,uint32,bytes)").slice(0, 10));
    expect(new ethers.Interface(sdk.L2_TO_L1_MESSAGE_PASSER_ABI).getEvent("MessagePassed").topicHash).to.equal(
      "0x02a52367d10742d8032712c1bb8e0144ff1ec5ffda1ed7d70bb05a2744955054" // topic0 of a real devnet MessagePassed log
    );
    expect(sdk.interfaceOf("CrossDomainMessenger").getEvent("SentMessage").topicHash).to.equal(
      "0xcb0f7ffd78f9aee47a248fae8db181db6eee833039123e026dcbff529522e52a" // topic0 of a real devnet SentMessage log
    );
    expect(sdk.contractOf("StandardBridge", a, ethers.provider).interface.getFunction("deposits")).to.not.equal(null);
  });

  for (const name of CONTRACTS) {
    it(`${name}: the SDK's ABI equals the compiled contract's (regenerate with test/sdk/gen-abis.js if not)`, function () {
      expect([...sdk.ABIS[name]]).to.deep.equal(fragmentsOf(ethers, artifacts[name].abi));
      expect(sdk[constantName(name)]).to.equal(sdk.ABIS[name]);
      expect(sdk.interfaceOf(name).format(false).length).to.be.greaterThan(0);
    });
  }

  it("interfaceOf rejects an unknown contract", function () {
    expect(() => sdk.interfaceOf("Nope")).to.throw('unknown contract "Nope"');
    expect(() => sdk.contractOf("Nope", ethers.ZeroAddress, ethers.provider)).to.throw('unknown contract "Nope"');
  });

  describe("custom errors", function () {
    it("every custom error of every contract decodes to its name, signature and arguments", function () {
      let count = 0;
      for (const name of CONTRACTS) {
        const iface = new ethers.Interface(artifacts[name].abi);
        iface.forEachError((fragment) => {
          const values = fragment.inputs.map((input, i) => sample(input, i + 1));
          const data = iface.encodeErrorResult(fragment, values);
          const decoded = sdk.decodeErrorData(data);
          const where = `${name}.${fragment.format("sighash")}`;
          expect(decoded, where).to.not.equal(null);
          expect(decoded.name, where).to.equal(fragment.name);
          expect(decoded.signature, where).to.equal(fragment.format("sighash"));
          expect(decoded.selector, where).to.equal(fragment.selector);
          expect(decoded.contracts, where).to.include(name);
          expect(decoded.data, where).to.equal(data);
          expect(decoded.args, where).to.deep.equal(
            Object.fromEntries(fragment.inputs.map((input, i) => [input.name, expected(input, values[i])]))
          );
          expect(decoded.message.startsWith(`${fragment.name}(`), where).to.equal(true);
          // The same data wrapped the way a provider throws it.
          expect(sdk.decodeError({ code: "CALL_EXCEPTION", data }).name, where).to.equal(fragment.name);
          expect(sdk.isRevert({ error: { data: { data } } }, fragment.name), where).to.equal(true);
          count++;
        });
      }
      expect(count).to.be.greaterThan(200);
      // knownErrorSignatures lists each distinct signature once.
      const all = new Set();
      for (const name of CONTRACTS) new ethers.Interface(artifacts[name].abi).forEachError((f) => all.add(f.format("sighash")));
      expect(sdk.knownErrorSignatures()).to.deep.equal([...all].sort());
    });

    it("errors with the same name and different arguments are told apart by their selector", function () {
      const registry = sdk.interfaceOf("PoVRegistry");
      const gate = sdk.interfaceOf("PoVGate");
      // Two errors of one contract that differ only in their name are told apart by the selector.
      const certificate = sdk.interfaceOf("EnergyCertificate");
      const application = sdk.interfaceOf("EnergyApplication");
      const a = sdk.decodeErrorData(certificate.encodeErrorResult("CertificateRetiredAlready", [7n]));
      const b = sdk.decodeErrorData(certificate.encodeErrorResult("CertificateIsRetired", [7n]));
      expect(a.signature).to.equal("CertificateRetiredAlready(uint256)");
      expect(b.signature).to.equal("CertificateIsRetired(uint256)");
      expect(a.selector).to.not.equal(b.selector);
      expect(b.contracts).to.deep.equal(["EnergyCertificate", "EnergyApplication"]);
      // The same error declared by two contracts (the gate and the registry) lists both.
      const notFound = sdk.decodeErrorData(gate.encodeErrorResult("SchemaNotFound", [ethers.id("app"), ethers.id("schema")]));
      expect(notFound.signature).to.equal("SchemaNotFound(bytes32,bytes32)");
      expect(notFound.args).to.deep.equal({ appId: ethers.id("app"), schemaId: ethers.id("schema") });
      expect(notFound.contracts).to.deep.equal(["PoVRegistry", "PoVGate"]);
      expect(registry.encodeErrorResult("SchemaNotFound", [ethers.id("app"), ethers.id("schema")])).to.equal(notFound.data);
      const notAdmin = sdk.decodeErrorData(registry.encodeErrorResult("NotNetworkAdmin", [ethers.ZeroAddress]));
      expect(notAdmin.signature).to.equal("NotNetworkAdmin(address)");
      expect(notAdmin.contracts).to.deep.equal(["PoVRegistry", "PoVGate", "PoVExporter"]);
      // SerialAlreadyUsed has the same three-argument layout in the application and the certificate.
      const used = sdk.decodeErrorData(application.encodeErrorResult("SerialAlreadyUsed", [ethers.id("reg"), "S-1", 5n]));
      expect(used.args).to.deep.equal({ registryId: ethers.id("reg"), serial: "S-1", tokenId: 5n });
      expect(used.contracts).to.deep.equal(["EnergyCertificate", "EnergyApplication"]);
      // One declared by several contracts lists them all.
      const paused = sdk.decodeErrorData(gate.encodeErrorResult("EnforcedPause", []));
      expect(paused.contracts).to.include.members(["PoVGate", "EDSD", "TradeSettlement", "BurnReserve", "EnergyApplication"]);
      const required = sdk.decodeErrorData(sdk.interfaceOf("FeeRouter").encodeErrorResult("DefaultAdminRequired", []));
      expect(required.contracts).to.deep.equal(["EDSD", "TradeSettlement", "FeeRouter", "BurnReserve", "EnergyApplication", "L1EDSD"]);
    });

    it("every error added by the review fixes is known by name", function () {
      const added = [
        "DefaultAdminRequired()", "FeeRecipientIsHolder(address)", "SupplierIsFeeRecipient(address)",
        "InvalidCumulativeCap(uint256)", "InvalidPeriod(uint256,uint256,uint256)", "MaxBuybackAbovePeriodCap(uint256,uint256)",
        "WindowLongerThanPeriod(uint256,uint256)", "PriceBoundNotSet()", "PeriodCapExceeded(uint256,uint256,uint256)",
        "TooManyBuybacksInPeriod(uint256)", "PriceAboveBound(uint256,uint256)", "NotNetworkAdmin(address)",
        "SchemaNotFound(bytes32,bytes32)", "SchemaTooManyRoles()", "SchemaZeroRole()", "SchemaMinAttestationsTooHigh()",
        "SchemaPurposeNotRegistered()", "SerialNotCanonical()", "SerialAlreadyUsed(bytes32,string,uint256)",
        "CertificateIsRetired(uint256)", "RegistryNotAllowed(bytes32)", "ProgrammeNotAllowed(bytes32)", "ZeroProgrammeType()",
        "ZeroMetadataHash()", "ZeroMaxPower()", "ZeroValidFrom()", "DeviceIsRetired(bytes32)", "ValidFromTooLate(uint64,uint256)",
        "InvalidValidUntil(bytes32,uint64,uint256,uint256)", "ReplacedDeviceNotRetired(bytes32)",
        "ReplacesMismatch(bytes32,bytes32)", "DeviceAlreadyReplaced(bytes32,bytes32)",
        "ValidFromBeforePredecessorEnd(bytes32,uint64,uint64)", "MetadataInUse(bytes32,bytes32)",
        "WindowBeforeValidFrom(bytes32,uint64,uint64)", "WindowAfterValidUntil(bytes32,uint64,uint64)",
      ];
      const known = sdk.knownErrorSignatures();
      for (const signature of added) expect(known, signature).to.include(signature);
      // And the ones that are gone are gone.
      for (const removed of ["NotNetworkAdmin()", "SchemaNotFound()", "DeviceInactive(bytes32)", "CertificateRetired(uint256)",
        "SerialAlreadyUsed(bytes32,string)", "NotPendingAdmin()"]) {
        expect(known, removed).to.not.include(removed);
      }
    });

    it("every event added or changed by the review fixes decodes with its new layout", function () {
      const has = (contract, signature) => expect(sdk.eventSignatures(contract), `${contract}.${signature}`).to.include(signature);
      has("PoVRegistry", "FactPurposeRegistered(bytes32,bytes32)");
      has("PoVRegistry", "FactTypeAttestorSet(bytes32,address,bool)");
      has("TradeSettlement", "OrderFeeTermsFixed(bytes32,uint16,uint16)");
      has("EDSD", "LockedMint(bytes32,address,uint256,bytes32,address)");
      has("EDSD", "Released(bytes32,address,uint256,uint256,uint256,address)");
      has("EDSD", "Reclaimed(bytes32,address,uint256,bytes32,address)");
      has("BurnReserve", "BuybackRemainderReturned(uint256,address,uint256)");
      has("BurnReserve", "PeriodLimitSet(uint256,uint64,uint256,uint64)");
      has("BurnReserve", "MinEdmPerEdsdSet(uint256,uint256)");
      has("EnergyApplication", "DeviceRegistered(bytes32,address,bytes32,bytes32,uint64,uint64)");
      has("EnergyApplication", "DeviceRetired(bytes32,uint64)");
      has("EnergyApplication", "DeviceMaxPowerSet(bytes32,uint64)");
      has("EnergyApplication", "RegistryAllowedSet(bytes32,bool)");
      has("EnergyApplication", "EnergyProgrammeSet(bytes32,bool)");
      has("EnergyApplication", "CLESerialBound(uint256,bytes32,bytes32,bytes32,string)");
      for (const contract of ["EDSD", "TradeSettlement", "FeeRouter", "BurnReserve", "EnergyApplication"]) {
        has(contract, "DefaultAdminTransferScheduled(address,uint48)");
        has(contract, "RoleGranted(bytes32,address,address)");
      }
      expect(sdk.eventSignatures("EnergyApplication")).to.not.include("DeviceActiveSet(bytes32,bool)");
      expect(sdk.eventSignatures("EnergyApplication").filter((x) => x.startsWith("SerialBound("))).to.deep.equal([]);
      expect(sdk.eventSignatures("FeeRouter").filter((x) => x.startsWith("AdminTransfer"))).to.deep.equal([]);
      // A Released log as EDSD emits it now: the controller is the third indexed topic.
      const edsd = sdk.interfaceOf("EDSD");
      const lock = ethers.id("lock");
      const holder = ethers.getAddress("0x00000000000000000000000000000000000000a1");
      const controller = ethers.getAddress("0x00000000000000000000000000000000000000c7");
      const log = { address: holder, ...edsd.encodeEventLog("Released", [lock, holder, 100n, 1n, 99n, controller]) };
      expect(log.topics.length).to.equal(4);
      expect(sdk.decodeLog(log, "EDSD").args).to.deep.equal({ lockId: lock, holder, gross: 100n, feeTotal: 1n, net: 99n, controller });
    });

    it("Error(string) and Panic(uint256) decode; unknown or empty data gives null", function () {
      const coder = ethers.AbiCoder.defaultAbiCoder();
      const revertString = "0x08c379a0" + coder.encode(["string"], ["MockMessenger: value not modelled"]).slice(2);
      expect(sdk.decodeErrorData(revertString)).to.include({ name: "Error", message: "MockMessenger: value not modelled" });
      const panic = "0x4e487b71" + coder.encode(["uint256"], [0x11]).slice(2);
      const p = sdk.decodeErrorData(panic);
      expect(p.name).to.equal("Panic");
      expect(p.args.code).to.equal(17n);
      expect(p.message).to.equal("Panic(17): arithmetic overflow or underflow");
      expect(sdk.decodeErrorData("0x4e487b71" + coder.encode(["uint256"], [0x99]).slice(2)).message).to.equal("Panic(153): panic");
      expect(sdk.decodeErrorData("0xdeadbeef")).to.equal(null);
      expect(sdk.decodeErrorData("0x")).to.equal(null);
      expect(sdk.decodeErrorData("not hex")).to.equal(null);
      expect(sdk.decodeErrorData(undefined)).to.equal(null);
      // A known selector with a truncated body is not decoded rather than thrown.
      const short = sdk.interfaceOf("PoVGate").encodeErrorResult("RecordNotFound", [ethers.id("r")]).slice(0, 20);
      expect(sdk.decodeErrorData(short)).to.equal(null);
    });

    it("extractRevertData finds the data wherever a provider puts it", function () {
      const data = sdk.interfaceOf("PoVGate").encodeErrorResult("GatePaused", []);
      expect(sdk.extractRevertData({ data })).to.equal(data);
      expect(sdk.extractRevertData({ error: { data } })).to.equal(data);
      expect(sdk.extractRevertData({ info: { error: { data: { data, message: "x" } } } })).to.equal(data);
      expect(sdk.extractRevertData({ cause: { revert: { data } } })).to.equal(data);
      expect(sdk.extractRevertData({ data: "0x" })).to.equal("0x"); // reverted without data
      expect(sdk.extractRevertData(new Error("network down"))).to.equal(null);
      expect(sdk.extractRevertData(null)).to.equal(null);
      expect(sdk.extractRevertData("0x1234")).to.equal(null);
      const loop = { data: {} };
      loop.data.cause = loop; // a cycle must not hang
      expect(sdk.extractRevertData(loop)).to.equal(null);
      expect(sdk.decodeError(data).name).to.equal("GatePaused");
      expect(sdk.decodeError(new Error("network down"))).to.equal(null);
      expect(sdk.isRevert(new Error("network down"), "GatePaused")).to.equal(false);
    });

    it("EdmaRevertError carries the decoded error, or the provider's message when there is none", function () {
      const data = sdk.interfaceOf("TradeSettlement").encodeErrorResult("TotalValueTooLarge", [5n]);
      const cause = { code: "CALL_EXCEPTION", data };
      const e = new sdk.EdmaRevertError("TradeSettlement.createOrder", cause);
      expect(e).to.be.instanceOf(Error);
      expect(e.name).to.equal("EdmaRevertError");
      expect(e.message).to.equal("TradeSettlement.createOrder reverted: TotalValueTooLarge(totalValue=5)");
      expect(e.method).to.equal("TradeSettlement.createOrder");
      expect(e.errorName).to.equal("TotalValueTooLarge");
      expect(e.errorArgs).to.deep.equal({ totalValue: 5n });
      expect(e.revertData).to.equal(data);
      expect(e.cause).to.equal(cause);
      expect(sdk.decodeError(e)).to.equal(e.decoded);

      const plain = new sdk.EdmaRevertError("X.y", new Error("execution reverted"));
      expect(plain.decoded).to.equal(null);
      expect(plain.errorName).to.equal("");
      expect(plain.errorArgs).to.deep.equal({});
      expect(plain.revertData).to.equal(null);
      expect(plain.message).to.equal("X.y reverted: execution reverted");
      expect(new sdk.EdmaRevertError("X.y", "boom").message).to.equal("X.y reverted: boom");
    });
  });

  describe("events", function () {
    it("every event of every contract decodes to its name, signature and arguments", function () {
      let count = 0;
      for (const name of CONTRACTS) {
        const iface = new ethers.Interface(artifacts[name].abi);
        const address = ethers.getAddress(ethers.zeroPadValue(ethers.toBeHex(0xc0de00 + count), 20));
        iface.forEachEvent((fragment) => {
          const values = fragment.inputs.map((input, i) => sample(input, i + 1));
          const { topics, data } = iface.encodeEventLog(fragment, values);
          const log = { address: address.toLowerCase(), topics, data, index: 7 };
          const where = `${name}.${fragment.format("sighash")}`;

          // Named by contract, by address book, and guessed.
          const byName = sdk.decodeLog(log, name);
          const byBook = sdk.decodeLog(log, { [address]: name });
          const guessed = sdk.decodeLog(log);
          for (const decoded of [byName, byBook, guessed]) {
            expect(decoded, where).to.not.equal(null);
            expect(decoded.name, where).to.equal(fragment.name);
            expect(decoded.signature, where).to.equal(fragment.format("sighash"));
            expect(decoded.address, where).to.equal(address);
            expect(decoded.logIndex, where).to.equal(7);
          }
          expect(byName.contract, where).to.equal(name);
          expect(byBook.contract, where).to.equal(name);
          // Indexed strings and arrays are stored as hashes in the topics; everything else comes back as sent.
          const want = Object.fromEntries(
            fragment.inputs
              .map((input, i) => [input, values[i]])
              .filter(([input]) => !(input.indexed && (input.type === "string" || input.type === "bytes" || input.isArray() || input.isTuple())))
              .map(([input, v]) => [input.name, expected(input, v)])
          );
          for (const key of Object.keys(want)) expect(byName.args[key], `${where}.${key}`).to.deep.equal(want[key]);
          expect(Object.keys(byName.args), where).to.deep.equal(fragment.inputs.map((i) => i.name));
          count++;
        });
        expect(sdk.eventSignatures(name)).to.deep.equal(
          (() => {
            const out = [];
            iface.forEachEvent((e) => out.push(e.format("sighash")));
            return out.sort();
          })()
        );
      }
      expect(count).to.be.greaterThan(100);
    });

    it("ERC-20 and ERC-721 Transfer share a topic and are told apart by the number of topics", function () {
      const erc20 = sdk.interfaceOf("EDSD");
      const erc721 = sdk.interfaceOf("EnergyCertificate");
      const a = ethers.getAddress("0x00000000000000000000000000000000000000a1");
      const b = ethers.getAddress("0x00000000000000000000000000000000000000b2");
      const log20 = { address: a, ...erc20.encodeEventLog("Transfer", [a, b, 5n]) };
      const log721 = { address: b, ...erc721.encodeEventLog("Transfer", [a, b, 9n]) };
      expect(log20.topics[0]).to.equal(log721.topics[0]);
      expect(sdk.decodeLog(log20, "EnergyCertificate")).to.equal(null);
      expect(sdk.decodeLog(log721, "EDSD")).to.equal(null);
      expect(sdk.decodeLog(log20)).to.include({ contract: "EDSD", name: "Transfer" });
      expect(sdk.decodeLog(log721)).to.include({ contract: "EnergyCertificate", name: "Transfer" });
      expect(sdk.decodeLog(log20).args).to.deep.equal({ from: a, to: b, value: 5n });
      expect(sdk.decodeLog(log721).args).to.deep.equal({ from: a, to: b, tokenId: 9n });
      expect(sdk.decodeLog(log20).logIndex).to.equal(-1); // the log carried no index

      // decodeLogs: a receipt or a bare list; foreign logs are dropped.
      const foreign = { address: a, topics: [ethers.id("Unknown(uint256)")], data: "0x" };
      const anonymous = { address: a, topics: [], data: "0x" };
      const book = { [a]: "EDSD", [b]: "EnergyCertificate" };
      const events = sdk.decodeLogs({ logs: [log20, foreign, anonymous, log721] }, book);
      expect(events.map((e) => `${e.contract}.${e.name}`)).to.deep.equal(["EDSD.Transfer", "EnergyCertificate.Transfer"]);
      expect(sdk.decodeLogs([log721, log20]).map((e) => e.contract)).to.deep.equal(["EnergyCertificate", "EDSD"]);
      // A raw JSON-RPC log carries logIndex as a hex string.
      expect(sdk.decodeLog({ ...log20, logIndex: "0x3" }).logIndex).to.equal(3);
      expect(sdk.findEvent(events, "Transfer").contract).to.equal("EDSD");
      expect(sdk.findEvent(events, "Transfer", "EnergyCertificate").args.tokenId).to.equal(9n);
      expect(sdk.findEvent(events, "Missing")).to.equal(undefined);
      // An address the book does not have falls back to trying every ABI.
      expect(sdk.decodeLog(log20, { [b]: "EnergyCertificate" }).contract).to.equal("EDSD");
      expect(sdk.decodeLog(null)).to.equal(null);
    });
  });

  describe("verdicts", function () {
    it("Outcome mirrors PoVTypes.Outcome, value by value", function () {
      const source = fs.readFileSync(path.join(__dirname, "..", "..", "src", "libraries", "PoVTypes.sol"), "utf8");
      const body = source.match(/enum Outcome \{([^}]*)\}/)[1].replace(/\/\/.*$/gm, "");
      const names = body.split(",").map((s) => s.trim()).filter(Boolean);
      expect(names.length).to.equal(8);
      names.forEach((name, value) => {
        expect(sdk.Outcome[name], name).to.equal(value);
        expect(sdk.outcomeName(value)).to.equal(name);
        expect(sdk.outcomeName(BigInt(value))).to.equal(name);
      });
      expect(sdk.outcomeName(99)).to.equal("UNKNOWN(99)");
    });

    it("every E_* reason code in the Solidity sources has an explanation, and no other code is listed", function () {
      const found = new Set();
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(p);
          else if (entry.name.endsWith(".sol")) {
            for (const m of fs.readFileSync(p, "utf8").matchAll(/"(E_[A-Z0-9_]+)"/g)) found.add(m[1]);
          }
        }
      };
      walk(path.join(__dirname, "..", "..", "src"));
      expect(found.size).to.be.greaterThan(10);
      const listed = Object.keys(sdk.REASONS).filter((k) => k !== "PASS");
      expect(listed.sort()).to.deep.equal([...found].sort());
      for (const code of found) {
        expect(sdk.explainReason(code)).to.be.a("string").and.not.equal(code);
      }
      expect(sdk.explainReason("E_SOMETHING_NEW")).to.equal("E_SOMETHING_NEW");
    });

    it("describeOutcome names the outcome and explains the reason", function () {
      expect(sdk.describeOutcome(0, "PASS")).to.deep.equal({
        outcome: 0,
        outcomeName: "PASS",
        reason: "PASS",
        explanation: "the claim was verified and its record written",
      });
      const v = sdk.describeOutcome(2n, "E_SIG_INVALID");
      expect(v).to.include({ outcome: 2, outcomeName: "FAIL_SIG", reason: "E_SIG_INVALID" });
      expect(v.explanation).to.equal(
        "FAIL_SIG (an attestation is not acceptable): a signature does not recover to the attestor named in the " +
          "attestation (wrong key, another claim, or signed for another consumer contract) [E_SIG_INVALID]"
      );
      // The three reason codes added by the review fixes.
      expect(sdk.describeOutcome(2, "E_ATTESTOR_NOT_NETWORK_APPROVED").explanation).to.contain("not approved by the network");
      expect(sdk.describeOutcome(5, "E_SIGNED_WHILE_INACTIVE").explanation).to.contain("current active period");
      expect(sdk.describeOutcome(4, "E_WINDOW_ALREADY_MINTED").explanation).to.equal(
        "FAIL_DUPLICATE (the fact or the subject was already verified): this exact meter window of the device was already minted [E_WINDOW_ALREADY_MINTED]"
      );
      for (const code of ["E_ATTESTOR_NOT_NETWORK_APPROVED", "E_SIGNED_WHILE_INACTIVE", "E_WINDOW_ALREADY_MINTED"]) {
        expect(Object.keys(sdk.REASONS)).to.include(code);
      }
      expect(sdk.describeOutcome(6, "E_ORDER_NOT_FUNDED").explanation).to.contain("the order is not funded");
      expect(sdk.describeOutcome(42, "E_X").explanation).to.equal("UNKNOWN(42) (unknown outcome): E_X [E_X]");
    });

    it("plainValue turns tuples into objects and keeps arrays, at any depth", function () {
      const type = ethers.ParamType.from("tuple(uint256 a, tuple(bytes32 b, address[] c)[] list, uint8)");
      const raw = [1n, [[ethers.id("x"), [ethers.ZeroAddress]]], 3n];
      expect(sdk.plainValue(type, raw)).to.deep.equal({
        a: 1n,
        list: [{ b: ethers.id("x"), c: [ethers.ZeroAddress] }],
        field2: 3n,
      });
    });
  });
});
