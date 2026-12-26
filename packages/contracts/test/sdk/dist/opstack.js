"use strict";
// ── OP Stack: the rollup's own contracts, as far as the EDMA tokens use them ───
// The StandardBridges, the CrossDomainMessengers, the L2ToL1MessagePasser and the
// OptimismPortal2 are not EDMA contracts: their ABIs are not generated from this repository's
// artifacts but written here by hand, from optimism/packages/contracts-bedrock (October 2024
// checkout the devnet runs): src/universal/StandardBridge.sol, src/L1/L1StandardBridge.sol,
// src/L2/L2StandardBridge.sol, src/universal/CrossDomainMessenger.sol,
// src/L2/L2ToL1MessagePasser.sol, src/L1/OptimismPortal2.sol, src/dispute/FaultDisputeGame.sol.
//
// The pure withdrawal helpers below are copied from packages/contracts/script/relay/lib.js
// (hashWithdrawal, decodeVersionedNonce, the parsing of MessagePassed and of the relayMessage
// call), which follows src/libraries/Hashing.sol and src/libraries/Encoding.sol. The SDK does not
// import from script/: the two copies are kept equal by test/sdk/Bridge.test.js, which checks
// both against hashes a real devnet computed on-chain.
Object.defineProperty(exports, "__esModule", { value: true });
exports.GAME_STATUS = exports.OP_STACK_ABIS = exports.DISPUTE_GAME_ABI = exports.OPTIMISM_PORTAL_ABI = exports.L2_TO_L1_MESSAGE_PASSER_ABI = exports.CROSS_DOMAIN_MESSENGER_ABI = exports.STANDARD_BRIDGE_ABI = exports.DEFAULT_DEPOSIT_GAS_LIMIT = exports.DEFAULT_BRIDGE_GAS_LIMIT = exports.L2_TO_L1_MESSAGE_PASSER = exports.L2_CROSS_DOMAIN_MESSENGER = exports.L2_STANDARD_BRIDGE = void 0;
exports.hashWithdrawal = hashWithdrawal;
exports.decodeVersionedNonce = decodeVersionedNonce;
exports.hashCrossDomainMessage = hashCrossDomainMessage;
exports.decodeWithdrawalMessage = decodeWithdrawalMessage;
exports.parseWithdrawals = parseWithdrawals;
exports.withdrawalStatus = withdrawalStatus;
const ethers_1 = require("ethers");
/** Predeploys on every OP Stack L2. */
exports.L2_STANDARD_BRIDGE = "0x4200000000000000000000000000000000000010";
exports.L2_CROSS_DOMAIN_MESSENGER = "0x4200000000000000000000000000000000000007";
exports.L2_TO_L1_MESSAGE_PASSER = "0x4200000000000000000000000000000000000016";
/**
 * `minGasLimit` of a USDvf or EDM bridge message to Ethereum (L2 → L1), as script/bridge/README.md
 * recommends: sized for Ethereum after the Amsterdam fork (EIP-8037), where the L1 bridge's
 * finalize call with a first mint used 275,802 gas; 450,000 = 1.63 × that (200,000 before).
 */
exports.DEFAULT_BRIDGE_GAS_LIMIT = 450000;
/**
 * `minGasLimit` of a bridge message to EDMA L2 (L1 → L2, a deposit). The L2 does not reprice
 * state like Amsterdam, and every unit of a deposit's gas limit is paid on L1 (the portal's
 * resource metering), so it stays at 200,000.
 */
exports.DEFAULT_DEPOSIT_GAS_LIMIT = 200000;
/** The ERC-20 part of StandardBridge (both sides), with the legacy events of each side. */
exports.STANDARD_BRIDGE_ABI = [
    "function bridgeERC20(address _localToken, address _remoteToken, uint256 _amount, uint32 _minGasLimit, bytes _extraData)",
    "function bridgeERC20To(address _localToken, address _remoteToken, address _to, uint256 _amount, uint32 _minGasLimit, bytes _extraData)",
    "function deposits(address, address) view returns (uint256)",
    "function messenger() view returns (address)",
    "function otherBridge() view returns (address)",
    "function paused() view returns (bool)",
    "event ERC20BridgeInitiated(address indexed localToken, address indexed remoteToken, address indexed from, address to, uint256 amount, bytes extraData)",
    "event ERC20BridgeFinalized(address indexed localToken, address indexed remoteToken, address indexed from, address to, uint256 amount, bytes extraData)",
    // L2StandardBridge (legacy events, emitted next to the two above)
    "event WithdrawalInitiated(address indexed l1Token, address indexed l2Token, address indexed from, address to, uint256 amount, bytes extraData)",
    "event DepositFinalized(address indexed l1Token, address indexed l2Token, address indexed from, address to, uint256 amount, bytes extraData)",
    // L1StandardBridge (legacy events)
    "event ERC20DepositInitiated(address indexed l1Token, address indexed l2Token, address indexed from, address to, uint256 amount, bytes extraData)",
    "event ERC20WithdrawalFinalized(address indexed l1Token, address indexed l2Token, address indexed from, address to, uint256 amount, bytes extraData)",
];
/** CrossDomainMessenger (both sides). */
exports.CROSS_DOMAIN_MESSENGER_ABI = [
    "function relayMessage(uint256 _nonce, address _sender, address _target, uint256 _value, uint256 _minGasLimit, bytes _message) payable",
    "function successfulMessages(bytes32) view returns (bool)",
    "function failedMessages(bytes32) view returns (bool)",
    "function portal() view returns (address)",
    "function PORTAL() view returns (address)",
    "function paused() view returns (bool)",
    "event SentMessage(address indexed target, address sender, bytes message, uint256 messageNonce, uint256 gasLimit)",
    "event SentMessageExtension1(address indexed sender, uint256 value)",
    "event RelayedMessage(bytes32 indexed msgHash)",
    "event FailedRelayedMessage(bytes32 indexed msgHash)",
];
/** L2ToL1MessagePasser (predeploy 0x4200…0016). */
exports.L2_TO_L1_MESSAGE_PASSER_ABI = [
    "function sentMessages(bytes32) view returns (bool)",
    "event MessagePassed(uint256 indexed nonce, address indexed sender, address indexed target, uint256 value, uint256 gasLimit, bytes data, bytes32 withdrawalHash)",
];
/** OptimismPortal2: what a read of a withdrawal's stage needs, and the probe of a newer generation. */
exports.OPTIMISM_PORTAL_ABI = [
    "function provenWithdrawals(bytes32, address) view returns (address disputeGameProxy, uint64 timestamp)",
    "function finalizedWithdrawals(bytes32) view returns (bool)",
    "function numProofSubmitters(bytes32) view returns (uint256)",
    "function proofSubmitters(bytes32, uint256) view returns (address)",
    "function disputeGameFactory() view returns (address)",
    "function disputeGameBlacklist(address) view returns (bool)",
    "function respectedGameType() view returns (uint32)",
    "function proofMaturityDelaySeconds() view returns (uint256)",
    "function disputeGameFinalityDelaySeconds() view returns (uint256)",
    "function paused() view returns (bool)",
    "function version() view returns (string)",
    // op-contracts v9 (OptimismPortal2 6.x) only: its presence marks the newer generation
    "function anchorStateRegistry() view returns (address)",
    "event WithdrawalProven(bytes32 indexed withdrawalHash, address indexed from, address indexed to)",
    "event WithdrawalFinalized(bytes32 indexed withdrawalHash, bool success)",
];
/** A dispute game, as far as the stage of a proof needs it. */
exports.DISPUTE_GAME_ABI = [
    "function status() view returns (uint8)",
    "function resolvedAt() view returns (uint64)",
];
/** The OP Stack contracts by name: decoded like the EDMA contracts (`decodeLog(log, "StandardBridge")`). */
exports.OP_STACK_ABIS = {
    StandardBridge: exports.STANDARD_BRIDGE_ABI,
    CrossDomainMessenger: exports.CROSS_DOMAIN_MESSENGER_ABI,
    L2ToL1MessagePasser: exports.L2_TO_L1_MESSAGE_PASSER_ABI,
    OptimismPortal2: exports.OPTIMISM_PORTAL_ABI,
};
/** Names of `DisputeGame.status()`. */
exports.GAME_STATUS = ["IN_PROGRESS", "CHALLENGER_WINS", "DEFENDER_WINS"];
const coder = ethers_1.ethers.AbiCoder.defaultAbiCoder();
const passerInterface = new ethers_1.ethers.Interface(exports.L2_TO_L1_MESSAGE_PASSER_ABI);
const messengerInterface = new ethers_1.ethers.Interface(exports.CROSS_DOMAIN_MESSENGER_ABI);
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
/** Hashing.hashWithdrawal: keccak256(abi.encode(nonce, sender, target, value, gasLimit, data)). */
function hashWithdrawal(w) {
    return ethers_1.ethers.keccak256(coder.encode(["uint256", "address", "address", "uint256", "uint256", "bytes"], [w.nonce, w.sender, w.target, w.value, w.gasLimit, w.data]));
}
/** Encoding.decodeVersionedNonce: the top 16 bits are the message version. */
function decodeVersionedNonce(nonce) {
    const n = BigInt(nonce);
    return { version: Number(n >> 240n), nonce: n & ((1n << 240n) - 1n) };
}
/** Hashing.hashCrossDomainMessageV1: keccak256 of the `relayMessage` calldata. */
function hashCrossDomainMessage(m) {
    return ethers_1.ethers.keccak256(messengerInterface.encodeFunctionData("relayMessage", [m.nonce, m.sender, m.target, m.value, m.minGasLimit, m.message]));
}
/** The cross-domain message inside a withdrawal sent by the L2 messenger; null for any other withdrawal. */
function decodeWithdrawalMessage(w) {
    if (!same(w.sender, exports.L2_CROSS_DOMAIN_MESSENGER))
        return null;
    let d;
    try {
        d = messengerInterface.decodeFunctionData("relayMessage", w.data);
    }
    catch {
        return null;
    }
    return {
        nonce: d[0],
        sender: ethers_1.ethers.getAddress(d[1]),
        target: ethers_1.ethers.getAddress(d[2]),
        value: d[3],
        minGasLimit: d[4],
        message: d[5],
        messageHash: ethers_1.ethers.keccak256(w.data),
        version: decodeVersionedNonce(d[0]).version,
    };
}
/**
 * Every withdrawal a transaction initiated: its MessagePassed logs in order, each with the hash
 * recomputed (a mismatch with the event's own hash throws) and the message inside.
 */
function parseWithdrawals(receipt) {
    const out = [];
    for (const log of receipt.logs) {
        if (!same(log.address, exports.L2_TO_L1_MESSAGE_PASSER))
            continue;
        let parsed;
        try {
            parsed = passerInterface.parseLog({ topics: [...log.topics], data: log.data });
        }
        catch {
            parsed = null;
        }
        if (!parsed || parsed.name !== "MessagePassed")
            continue;
        const a = parsed.args;
        const withdrawal = {
            nonce: a.nonce,
            sender: ethers_1.ethers.getAddress(a.sender),
            target: ethers_1.ethers.getAddress(a.target),
            value: a.value,
            gasLimit: a.gasLimit,
            data: a.data,
        };
        const withdrawalHash = hashWithdrawal(withdrawal);
        if (withdrawalHash !== a.withdrawalHash) {
            throw new Error(`MessagePassed: computed withdrawal hash ${withdrawalHash} differs from the event's ${a.withdrawalHash}`);
        }
        out.push({
            withdrawal,
            withdrawalHash,
            message: decodeWithdrawalMessage(withdrawal),
            logIndex: Number(log.index ?? log.logIndex ?? 0),
        });
    }
    return out;
}
/**
 * The stage on L1 of every withdrawal an L2 transaction initiated, from read-only calls.
 *
 * `source` is the L2 transaction hash (then `l2` must be given) or its receipt. `l1` is a
 * provider (or signer) of the L1. Nothing is sent. The withdrawal's target is the
 * L1CrossDomainMessenger; the portal is asked from it (`portal()`, else `PORTAL()`) unless
 * given.
 *
 * Supported: the OptimismPortal2 of October 2024 (the devnet; it keeps the proofs, the game
 * blacklist and `finalizedWithdrawals` itself). A portal of op-contracts v9 (it names an
 * AnchorStateRegistry, which decides which games count) is recognised and answered with
 * `stage: "unknown"` and the reason, never with a guess; use script/relay there.
 */
async function withdrawalStatus(source, l1, l2, options = {}) {
    let receipt;
    if (typeof source === "string") {
        if (!l2)
            throw new Error("withdrawalStatus: give an L2 provider to read the receipt of " + source);
        receipt = await l2.getTransactionReceipt(source);
        if (!receipt)
            throw new Error(`withdrawalStatus: no receipt on L2 for ${source} (not mined, or another chain)`);
    }
    else {
        receipt = source;
    }
    const items = parseWithdrawals(receipt);
    if (items.length === 0)
        throw new Error("withdrawalStatus: the transaction initiated no withdrawal (no MessagePassed log)");
    const at = { blockTag: options.blockTag ?? "latest" };
    const out = [];
    for (const item of items)
        out.push(await readStage(item, l1, options.portal, at));
    return out;
}
async function tryCall(fn) {
    try {
        return { ok: true, value: await fn() };
    }
    catch (error) {
        return { ok: false, error };
    }
}
async function readStage(item, l1, portalGiven, at) {
    const base = {
        ...item,
        stage: "unknown",
        reason: "",
        portal: null,
        generation: null,
        proofs: [],
        finalized: null,
        relayed: null,
        failed: null,
    };
    const unknown = (reason) => ({ ...base, stage: "unknown", reason });
    // The portal: given, or asked from the L1 messenger (the withdrawal's target).
    let portalAddr = portalGiven ? ethers_1.ethers.getAddress(portalGiven) : null;
    const messenger = new ethers_1.ethers.Contract(item.withdrawal.target, exports.CROSS_DOMAIN_MESSENGER_ABI, l1);
    if (!portalAddr) {
        for (const getter of ["portal", "PORTAL"]) {
            const r = await tryCall(() => messenger.getFunction(getter).staticCall(at));
            if (r.ok && r.value && r.value !== ethers_1.ethers.ZeroAddress) {
                portalAddr = ethers_1.ethers.getAddress(r.value);
                break;
            }
        }
        if (!portalAddr) {
            return unknown(`the withdrawal's target ${item.withdrawal.target} answers neither portal() nor PORTAL() on this L1: it is not the L1CrossDomainMessenger of this rollup, or the L1 is another chain`);
        }
    }
    base.portal = portalAddr;
    const portal = new ethers_1.ethers.Contract(portalAddr, exports.OPTIMISM_PORTAL_ABI, l1);
    // Which generation: a v9 portal names an AnchorStateRegistry.
    const asr = await tryCall(() => portal.getFunction("anchorStateRegistry").staticCall(at));
    if (asr.ok && asr.value && asr.value !== ethers_1.ethers.ZeroAddress) {
        base.generation = "registry";
        const version = await tryCall(() => portal.getFunction("version").staticCall(at));
        return unknown(`the portal ${portalAddr}${version.ok ? ` (version ${version.value})` : ""} is of a newer generation (op-contracts v9: an AnchorStateRegistry at ${asr.value} decides which dispute games count). The SDK reads only the October 2024 OptimismPortal2; use script/relay for this chain`);
    }
    const factory = await tryCall(() => portal.getFunction("disputeGameFactory").staticCall(at));
    if (!factory.ok) {
        return unknown(`${portalAddr} has no disputeGameFactory(): not an OptimismPortal2 with dispute games (a legacy L2OutputOracle portal, or not a portal)`);
    }
    base.generation = "portal";
    const h = item.withdrawalHash;
    const finalized = (await portal.getFunction("finalizedWithdrawals").staticCall(h, at));
    base.finalized = finalized;
    if (item.message) {
        const [relayed, failed] = await Promise.all([
            messenger.getFunction("successfulMessages").staticCall(item.message.messageHash, at),
            messenger.getFunction("failedMessages").staticCall(item.message.messageHash, at),
        ]);
        base.relayed = relayed;
        base.failed = failed;
    }
    if (finalized) {
        if (!item.message)
            return { ...base, stage: "finalized", reason: "finalized on L1 (a withdrawal without a cross-domain message)" };
        if (base.relayed)
            return { ...base, stage: "finalized", reason: "finalized on L1 and its message was relayed successfully" };
        if (base.failed) {
            return {
                ...base,
                stage: "failed-replayable",
                reason: "finalized on L1, but the message's call reverted there (FailedRelayedMessage); anyone can replay it with relayMessage on the L1 messenger, with the same arguments, once the cause is gone",
            };
        }
        return unknown("finalized on the portal, but the L1 messenger records the message neither as relayed nor as failed (the messenger's own call reverted, e.g. an unsafe target): it cannot be replayed");
    }
    if (base.relayed) {
        // A message can be relayed by a second withdrawal carrying the same message; not this one.
        return unknown("the message is recorded as relayed on L1 although this withdrawal is not finalized");
    }
    // Not finalized: proven?
    const n = Number(await portal.getFunction("numProofSubmitters").staticCall(h, at));
    const proofs = [];
    for (let i = n - 1; i >= 0 && proofs.length < 16; i--) {
        const who = ethers_1.ethers.getAddress((await portal.getFunction("proofSubmitters").staticCall(h, i, at)));
        if (proofs.some((p) => p.submitter === who))
            continue;
        const [game, timestamp] = (await portal.getFunction("provenWithdrawals").staticCall(h, who, at));
        if (timestamp === 0n)
            continue;
        const gameContract = new ethers_1.ethers.Contract(game, exports.DISPUTE_GAME_ABI, l1);
        const [statusRaw, blacklisted] = await Promise.all([
            gameContract.getFunction("status").staticCall(at),
            portal.getFunction("disputeGameBlacklist").staticCall(game, at),
        ]);
        const status = Number(statusRaw);
        proofs.push({
            submitter: who,
            game: ethers_1.ethers.getAddress(game),
            timestamp,
            gameStatus: exports.GAME_STATUS[status] ?? `UNKNOWN(${status})`,
            blacklisted,
            usable: status !== 1 && !blacklisted,
        });
    }
    proofs.sort((a, b) => Number(b.usable) - Number(a.usable));
    base.proofs = proofs;
    if (proofs.length === 0)
        return { ...base, stage: "not-proven", reason: "not proven on L1 yet (prove it against a dispute game that covers its L2 block)" };
    if (proofs[0].usable) {
        return {
            ...base,
            stage: "proven",
            reason: `proven against game ${proofs[0].game} (${proofs[0].gameStatus}); not finalized yet: it can be finalized once the game is resolved for the defender and the delays have passed`,
        };
    }
    return {
        ...base,
        stage: "proven",
        reason: `proven only against unusable games (${proofs.map((p) => `${p.game}: ${p.blacklisted ? "blacklisted" : p.gameStatus}`).join(", ")}): it must be proven again`,
    };
}
//# sourceMappingURL=opstack.js.map