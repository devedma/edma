// Unit tests of the pure parts of the L2→L1 relayer (script/relay/lib.js), against a fixture
// captured from the real withdrawal the relayer proved and finalized on the local devnet
// (fixtures/devnet-export.json: the `--dump` output of that run). No chain is needed.
//
//   scripts/docker-hardhat.sh --only "src test script" -- test test/relay/*.js
const { expect } = require("chai");
const { ethers } = require("ethers");

const L = require("../../script/relay/lib");
const { parseArgs, revertReason, leastFinalizeGas } = require("../../script/relay/relay");
const fixture = require("./fixtures/devnet-export.json");

const coder = ethers.AbiCoder.defaultAbiCoder();
const [recordW, attestorsW] = fixture.withdrawals;

/// The fixture stores bigints as decimal strings; the receipt is the raw JSON-RPC one.
const receiptOf = (w) => ({ logs: w.l2Receipt.logs.map((l) => ({ ...l, index: Number(l.logIndex) })) });
const withdrawalOf = (w) => ({
  nonce: BigInt(w.withdrawal.nonce), sender: w.withdrawal.sender, target: w.withdrawal.target,
  value: BigInt(w.withdrawal.value), gasLimit: BigInt(w.withdrawal.gasLimit), data: w.withdrawal.data,
});

describe("relay: fixture sanity", function () {
  it("is the devnet export: one record and its attestors, both relayed on L1", function () {
    expect(fixture.l1ChainId).to.equal("900");
    expect(fixture.l2ChainId).to.equal("741");
    expect(fixture.withdrawals).to.have.length(2);
    expect(recordW.payload.kind).to.equal("record");
    expect(attestorsW.payload.kind).to.equal("attestors");
    for (const w of fixture.withdrawals) {
      expect(w.state.finalized).to.equal(true);
      expect(w.state.relayed).to.equal(true);
      expect(w.state.failed).to.equal(false);
      expect(w.txs.prove.hash).to.match(/^0x[0-9a-f]{64}$/);
      expect(w.txs.finalize.hash).to.match(/^0x[0-9a-f]{64}$/);
    }
    expect(fixture.verification.ok).to.equal(true);
  });
});

describe("relay: withdrawal hash and storage slot", function () {
  for (const w of fixture.withdrawals) {
    it(`parses MessagePassed of the ${w.payload.kind} export and recomputes its hash`, function () {
      const parsed = L.parseMessagePassed(receiptOf(w));
      expect(parsed).to.have.length(1);
      const [p] = parsed;
      expect(p.withdrawalHash).to.equal(w.withdrawalHash);
      expect(p.storageSlot).to.equal(w.storageSlot);
      expect(p.withdrawal.sender).to.equal(L.L2_CROSS_DOMAIN_MESSENGER);
      expect(p.withdrawal.target).to.equal(fixture.l1Messenger);
      expect(p.withdrawal.nonce).to.equal(BigInt(w.withdrawal.nonce));
      expect(p.withdrawal.gasLimit).to.equal(BigInt(w.withdrawal.gasLimit));
      expect(p.withdrawal.data).to.equal(w.withdrawal.data);
    });

    it(`hashWithdrawal of the ${w.payload.kind} export equals the hash in the event`, function () {
      // The event's last word is the hash the L2ToL1MessagePasser itself computed.
      const log = w.l2Receipt.logs.find((l) => l.address.toLowerCase() === L.L2_TO_L1_MESSAGE_PASSER);
      const fromEvent = "0x" + log.data.slice(2).slice(3 * 64, 4 * 64);
      expect(L.hashWithdrawal(withdrawalOf(w))).to.equal(fromEvent).and.to.equal(w.withdrawalHash);
    });

    it(`storage slot of the ${w.payload.kind} export is keccak256(hash ++ 0)`, function () {
      const slot = L.messagePasserStorageSlot(w.withdrawalHash);
      expect(slot).to.equal(ethers.solidityPackedKeccak256(["bytes32", "uint256"], [w.withdrawalHash, 0]));
      expect(slot).to.equal(w.storageSlot);
      // …and it is the slot the L2 node proved (the key of the eth_getProof entry).
      expect(BigInt(w.proof.getProof.storageProof[0].key)).to.equal(BigInt(slot));
    });
  }

  it("the hash changes with every field of the withdrawal", function () {
    const base = withdrawalOf(recordW);
    const variants = [
      { nonce: base.nonce + 1n }, { sender: fixture.mirror }, { target: fixture.mirror }, { value: 1n },
      { gasLimit: base.gasLimit + 1n }, { data: base.data + "00" },
    ];
    const hashes = new Set(variants.map((v) => L.hashWithdrawal({ ...base, ...v })));
    hashes.add(L.hashWithdrawal(base));
    expect(hashes.size).to.equal(variants.length + 1);
  });

  it("rejects a MessagePassed log whose hash does not match its fields", function () {
    const receipt = receiptOf(recordW);
    const i = receipt.logs.findIndex((l) => l.address.toLowerCase() === L.L2_TO_L1_MESSAGE_PASSER);
    const data = receipt.logs[i].data;
    // flip the last byte of the withdrawalHash word (the 4th word of the data)
    const end = 2 + 4 * 64;
    const flipped = data.slice(0, end - 2) + (data.slice(end - 2, end) === "00" ? "01" : "00") + data.slice(end);
    receipt.logs[i] = { ...receipt.logs[i], data: flipped };
    expect(() => L.parseMessagePassed(receipt)).to.throw(/differs from the event's/);
  });

  it("ignores logs of other contracts and returns nothing for a receipt without a withdrawal", function () {
    const others = { logs: receiptOf(recordW).logs.filter((l) => l.address.toLowerCase() !== L.L2_TO_L1_MESSAGE_PASSER) };
    expect(L.parseMessagePassed(others)).to.deep.equal([]);
    expect(L.parseMessagePassed({ logs: [] })).to.deep.equal([]);
  });
});

describe("relay: versioned nonce", function () {
  it("the devnet withdrawals are version 1 with message passer nonces 0 and 1", function () {
    expect(L.decodeVersionedNonce(recordW.withdrawal.nonce)).to.deep.equal({ version: 1, nonce: 0n });
    expect(L.decodeVersionedNonce(attestorsW.withdrawal.nonce)).to.deep.equal({ version: 1, nonce: 1n });
  });

  it("encode and decode are inverse", function () {
    for (const [nonce, version] of [[0n, 0], [5n, 1], [(1n << 240n) - 1n, 65535]]) {
      expect(L.decodeVersionedNonce(L.encodeVersionedNonce(nonce, version))).to.deep.equal({ version, nonce });
    }
    expect(L.encodeVersionedNonce(1n, 1)).to.equal(BigInt(attestorsW.withdrawal.nonce));
  });
});

describe("relay: cross-domain message", function () {
  for (const [w, minGas] of [[recordW, 400_000n], [attestorsW, 1_200_000n]]) {
    it(`decodes relayMessage of the ${w.payload.kind} export`, function () {
      const m = L.decodeRelayMessage(withdrawalOf(w));
      expect(m.sender).to.equal(fixture.exporter);
      expect(m.target).to.equal(fixture.mirror);
      expect(m.value).to.equal(0n);
      expect(m.minGasLimit).to.equal(minGas);
      expect(m.version).to.equal(1);
      expect(m.nonce).to.equal(BigInt(w.message.nonce));
      expect(m.message).to.equal(w.message.message);
      expect(m.messageHash).to.equal(w.message.messageHash);
      // Hashing.hashCrossDomainMessageV1 is the hash of the relayMessage calldata = the withdrawal's data.
      expect(L.hashCrossDomainMessageV1(m)).to.equal(ethers.keccak256(w.withdrawal.data));
      expect(L.encodeRelayMessage(m)).to.equal(w.withdrawal.data);
    });

    it(`SentMessage of the ${w.payload.kind} export describes the same message as the withdrawal`, function () {
      const sent = L.parseSentMessages(receiptOf(w));
      expect(sent).to.have.length(1);
      expect(sent[0].sender).to.equal(fixture.exporter);
      expect(sent[0].target).to.equal(fixture.mirror);
      expect(sent[0].value).to.equal(0n);
      expect(L.hashCrossDomainMessageV1(sent[0])).to.equal(w.message.messageHash);
    });

    it(`the withdrawal gas limit of the ${w.payload.kind} export is the messenger's baseGas`, function () {
      const length = ethers.dataLength(w.message.message);
      expect(L.messengerBaseGas(length, minGas)).to.equal(BigInt(w.withdrawal.gasLimit));
    });
  }

  it("a withdrawal that is not from the L2 messenger, or not a relayMessage call, is not a message", function () {
    const base = withdrawalOf(recordW);
    expect(L.decodeRelayMessage({ ...base, sender: fixture.exporter })).to.equal(null);
    expect(L.decodeRelayMessage({ ...base, data: "0x" })).to.equal(null);
    expect(L.decodeRelayMessage({ ...base, data: "0xdeadbeef" + base.data.slice(10) })).to.equal(null);
  });
});

describe("relay: mirror payload", function () {
  const l2Fields = Object.fromEntries(fixture.verification.records[0].fields.map((f) => [f.name, f]));

  it("decodes receiveRecord: the eleven record fields, version, record hash and nonce", function () {
    const p = L.decodeMirrorMessage(recordW.message.message);
    expect(p.kind).to.equal("record");
    expect(p.recordId).to.equal(recordW.payload.recordId);
    expect(p.version).to.equal(1);
    expect(p.nonce).to.equal(1n);
    expect(Object.keys(p.record)).to.deep.equal(L.RECORD_FIELDS);
    // Every field of the message equals what the L2 gate returned for the record (read when the fixture was captured).
    for (const f of L.RECORD_FIELDS) {
      const expected = f === "status" ? String(L.RECORD_STATUS.indexOf(l2Fields[f].l2)) : l2Fields[f].l2;
      expect(String(p.record[f]).toLowerCase(), f).to.equal(expected.toLowerCase());
    }
    expect(p.recordHash).to.equal(l2Fields.recordHash.l2);
  });

  it("the record hash in the message is the gate's hash of those fields (chain 741, that gate)", function () {
    const p = L.decodeMirrorMessage(recordW.message.message);
    expect(L.computeRecordHash(p.record, p.version, 741, fixture.l2Gate)).to.equal(p.recordHash);
    // bound to chain, gate and version
    expect(L.computeRecordHash(p.record, p.version, 7410, fixture.l2Gate)).to.not.equal(p.recordHash);
    expect(L.computeRecordHash(p.record, p.version, 741, fixture.mirror)).to.not.equal(p.recordHash);
    expect(L.computeRecordHash(p.record, 2, 741, fixture.l2Gate)).to.not.equal(p.recordHash);
    // the status is not part of the hash
    expect(L.computeRecordHash({ ...p.record, status: 2n }, p.version, 741, fixture.l2Gate)).to.equal(p.recordHash);
  });

  it("decodes receiveAttestors and the list hashes to the record's attestorsHash", function () {
    const record = L.decodeMirrorMessage(recordW.message.message).record;
    const p = L.decodeMirrorMessage(attestorsW.message.message);
    expect(p.kind).to.equal("attestors");
    expect(p.recordId).to.equal(record.recordId);
    expect(p.attestors).to.have.length(p.roles.length).and.to.have.length(1);
    expect(L.computeAttestorsHash(p.attestors, p.roles)).to.equal(record.attestorsHash);
    expect(L.computeAttestorsHash(p.attestors, [ethers.ZeroHash])).to.not.equal(record.attestorsHash);
  });

  it("decodes receiveStatus", function () {
    const data = L.mirrorInterface.encodeFunctionData("receiveStatus", [recordW.payload.recordId, 2, 7]);
    expect(L.decodeMirrorMessage(data)).to.deep.equal({ kind: "status", recordId: recordW.payload.recordId, status: 2, nonce: 7n });
  });

  it("returns null for a payload that is not a mirror call", function () {
    expect(L.decodeMirrorMessage("0x")).to.equal(null);
    expect(L.decodeMirrorMessage("0x12345678")).to.equal(null);
    expect(L.decodeMirrorMessage(L.mirrorInterface.encodeFunctionData("isKnown", [ethers.ZeroHash]))).to.equal(null);
  });
});

describe("relay: output root proof", function () {
  for (const w of fixture.withdrawals) {
    it(`the proof of the ${w.payload.kind} export hashes to the dispute game's root claim`, function () {
      const built = L.buildOutputRootProof(w.proof.l2Block, w.proof.getProof.storageHash);
      expect(built).to.deep.equal(w.proof.outputRootProof);
      expect(built.version).to.equal(ethers.ZeroHash);
      expect(built.stateRoot).to.equal(w.proof.l2Block.stateRoot);
      expect(built.latestBlockhash).to.equal(w.proof.l2Block.hash);
      expect(L.hashOutputRootProof(built)).to.equal(w.proof.rootClaim);
    });
  }

  it("both withdrawals were proven against the same game, which covers their L2 blocks", function () {
    expect(recordW.proof.disputeGameIndex).to.equal(attestorsW.proof.disputeGameIndex);
    expect(recordW.proof.rootClaim).to.equal(attestorsW.proof.rootClaim);
    for (const w of fixture.withdrawals) {
      expect(BigInt(w.proof.l2BlockNumber) >= BigInt(w.l2Block)).to.equal(true);
      expect(BigInt(w.proof.l2Block.number)).to.equal(BigInt(w.proof.l2BlockNumber));
    }
  });

  it("is keccak256(abi.encode(version, stateRoot, storageRoot, blockHash))", function () {
    const p = recordW.proof.outputRootProof;
    const manual = ethers.keccak256(ethers.concat([p.version, p.stateRoot, p.messagePasserStorageRoot, p.latestBlockhash]));
    expect(L.hashOutputRootProof(p)).to.equal(manual);
  });

  it("any changed element gives another output root", function () {
    const p = recordW.proof.outputRootProof;
    const other = ethers.id("other");
    for (const field of ["version", "stateRoot", "messagePasserStorageRoot", "latestBlockhash"]) {
      expect(L.hashOutputRootProof({ ...p, [field]: other }), field).to.not.equal(recordW.proof.rootClaim);
    }
  });

  it("rejects a block or storage root that is not 32 bytes", function () {
    const block = recordW.proof.l2Block;
    const root = recordW.proof.getProof.storageHash;
    expect(() => L.buildOutputRootProof(null, root)).to.throw(/stateRoot/);
    expect(() => L.buildOutputRootProof({ ...block, hash: "0x12" }, root)).to.throw(/hash/);
    expect(() => L.buildOutputRootProof(block, undefined)).to.throw(/messagePasserStorageRoot/);
  });
});

describe("relay: storage proof of the message passer slot", function () {
  for (const w of fixture.withdrawals) {
    it(`builds the withdrawal proof of the ${w.payload.kind} export from eth_getProof and it proves the value 1`, function () {
      const proof = L.buildWithdrawalProof(w.storageSlot, w.proof.getProof);
      expect(proof).to.deep.equal(w.proof.withdrawalProof);
      // The portal checks: SecureMerkleTrie.verifyInclusionProof(key = slot, value = 0x01, proof, root = messagePasserStorageRoot)
      expect(L.verifyStorageProof(w.proof.outputRootProof.messagePasserStorageRoot, w.storageSlot, proof)).to.equal("0x01");
    });
  }

  it("the proof of one withdrawal does not prove the other", function () {
    const root = recordW.proof.outputRootProof.messagePasserStorageRoot;
    expect(() => L.verifyStorageProof(root, attestorsW.storageSlot, recordW.proof.withdrawalProof)).to.throw(/trie:/);
  });

  it("fails against another storage root", function () {
    expect(() => L.verifyStorageProof(ethers.id("wrong root"), recordW.storageSlot, recordW.proof.withdrawalProof)).to.throw(
      /does not hash to the expected node id/
    );
  });

  it("fails when a proof element is altered, missing or added", function () {
    const root = recordW.proof.outputRootProof.messagePasserStorageRoot;
    const proof = recordW.proof.withdrawalProof;
    const last = proof[proof.length - 1];
    const altered = [...proof.slice(0, -1), last.slice(0, -2) + (last.endsWith("01") ? "02" : "01")];
    expect(() => L.verifyStorageProof(root, recordW.storageSlot, altered)).to.throw(/trie:/);
    expect(() => L.verifyStorageProof(root, recordW.storageSlot, proof.slice(0, -1))).to.throw(/ends before reaching a value/);
    expect(() => L.verifyStorageProof(root, recordW.storageSlot, [...proof, last])).to.throw(/trie:/);
    expect(() => L.verifyStorageProof(root, recordW.storageSlot, [])).to.throw(/ends before reaching a value/);
  });

  it("refuses an eth_getProof answer for another slot or with a value other than 1", function () {
    const answer = recordW.proof.getProof;
    expect(() => L.buildWithdrawalProof(attestorsW.storageSlot, answer)).to.throw(/no storage proof for slot/);
    const zero = { ...answer, storageProof: [{ ...answer.storageProof[0], value: "0x0" }] };
    expect(() => L.buildWithdrawalProof(recordW.storageSlot, zero)).to.throw(/not in this block's state/);
  });

  describe("leaf embedded in its parent branch (shorter than 32 bytes)", function () {
    // A hand-built trie for one key: extension (63 nibbles) → branch → leaf with an empty path
    // and the value 0x01. The leaf's RLP is 3 bytes, so the branch embeds it and geth's
    // eth_getProof ends at the branch; the portal needs the leaf as a separate element.
    const slot = recordW.storageSlot;
    const hashedKey = ethers.keccak256(slot);
    const nibbles = L.toNibbles(hashedKey);
    const lastNibble = nibbles[63];
    const leaf = ["0x20", "0x01"]; // hex-prefix 0x20 = leaf, even (empty) path
    const sibling = ethers.id("a sibling subtree");
    const branchItems = Array.from({ length: 17 }, () => "0x");
    branchItems[lastNibble] = leaf;
    branchItems[(lastNibble + 1) % 16] = sibling; // makes the branch ≥ 32 bytes, so it is hashed
    const branch = ethers.encodeRlp(branchItems);
    // hex-prefix of an odd extension path: 0x1 followed by the 63 nibbles
    const extensionPath = "0x1" + nibbles.slice(0, 63).map((n) => n.toString(16)).join("");
    const extension = ethers.encodeRlp([extensionPath, ethers.keccak256(branch)]);
    const root = ethers.keccak256(extension);
    const gethProof = [extension, branch];

    it("the test trie is what it is meant to be", function () {
      expect(ethers.dataLength(ethers.encodeRlp(leaf))).to.be.lessThan(32);
      expect(ethers.dataLength(branch)).to.be.greaterThanOrEqual(32);
      expect(L.decodeNodePath(extensionPath)).to.deep.equal({ isLeaf: false, path: nibbles.slice(0, 63) });
      expect(L.decodeNodePath("0x20")).to.deep.equal({ isLeaf: true, path: [] });
    });

    it("geth's proof alone does not reach the value", function () {
      expect(() => L.verifyStorageProof(root, slot, gethProof)).to.throw(/ends before reaching a value/);
    });

    it("maybeAddProofNode appends the embedded leaf and the proof then verifies", function () {
      const fixed = L.maybeAddProofNode(hashedKey, gethProof);
      expect(fixed).to.deep.equal([extension, branch, ethers.encodeRlp(leaf)]);
      expect(L.verifyStorageProof(root, slot, fixed)).to.equal("0x01");
      const viaGetProof = L.buildWithdrawalProof(slot, { storageProof: [{ key: slot, value: "0x1", proof: gethProof }] });
      expect(viaGetProof).to.deep.equal(fixed);
    });

    it("does not append a leaf that sits in another child slot of the branch", function () {
      const items = Array.from({ length: 17 }, () => "0x");
      items[(lastNibble + 1) % 16] = leaf; // some other key's leaf
      items[(lastNibble + 2) % 16] = sibling;
      const otherBranch = ethers.encodeRlp(items);
      expect(L.maybeAddProofNode(hashedKey, [extension, otherBranch])).to.deep.equal([extension, otherBranch]);
    });

    it("leaves a proof that already ends in a leaf unchanged", function () {
      const proof = recordW.proof.getProof.storageProof[0].proof;
      expect(L.maybeAddProofNode(ethers.keccak256(recordW.storageSlot), proof)).to.deep.equal(proof);
      expect(L.maybeAddProofNode(hashedKey, [])).to.deep.equal([]);
    });
  });
});

describe("relay: what the devnet run measured (kept with the fixture)", function () {
  it("the mirror used less gas than the exporter's floors, through the real messenger", function () {
    const used = (w) => BigInt(w.trace.target.gasUsed);
    expect(recordW.trace.target.error).to.equal(null);
    expect(attestorsW.trace.target.error).to.equal(null);
    expect(used(recordW) < 400_000n, `receiveRecord used ${used(recordW)}`).to.equal(true);
    expect(used(attestorsW) < 1_200_000n, `receiveAttestors used ${used(attestorsW)}`).to.equal(true);
  });

  it("the mirror matched the L2 gate field by field", function () {
    const [record] = fixture.verification.records;
    expect(record.known).to.equal(true);
    expect(record.attestorsKnown).to.equal(true);
    const names = record.fields.map((f) => f.name);
    for (const f of [...L.RECORD_FIELDS, "recordHash", "recordHash*", "recordVersion", "attestors"]) expect(names, f).to.include(f);
    for (const f of record.fields) expect(f.equal, f.name).to.equal(true);
  });
});

describe("relay: command line and error decoding", function () {
  const hash = "0x" + "ab".repeat(32);

  it("parses transaction hashes and options", function () {
    const o = parseArgs([hash, "--l1-rpc", "http://x:1", "--dump", "/out/a.json", "--poll", "2", "--gas-buffer", "40", "--no-wait"]);
    expect(o.txs).to.deep.equal([hash]);
    expect(o).to.include({ l1Rpc: "http://x:1", dump: "/out/a.json", poll: 2, gasBuffer: 40, noWait: true, allPending: false, status: false });
    expect(parseArgs(["--all-pending", "--status", "--from-block", "12"])).to.include({ allPending: true, status: true, fromBlock: 12 });
  });

  it("rejects unknown arguments, missing values and bad numbers", function () {
    expect(() => parseArgs(["--nope"])).to.throw(/unknown argument/);
    expect(() => parseArgs(["0x1234"])).to.throw(/unknown argument/);
    expect(() => parseArgs(["--dump"])).to.throw(/needs a value/);
    expect(() => parseArgs(["--poll", "0"])).to.throw(/positive/);
    expect(() => parseArgs(["--gas-buffer", "x"])).to.throw(/≥ 0/);
    expect(() => parseArgs(["--finalize-gas", "cheap"])).to.throw(/estimate" or "floor/);
  });

  it("--finalize-gas: estimate by default, floor on request", function () {
    expect(parseArgs(["--all-pending"]).finalizeGas).to.equal("estimate");
    expect(parseArgs(["--all-pending", "--finalize-gas", "floor"]).finalizeGas).to.equal("floor");
  });

  it("floor mode: the least gas limit with which the finalize call does not revert, to the gas unit", async function () {
    // A stand-in L1 whose eth_call succeeds from a threshold on (the portal's callWithMinGas).
    const fakeCtx = (threshold, blockGasLimit = 60_000_000n) => {
      const calls = [];
      return {
        calls,
        signer: { address: "0x" + "11".repeat(20) },
        l1: {
          getBlock: async () => ({ gasLimit: blockGasLimit }),
          call: async ({ gasLimit }) => {
            calls.push(BigInt(gasLimit));
            if (BigInt(gasLimit) < threshold) throw new Error("SafeCall: Not enough gas");
            return "0x";
          },
        },
      };
    };
    const item = { label: "record of 0x…", withdrawal: { gasLimit: 2_520_000n } };
    for (const threshold of [2_520_001n, 2_871_234n, 5_999_999n]) {
      const ctx = fakeCtx(threshold);
      expect(await leastFinalizeGas(ctx, item, "0x" + "22".repeat(20), "0x")).to.equal(threshold);
      expect(ctx.calls.length).to.be.lessThan(40);
    }
    // Exactly the withdrawal's gas limit when that already passes.
    expect(await leastFinalizeGas(fakeCtx(1n), item, "0x", "0x")).to.equal(2_520_000n);
    // Never above 90 % of the block gas limit (nor 30 M); a call that cannot pass is an error.
    const error = await leastFinalizeGas(fakeCtx(50_000_000n, 40_000_000n), item, "0x", "0x").then(() => null, (e) => e);
    expect(String(error && error.message)).to.match(/reverts even with 30,000,000 gas/);
  });

  it("names custom errors of the portal, the game and the mirror, and require strings", function () {
    const portal = new ethers.Interface(L.PORTAL_ABI);
    const game = new ethers.Interface(L.GAME_ABI);
    expect(revertReason({ data: portal.encodeErrorResult("ProposalNotValidated", []) }, portal)).to.equal("ProposalNotValidated()");
    expect(revertReason({ data: game.encodeErrorResult("ClockNotExpired", []) }, portal, game)).to.equal("ClockNotExpired()");
    const notMirrored = L.mirrorInterface.encodeErrorResult("RecordNotMirrored", [hash]);
    expect(revertReason({ data: notMirrored }, portal, L.mirrorInterface)).to.equal(`RecordNotMirrored(${hash})`);
    const text = "OptimismPortal: proven withdrawal has not matured yet";
    const asError = "0x08c379a0" + coder.encode(["string"], [text]).slice(2);
    expect(revertReason({ data: asError }, portal)).to.equal(text);
    expect(revertReason({ data: asError })).to.equal(text);
    expect(revertReason({ info: { error: { data: portal.encodeErrorResult("Unproven", []) } } }, portal)).to.equal("Unproven()");
    expect(revertReason({ data: "0xdeadbeef" }, portal)).to.match(/^revert data 0xdeadbeef/);
    expect(revertReason(new Error("boom\nmore"))).to.equal("boom");
  });

  it("toPlain turns bigints into strings at any depth", function () {
    expect(L.toPlain({ a: 1n, b: [2n, { c: 3n }], d: "x", e: null })).to.deep.equal({ a: "1", b: ["2", { c: "3" }], d: "x", e: null });
  });
});
