"use strict";
// ── The bridge tokens: EDSD on Ethereum, EDM on EDMA L2 ────────────────────────
// Both tokens cross through the rollup's own (canonical) OP Stack StandardBridge; nothing here
// is a bridge (packages/contracts/script/bridge/README.md).
//   EdsdBridgeClient  EDSD (native on L2) ↔ L1EDSD on Ethereum: bridge out and back, every
//                     documented foot-gun refused before anything is sent, escrow vs L1 supply.
//   EdmClient         L2EDM (EDM bridged from Ethereum, with a holder burn) and the
//                     L1EDMBurnLedger: balances, burn, counters, reportBurned, the ledger, and a
//                     consistency check across the two chains.
// Each client takes one runner per chain ({ l2, l1 }); a method that needs a chain it was not
// given says so. Hardhat (one chain) passes the same runner twice.
Object.defineProperty(exports, "__esModule", { value: true });
exports.EdmClient = exports.BridgeRefusedError = exports.EdsdBridgeClient = void 0;
const ethers_1 = require("ethers");
const base_1 = require("./base");
const decode_1 = require("./decode");
const deployment_1 = require("./deployment");
const opstack_1 = require("./opstack");
const types_1 = require("./types");
const OPTIMISM_MINTABLE_ERC20_ID = "0xec4fc8e3";
function runnerOf(side, runners, what) {
    const r = runners[side];
    if (!r)
        throw new Error(`${what} needs the ${side === "l1" ? "L1 (Ethereum)" : "L2 (EDMA)"} runner: this client was built without it`);
    return r;
}
async function addressOf(runner, what) {
    if (!(0, base_1.canWrite)(runner))
        throw new Error(`${what} needs a signer: this client's runner is read-only`);
    return ethers_1.ethers.getAddress(await runner.getAddress());
}
async function signerAddress(runner) {
    if (!runner || !(0, base_1.canWrite)(runner))
        return null;
    return ethers_1.ethers.getAddress(await runner.getAddress());
}
function units(amount, decimals) {
    return ethers_1.ethers.formatUnits(amount, decimals);
}
function conclude(problems, warnings, from) {
    const first = problems[0];
    return { ok: problems.length === 0, errorName: first ? first.errorName : "", reason: first ? first.reason : "", problems, warnings, from };
}
async function hasCode(runner, address) {
    const provider = runner.provider;
    if (!provider)
        throw new Error("the runner has no provider");
    return (await provider.getCode(address)) !== "0x";
}
/** Send through a contract, wait, decode the events, and also return the receipt's logs. */
function send(contract, label, method, args, book, write) {
    return (0, base_1.sendTxWithLogs)(contract, label, method, args, book, write);
}
/**
 * USDvf between EDMA L2 and Ethereum through the canonical StandardBridge.
 *
 * L2 → L1 (`bridgeToL1`): approve the L2StandardBridge, then `bridgeERC20` / `bridgeERC20To`
 * (EDSD, L1EDSD, …). The bridge takes the USDvf with `transferFrom` and escrows it; after the
 * withdrawal is proven and finalized on Ethereum (`withdrawalStatus`) the L1StandardBridge mints
 * L1EDSD. L1 → L2 (`bridgeToL2`): `bridgeERC20[To]` (L1EDSD, USDvf, …) on the L1StandardBridge;
 * no approval, the bridge burns from the caller; the L2 bridge then releases the escrowed USDvf.
 *
 * Refused before anything is sent (`{ skipChecks: true }` sends anyway): a remote token that is
 * not this pair's L1EDSD (the USDvf would be escrowed under another pair and never released), a
 * recipient that cannot receive (zero, the EDSD contract, the token or bridge contracts), more
 * than the FREE balance (`freeBalanceOf`: locked USDvf cannot leave), USDvf paused, L1EDSD paused
 * for the return leg, `bridgeERC20` from a contract, and — while USDvf is in its closed loop
 * (decision D-30, `transfersOpen() == false`) — every bridge-out: the L2StandardBridge cannot be
 * a participant, so its pull reverts `RecipientNotParticipant` (`checkBridgeToL1` names it).
 * A deployment made closed has no L1EDSD (`bridge.L1EDSD: null`): `fromDeployment` then throws
 * `EdsdNotBridgedError` instead of building a client.
 */
class EdsdBridgeClient {
    /**
     * A copy of this client whose transactions (on either chain) use `options`: nonce, gas,
     * fees, confirmations, finality (see `WriteOptions`). A `nonce` is used by the first
     * transaction and counted up by each one after it (an approve and a bridge call are two).
     */
    withTxOptions(options) {
        return (0, base_1.cloneWithWriteState)(this, (0, base_1.writeStateOf)(this.writeState, options));
    }
    constructor(addresses, runners) {
        this.book = {};
        this.addresses = {
            edsd: ethers_1.ethers.getAddress(addresses.edsd),
            l1Edsd: ethers_1.ethers.getAddress(addresses.l1Edsd),
            l2Bridge: ethers_1.ethers.getAddress(addresses.l2Bridge ?? opstack_1.L2_STANDARD_BRIDGE),
            l1Bridge: addresses.l1Bridge ? ethers_1.ethers.getAddress(addresses.l1Bridge) : undefined,
        };
        this.runners = runners;
        this.book[this.addresses.edsd] = "EDSD";
        this.book[this.addresses.l1Edsd] = "L1EDSD";
        this.book[this.addresses.l2Bridge] = "StandardBridge";
        this.book[ethers_1.ethers.getAddress(opstack_1.L2_CROSS_DOMAIN_MESSENGER)] = "CrossDomainMessenger";
        this.book[ethers_1.ethers.getAddress(opstack_1.L2_TO_L1_MESSAGE_PASSER)] = "L2ToL1MessagePasser";
        if (this.addresses.l1Bridge)
            this.book[this.addresses.l1Bridge] = "StandardBridge";
    }
    /**
     * From the address file: USDvf (`bridge.edsd.l2Token`, else `contracts.EDSD`), L1EDSD
     * (`bridge.L1EDSD`, else `bridge.edsd.l1Token`), `bridge.l2StandardBridge`,
     * `bridge.l1StandardBridge`. A missing key throws a `DeploymentKeyError` naming it; a
     * deployment where USDvf is not bridged (`bridge.L1EDSD: null`, the closed loop of D-30)
     * throws `EdsdNotBridgedError` (a `DeploymentKeyError` too).
     */
    static fromDeployment(deployment, runners) {
        return new EdsdBridgeClient((0, deployment_1.edsdBridgeAddressesFromDeployment)(deployment), runners);
    }
    // ─── Contracts ──────────────────────────────────────────────────────────────
    edsd() {
        return (0, base_1.contractOf)("EDSD", this.addresses.edsd, runnerOf("l2", this.runners, "EDSD"));
    }
    l1Edsd() {
        return (0, base_1.contractOf)("L1EDSD", this.addresses.l1Edsd, runnerOf("l1", this.runners, "L1EDSD"));
    }
    l2Bridge() {
        return (0, base_1.contractOf)("StandardBridge", this.addresses.l2Bridge, runnerOf("l2", this.runners, "the L2StandardBridge"));
    }
    /** The L1StandardBridge: the address given, else `L1EDSD.BRIDGE()` (read once). */
    async l1BridgeAddress() {
        if (this.addresses.l1Bridge)
            return this.addresses.l1Bridge;
        if (!this.cachedL1Bridge) {
            this.cachedL1Bridge = ethers_1.ethers.getAddress(await (0, base_1.callView)(this.l1Edsd(), "L1EDSD", "BRIDGE", []));
            this.book[this.cachedL1Bridge] = "StandardBridge";
        }
        return this.cachedL1Bridge;
    }
    async l1Bridge() {
        return (0, base_1.contractOf)("StandardBridge", await this.l1BridgeAddress(), runnerOf("l1", this.runners, "the L1StandardBridge"));
    }
    // ─── Views ──────────────────────────────────────────────────────────────────
    /** USDvf escrowed by the L2StandardBridge for the pair: `deposits(EDSD, L1EDSD)`. */
    async escrow() {
        return (0, base_1.callView)(this.l2Bridge(), "L2StandardBridge", "deposits", [this.addresses.edsd, this.addresses.l1Edsd]);
    }
    /** L1EDSD.totalSupply() (USDvf on Ethereum). */
    async l1TotalSupply() {
        return (0, base_1.callView)(this.l1Edsd(), "L1EDSD", "totalSupply", []);
    }
    async l1BalanceOf(holder) {
        return (0, base_1.callView)(this.l1Edsd(), "L1EDSD", "balanceOf", [holder]);
    }
    /** USDvf a holder can move on L2 (and so bridge): balance minus locked. */
    async freeBalanceOf(holder) {
        return (0, base_1.callView)(this.edsd(), "EDSD", "freeBalanceOf", [holder]);
    }
    async edsdPaused() {
        return (0, base_1.callView)(this.edsd(), "EDSD", "paused", []);
    }
    async l1EdsdPaused() {
        return (0, base_1.callView)(this.l1Edsd(), "L1EDSD", "paused", []);
    }
    /**
     * The supply invariant: every L1EDSD is backed by one USDvf in the L2 escrow, so
     * `l1Supply <= escrow` always and `l1Supply == escrow` once nothing is in transit. Reads both
     * chains at their latest blocks.
     */
    async supplyCheck() {
        const [escrow, l1Supply] = await Promise.all([this.escrow(), this.l1TotalSupply()]);
        const difference = escrow - l1Supply;
        if (difference === 0n) {
            return { escrow, l1Supply, difference, status: "equal", ok: true, explanation: `L1 supply equals the escrow (${units(escrow, 6)} ${types_1.TOKEN_SYMBOL})` };
        }
        if (difference > 0n) {
            return {
                escrow, l1Supply, difference, status: "in-transit", ok: true,
                explanation: `${units(difference, 6)} ${types_1.TOKEN_SYMBOL} is escrowed on L2 without L1EDSD on Ethereum: withdrawals not yet finalized on L1 ` +
                    `(or failed there and waiting for a replay), or bridge-backs burned on L1 and not yet released on L2`,
            };
        }
        return {
            escrow, l1Supply, difference, status: "violated", ok: false,
            explanation: `L1EDSD supply ${units(l1Supply, 6)} is ABOVE the L2 escrow ${units(escrow, 6)}: L1EDSD exists that no escrowed USDvf backs`,
        };
    }
    // ─── L2 → L1 ────────────────────────────────────────────────────────────────
    /**
     * Would `bridgeToL1(amount, options)` be accepted and arrive? Reads both chains; nothing is
     * sent. `from` defaults to the L2 signer.
     */
    async checkBridgeToL1(amount, options = {}) {
        const l2 = runnerOf("l2", this.runners, "checkBridgeToL1");
        const from = options.from ? ethers_1.ethers.getAddress(options.from) : await signerAddress(l2);
        const problems = [];
        const warnings = [];
        const add = (errorName, reason) => problems.push({ errorName, reason });
        // 1. bridgeERC20 is for EOAs (the bridge's onlyEOA).
        if (from && options.to === undefined && (await hasCode(l2, from))) {
            add("Error", `${from} is a contract: bridgeERC20 reverts "StandardBridge: function can only be called from an EOA"; give a recipient (bridgeERC20To)`);
        }
        // 2. The remote token must be this pair's L1EDSD: the L2 bridge does not check it for a native token.
        await this.checkRemoteToken(add);
        // 3. The recipient on L1.
        const to = options.to !== undefined ? options.to : from;
        if (to)
            this.checkRecipient(to, "L1", add);
        // 4. EDSD itself (transferFrom inside the bridge call): pause, then the free balance.
        const edsd = this.edsd();
        const [paused, free, locked] = await Promise.all([
            (0, base_1.callView)(edsd, "EDSD", "paused", []),
            from ? (0, base_1.callView)(edsd, "EDSD", "freeBalanceOf", [from]) : Promise.resolve(null),
            from ? (0, base_1.callView)(edsd, "EDSD", "lockedOf", [from]) : Promise.resolve(null),
        ]);
        if (paused)
            add("EnforcedPause", "USDvf is paused: nothing can be bridged out until the admin unpauses it");
        // 5. The closed loop (D-30): the bridge pulls the USDvf to itself, so it must be able to receive.
        const [open, bridgeAdmitted] = await Promise.all([
            (0, base_1.callView)(edsd, "EDSD", "transfersOpen", []),
            (0, base_1.callView)(edsd, "EDSD", "isParticipant", [this.addresses.l2Bridge]),
        ]);
        if (!open && !bridgeAdmitted) {
            add("RecipientNotParticipant", `USDvf is in its closed loop (D-30): only participants can receive it, and the L2StandardBridge ${this.addresses.l2Bridge} ` +
                `is not one (the OP Stack predeploy can never be admitted), so its transferFrom reverts RecipientNotParticipant. ` +
                `Nothing can be bridged to Ethereum until the default admin calls openTransfers`);
        }
        if (from && free !== null && amount > free) {
            add(locked !== 0n ? "InsufficientFreeBalance" : "ERC20InsufficientBalance", `${from} has ${units(free, 6)} free ${types_1.TOKEN_SYMBOL}${locked ? ` (${units(locked, 6)} more is locked and cannot be bridged)` : ""}; ${units(amount, 6)} was asked for`);
        }
        // Warnings: delays on L1 (recoverable). Only for a pair that checked out.
        if (this.runners.l1 && !problems.some((p) => p.errorName === "WrongRemoteToken")) {
            if (await this.l1EdsdPaused()) {
                warnings.push("L1EDSD is paused on Ethereum: the mint will fail when the withdrawal is finalized; the message can be replayed after the unpause (the USDvf waits in the escrow)");
            }
        }
        return conclude(problems, warnings, from);
    }
    /** L2 → L1: approve (when short) and bridge. Refuses what `checkBridgeToL1` finds, unless `skipChecks`. */
    async bridgeToL1(amount, options = {}) {
        const l2 = runnerOf("l2", this.runners, "bridgeToL1");
        const from = await addressOf(l2, "bridgeToL1");
        if (!options.skipChecks) {
            const check = await this.checkBridgeToL1(amount, { ...options, from });
            if (!check.ok)
                throw new BridgeRefusedError("bridgeToL1", check);
        }
        const edsd = this.edsd();
        let approveTxHash = null;
        const allowance = await (0, base_1.callView)(edsd, "EDSD", "allowance", [from, this.addresses.l2Bridge]);
        if (allowance < amount) {
            approveTxHash = (await send(edsd, "EDSD", "approve", [this.addresses.l2Bridge, amount], this.book, this.writeState)).txHash;
        }
        const gas = options.minGasLimit ?? opstack_1.DEFAULT_BRIDGE_GAS_LIMIT;
        const extra = options.extraData ?? "0x";
        const bridge = this.l2Bridge();
        const to = options.to !== undefined ? ethers_1.ethers.getAddress(options.to) : from;
        const tx = options.to === undefined
            ? await send(bridge, "L2StandardBridge", "bridgeERC20", [this.addresses.edsd, this.addresses.l1Edsd, amount, gas, extra], this.book, this.writeState)
            : await send(bridge, "L2StandardBridge", "bridgeERC20To", [this.addresses.edsd, this.addresses.l1Edsd, to, amount, gas, extra], this.book, this.writeState);
        return { txHash: tx.txHash, blockNumber: tx.blockNumber, blockHash: tx.blockHash, events: tx.events, approveTxHash, from, to, amount, withdrawals: (0, opstack_1.parseWithdrawals)(tx) };
    }
    // ─── L1 → L2 ────────────────────────────────────────────────────────────────
    /** Would `bridgeToL2(amount, options)` be accepted and arrive? `from` defaults to the L1 signer. */
    async checkBridgeToL2(amount, options = {}) {
        const l1 = runnerOf("l1", this.runners, "checkBridgeToL2");
        const from = options.from ? ethers_1.ethers.getAddress(options.from) : await signerAddress(l1);
        const problems = [];
        const warnings = [];
        const add = (errorName, reason) => problems.push({ errorName, reason });
        if (from && options.to === undefined && (await hasCode(l1, from))) {
            add("Error", `${from} is a contract: bridgeERC20 reverts "StandardBridge: function can only be called from an EOA"; give a recipient (bridgeERC20To)`);
        }
        // On L1 the bridge checks the pair itself (L1EDSD is an OptimismMintableERC20).
        const remote = ethers_1.ethers.getAddress(await (0, base_1.callView)(this.l1Edsd(), "L1EDSD", "remoteToken", []));
        if (remote !== this.addresses.edsd) {
            add("Error", `L1EDSD ${this.addresses.l1Edsd} is paired with ${remote}, not with USDvf ${this.addresses.edsd}: the L1 bridge reverts "StandardBridge: wrong remote token for Optimism Mintable ERC20 local token"`);
        }
        const to = options.to !== undefined ? options.to : from;
        if (to)
            this.checkRecipient(to, "L2", add);
        const l1Edsd = this.l1Edsd();
        const [paused, balance] = await Promise.all([
            (0, base_1.callView)(l1Edsd, "L1EDSD", "paused", []),
            from ? (0, base_1.callView)(l1Edsd, "L1EDSD", "balanceOf", [from]) : Promise.resolve(null),
        ]);
        if (paused)
            add("EnforcedPause", "L1EDSD is paused: the bridge cannot burn it, nothing can be bridged back until the admin unpauses it");
        if (from && balance !== null && amount > balance) {
            add("ERC20InsufficientBalance", `${from} holds ${units(balance, 6)} L1EDSD; ${units(amount, 6)} was asked for`);
        }
        if (this.runners.l2 && (await this.edsdPaused())) {
            warnings.push("USDvf is paused on L2: the release from the escrow will fail when the deposit lands; anyone can replay the message on the L2 messenger after the unpause");
        }
        if (this.runners.l2 && to && ethers_1.ethers.isAddress(to) && ethers_1.ethers.getAddress(to) !== ethers_1.ethers.ZeroAddress) {
            const edsd = this.edsd();
            const [open, admitted] = await Promise.all([
                (0, base_1.callView)(edsd, "EDSD", "transfersOpen", []),
                (0, base_1.callView)(edsd, "EDSD", "isParticipant", [to]),
            ]);
            if (!open && !admitted) {
                warnings.push(`USDvf is in its closed loop (D-30) and ${ethers_1.ethers.getAddress(to)} is not a participant: the release from the escrow will revert ` +
                    `RecipientNotParticipant when the deposit lands; anyone can replay the message on the L2 messenger once the recipient is admitted or transfers are opened`);
            }
        }
        return conclude(problems, warnings, from);
    }
    /** L1 → L2: `bridgeERC20[To](L1EDSD, EDSD, …)` on the L1StandardBridge (no approval: it burns). */
    async bridgeToL2(amount, options = {}) {
        const l1 = runnerOf("l1", this.runners, "bridgeToL2");
        const from = await addressOf(l1, "bridgeToL2");
        if (!options.skipChecks) {
            const check = await this.checkBridgeToL2(amount, { ...options, from });
            if (!check.ok)
                throw new BridgeRefusedError("bridgeToL2", check);
        }
        const gas = options.minGasLimit ?? opstack_1.DEFAULT_DEPOSIT_GAS_LIMIT;
        const extra = options.extraData ?? "0x";
        const bridge = await this.l1Bridge();
        const to = options.to !== undefined ? ethers_1.ethers.getAddress(options.to) : from;
        const tx = options.to === undefined
            ? await send(bridge, "L1StandardBridge", "bridgeERC20", [this.addresses.l1Edsd, this.addresses.edsd, amount, gas, extra], this.book, this.writeState)
            : await send(bridge, "L1StandardBridge", "bridgeERC20To", [this.addresses.l1Edsd, this.addresses.edsd, to, amount, gas, extra], this.book, this.writeState);
        return { txHash: tx.txHash, blockNumber: tx.blockNumber, blockHash: tx.blockHash, events: tx.events, approveTxHash: null, from, to, amount, withdrawals: [] };
    }
    // ─── Withdrawals and events ─────────────────────────────────────────────────
    /** The stage on L1 of the withdrawal(s) an L2 transaction (e.g. `bridgeToL1`) initiated. See `withdrawalStatus`. */
    async withdrawalStatus(l2TxHash, options = {}) {
        const l2 = runnerOf("l2", this.runners, "withdrawalStatus");
        return (0, opstack_1.withdrawalStatus)(l2TxHash, runnerOf("l1", this.runners, "withdrawalStatus"), l2.provider, options);
    }
    /** Decode a receipt's logs: USDvf, L1EDSD, the bridges, the messengers, the message passer. */
    decodeEvents(receipt) {
        return (0, decode_1.decodeLogs)(receipt.logs, this.book);
    }
    // ─── Checks shared by both directions ───────────────────────────────────────
    async checkRemoteToken(add) {
        if (!this.runners.l1) {
            add("RemoteTokenNotVerified", `no L1 runner: cannot check that ${this.addresses.l1Edsd} is the L1EDSD of USDvf. A wrong remote token strands the USDvf in the L2 escrow for good; give the L1 provider (or skipChecks)`);
            return;
        }
        const l1Edsd = this.l1Edsd();
        const l1 = this.runners.l1;
        if (!(await hasCode(l1, this.addresses.l1Edsd))) {
            add("WrongRemoteToken", `${this.addresses.l1Edsd} has no code on L1: the USDvf would be escrowed for a token that does not exist and never released`);
            return;
        }
        let remote = null;
        let mintable = false;
        try {
            [remote, mintable] = await Promise.all([
                l1Edsd.getFunction("remoteToken").staticCall().then((a) => ethers_1.ethers.getAddress(a)),
                l1Edsd.getFunction("supportsInterface").staticCall(OPTIMISM_MINTABLE_ERC20_ID),
            ]);
        }
        catch {
            remote = null;
        }
        if (remote === null || !mintable) {
            add("WrongRemoteToken", `${this.addresses.l1Edsd} on L1 is not an OptimismMintableERC20: the USDvf would be escrowed and never released`);
            return;
        }
        if (remote !== this.addresses.edsd) {
            add("WrongRemoteToken", `${this.addresses.l1Edsd} on L1 is paired with ${remote}, not with USDvf ${this.addresses.edsd}: the USDvf would be escrowed under another pair and never released`);
            return;
        }
        const tokenBridge = ethers_1.ethers.getAddress(await (0, base_1.callView)(l1Edsd, "L1EDSD", "BRIDGE", []));
        if (this.addresses.l1Bridge && tokenBridge !== this.addresses.l1Bridge) {
            add("WrongRemoteToken", `L1EDSD is minted by ${tokenBridge}, not by the L1StandardBridge ${this.addresses.l1Bridge} given to this client`);
            return;
        }
        // The L1 bridge must be the other side of this L2 bridge.
        try {
            const other = ethers_1.ethers.getAddress(await (0, base_1.contractOf)("StandardBridge", tokenBridge, l1).getFunction("otherBridge").staticCall());
            if (other !== this.addresses.l2Bridge) {
                add("WrongRemoteToken", `L1EDSD's bridge ${tokenBridge} is paired with ${other} on L2, not with ${this.addresses.l2Bridge}: it is another rollup's bridge`);
            }
        }
        catch {
            add("WrongRemoteToken", `L1EDSD's bridge ${tokenBridge} does not answer otherBridge(): not an OP Stack StandardBridge`);
        }
    }
    checkRecipient(to, side, add) {
        if (!ethers_1.ethers.isAddress(to)) {
            add("UnsafeRecipient", `${to} is not an address`);
            return;
        }
        const a = ethers_1.ethers.getAddress(to);
        if (a === ethers_1.ethers.ZeroAddress) {
            add("UnsafeRecipient", side === "L1"
                ? "the recipient is the zero address: the mint on L1 reverts (ERC20InvalidReceiver) at every replay; the USDvf stays in the escrow for good"
                : "the recipient is the zero address: the L1EDSD is burned, and the release on L2 reverts (ERC20InvalidReceiver) at every replay");
            return;
        }
        if (a === this.addresses.edsd) {
            add("UnsafeRecipient", side === "L2"
                ? "the recipient is the EDSD contract: the L1EDSD is burned, and the release on L2 reverts (InvalidRecipient) at every replay"
                : "the recipient is the EDSD contract's address: nobody controls it on Ethereum");
            return;
        }
        const contracts = {
            [this.addresses.l1Edsd]: "the L1EDSD contract",
            [this.addresses.l2Bridge]: "the L2StandardBridge",
        };
        if (this.addresses.l1Bridge)
            contracts[this.addresses.l1Bridge] = "the L1StandardBridge";
        if (this.cachedL1Bridge)
            contracts[this.cachedL1Bridge] = "the L1StandardBridge";
        if (contracts[a])
            add("UnsafeRecipient", `the recipient is ${contracts[a]}: the tokens would be stuck there for good`);
    }
}
exports.EdsdBridgeClient = EdsdBridgeClient;
/** Thrown by `bridgeToL1` / `bridgeToL2` / `EdmClient` writes when the client-side checks refuse; nothing was sent. */
class BridgeRefusedError extends Error {
    constructor(method, preflight) {
        super(`${method} refused before sending: ${preflight.errorName}: ${preflight.reason}`);
        this.name = "BridgeRefusedError";
        this.method = method;
        this.preflight = preflight;
        this.errorName = preflight.errorName;
    }
}
exports.BridgeRefusedError = BridgeRefusedError;
/**
 * EDM on EDMA L2 (`L2EDM`) and how much of it was burned, as Ethereum knows it
 * (`L1EDMBurnLedger`). A holder's `burn` destroys EDM on L2 for good; the EDM that backed it
 * stays in the L1StandardBridge for ever. `reportBurned` sends `totalBurned` to the ledger
 * through the L2 messenger; it arrives after the withdrawal is proven and finalized.
 */
class EdmClient {
    /** A copy of this client whose transactions use `options` (see `EdsdBridgeClient.withTxOptions`). */
    withTxOptions(options) {
        return (0, base_1.cloneWithWriteState)(this, (0, base_1.writeStateOf)(this.writeState, options));
    }
    constructor(addresses, runners) {
        this.book = {};
        this.addresses = {
            l2Edm: ethers_1.ethers.getAddress(addresses.l2Edm),
            ledger: addresses.ledger ? ethers_1.ethers.getAddress(addresses.ledger) : undefined,
        };
        this.runners = runners;
        this.book[this.addresses.l2Edm] = "L2EDM";
        if (this.addresses.ledger)
            this.book[this.addresses.ledger] = "L1EDMBurnLedger";
        this.book[ethers_1.ethers.getAddress(opstack_1.L2_CROSS_DOMAIN_MESSENGER)] = "CrossDomainMessenger";
        this.book[ethers_1.ethers.getAddress(opstack_1.L2_TO_L1_MESSAGE_PASSER)] = "L2ToL1MessagePasser";
    }
    /**
     * From the address file: L2EDM (`bridge.L2EDM`, else `bridge.edm.l2Token`) and the ledger
     * (`bridge.L1EDMBurnLedger`, else `bridge.edm.ledger`; optional). A missing key throws a
     * `DeploymentKeyError` naming it.
     */
    static fromDeployment(deployment, runners) {
        const a = (0, deployment_1.edmAddressesFromDeployment)(deployment);
        return new EdmClient({ l2Edm: a.l2Edm, ledger: a.ledger }, runners);
    }
    l2Edm() {
        return (0, base_1.contractOf)("L2EDM", this.addresses.l2Edm, runnerOf("l2", this.runners, "L2EDM"));
    }
    /** The ledger's address: the one given, else `L2EDM.BURN_LEDGER()`; null when L2EDM mirrors to none. */
    async ledgerAddress() {
        if (this.addresses.ledger)
            return this.addresses.ledger;
        if (this.cachedLedger === undefined) {
            const a = ethers_1.ethers.getAddress(await (0, base_1.callView)(this.l2Edm(), "L2EDM", "BURN_LEDGER", []));
            this.cachedLedger = a === ethers_1.ethers.ZeroAddress ? null : a;
            if (this.cachedLedger)
                this.book[this.cachedLedger] = "L1EDMBurnLedger";
        }
        return this.cachedLedger;
    }
    async ledger() {
        const a = await this.ledgerAddress();
        if (!a)
            throw new Error("L2EDM has no burn ledger (BURN_LEDGER is zero): the counter is not mirrored to Ethereum");
        return (0, base_1.contractOf)("L1EDMBurnLedger", a, runnerOf("l1", this.runners, "L1EDMBurnLedger"));
    }
    // ─── L2 reads ───────────────────────────────────────────────────────────────
    async balanceOf(holder) {
        return (0, base_1.callView)(this.l2Edm(), "L2EDM", "balanceOf", [holder]);
    }
    async totalSupply() {
        return (0, base_1.callView)(this.l2Edm(), "L2EDM", "totalSupply", []);
    }
    async counters() {
        const c = this.l2Edm();
        const [totalSupply, totalBurned, totalBridgedIn, totalBridgedOut, lastReportedBurned] = await Promise.all(["totalSupply", "totalBurned", "totalBridgedIn", "totalBridgedOut", "lastReportedBurned"].map((m) => (0, base_1.callView)(c, "L2EDM", m, [])));
        return { totalSupply, totalBurned, totalBridgedIn, totalBridgedOut, lastReportedBurned };
    }
    /** `reportBurned`'s accepted range, read from the contract (MIN/MAX_REPORT_GAS_LIMIT; cached). */
    async reportGasLimits() {
        if (!this.cachedLimits) {
            const c = this.l2Edm();
            const [min, max] = await Promise.all([(0, base_1.callView)(c, "L2EDM", "MIN_REPORT_GAS_LIMIT", []), (0, base_1.callView)(c, "L2EDM", "MAX_REPORT_GAS_LIMIT", [])]);
            this.cachedLimits = { min: Number(min), max: Number(max) };
        }
        return this.cachedLimits;
    }
    // ─── Burn ───────────────────────────────────────────────────────────────────
    /** Would `burn(amount)` (or `burnFrom(account, amount)` when `account` is not the caller) pass? */
    async checkBurn(amount, options = {}) {
        const l2 = runnerOf("l2", this.runners, "checkBurn");
        const from = options.from ? ethers_1.ethers.getAddress(options.from) : await signerAddress(l2);
        const account = options.account ? ethers_1.ethers.getAddress(options.account) : from;
        const problems = [];
        const add = (errorName, reason) => problems.push({ errorName, reason });
        const c = this.l2Edm();
        if (account && from && account !== from) {
            const allowance = await (0, base_1.callView)(c, "L2EDM", "allowance", [account, from]);
            if (allowance < amount) {
                add("ERC20InsufficientAllowance", `${account} approved ${from} for ${units(allowance, 18)} EDM; ${units(amount, 18)} is needed`);
            }
        }
        if (amount === 0n)
            add("ZeroAmount", "the amount is zero");
        if (account) {
            const balance = await (0, base_1.callView)(c, "L2EDM", "balanceOf", [account]);
            if (amount > balance)
                add("ERC20InsufficientBalance", `${account} holds ${units(balance, 18)} EDM; ${units(amount, 18)} was asked for`);
        }
        return conclude(problems, [], from);
    }
    /** Destroy the caller's EDM for good (`burn(uint256)`). */
    async burn(amount, options = {}) {
        return this.doBurn(null, amount, options);
    }
    /** Destroy `account`'s EDM for good with the caller's allowance (`burnFrom`). */
    async burnFrom(account, amount, options = {}) {
        return this.doBurn(ethers_1.ethers.getAddress(account), amount, options);
    }
    async doBurn(account, amount, options) {
        const l2 = runnerOf("l2", this.runners, "burn");
        const from = await addressOf(l2, "burn");
        if (!options.skipChecks) {
            const check = await this.checkBurn(amount, { from, account: account ?? from });
            if (!check.ok)
                throw new BridgeRefusedError(account ? "burnFrom" : "burn", check);
        }
        const tx = account
            ? await send(this.l2Edm(), "L2EDM", "burnFrom", [account, amount], this.book, this.writeState)
            : await send(this.l2Edm(), "L2EDM", "burn(uint256)", [amount], this.book, this.writeState);
        const e = tx.events.find((x) => x.name === "PermanentBurn");
        if (!e)
            throw new Error(`burn: transaction ${tx.txHash} has no PermanentBurn event`);
        return {
            txHash: tx.txHash, blockNumber: tx.blockNumber, blockHash: tx.blockHash, events: tx.events,
            account: e.args.account, amount: e.args.amount, totalBurned: e.args.totalBurned,
        };
    }
    // ─── Report to Ethereum ─────────────────────────────────────────────────────
    /** Would `reportBurned(minGasLimit)` pass? The default gas limit is the contract's minimum. */
    async checkReportBurned(minGasLimit) {
        const problems = [];
        const limits = await this.reportGasLimits();
        const ledgerOnL2 = ethers_1.ethers.getAddress(await (0, base_1.callView)(this.l2Edm(), "L2EDM", "BURN_LEDGER", []));
        if (ledgerOnL2 === ethers_1.ethers.ZeroAddress) {
            problems.push({ errorName: "LedgerNotSet", reason: "L2EDM was deployed without a burn ledger: the counter cannot be reported" });
        }
        const gas = minGasLimit ?? limits.min;
        if (gas < limits.min || gas > limits.max) {
            problems.push({
                errorName: "GasLimitOutOfRange",
                reason: `minGasLimit ${gas} is outside ${limits.min}..${limits.max} (MIN/MAX_REPORT_GAS_LIMIT of the token)`,
            });
        }
        return conclude(problems, [], await signerAddress(this.runners.l2));
    }
    /**
     * Send `totalBurned` to the L1 ledger (anyone may). `minGasLimit` defaults to the contract's
     * `MIN_REPORT_GAS_LIMIT`, read from the chain. The value lands on L1 after the withdrawal is
     * proven and finalized (`withdrawalStatus`).
     */
    async reportBurned(minGasLimit, options = {}) {
        const l2 = runnerOf("l2", this.runners, "reportBurned");
        await addressOf(l2, "reportBurned");
        const gas = minGasLimit ?? (await this.reportGasLimits()).min;
        if (!options.skipChecks) {
            const check = await this.checkReportBurned(gas);
            if (!check.ok)
                throw new BridgeRefusedError("reportBurned", check);
        }
        const tx = await send(this.l2Edm(), "L2EDM", "reportBurned", [gas], this.book, this.writeState);
        const e = tx.events.find((x) => x.name === "BurnReported");
        if (!e)
            throw new Error(`reportBurned: transaction ${tx.txHash} has no BurnReported event`);
        return {
            txHash: tx.txHash, blockNumber: tx.blockNumber, blockHash: tx.blockHash, events: tx.events,
            reported: e.args.totalBurned, ledger: e.args.ledger, minGasLimit: Number(e.args.minGasLimit),
            withdrawals: (0, opstack_1.parseWithdrawals)(tx),
        };
    }
    // ─── L1 ledger ──────────────────────────────────────────────────────────────
    async burnedOnL2() {
        return (0, base_1.callView)(await this.ledger(), "L1EDMBurnLedger", "burnedOnL2", []);
    }
    async escrowed() {
        return (0, base_1.callView)(await this.ledger(), "L1EDMBurnLedger", "escrowed", []);
    }
    async effectiveTotalSupply() {
        return (0, base_1.callView)(await this.ledger(), "L1EDMBurnLedger", "effectiveTotalSupply", []);
    }
    async ledgerState() {
        const l = await this.ledger();
        const [l2Token, burnedOnL2, escrowed, escrowedNotBurned, effectiveTotalSupply, updatedAt] = await Promise.all(["l2Token", "burnedOnL2", "escrowed", "escrowedNotBurned", "effectiveTotalSupply", "updatedAt"].map((m) => (0, base_1.callView)(l, "L1EDMBurnLedger", m, [])));
        return { l2Token: ethers_1.ethers.getAddress(l2Token), burnedOnL2, escrowed, escrowedNotBurned, effectiveTotalSupply, updatedAt: Number(updatedAt) };
    }
    /**
     * The two chains against each other (each read at its latest block):
     *   ledger.burnedOnL2 ≤ L2 totalBurned, equal once the last report has landed;
     *   L1 escrow ≥ L2 totalSupply + totalBurned, equal once nothing is in transit.
     * A report that was sent and has not arrived is reported as "report-in-flight", not as an error.
     */
    async checkConsistency() {
        const [counters, ledger] = await Promise.all([this.counters(), this.ledgerState()]);
        const notes = [];
        let report;
        let violated = false;
        if (ledger.l2Token !== this.addresses.l2Edm) {
            report = "violated";
            violated = true;
            notes.push(`the ledger is bound to ${ledger.l2Token}, not to this L2EDM ${this.addresses.l2Edm}`);
        }
        else if (ledger.burnedOnL2 > counters.totalBurned) {
            report = "violated";
            violated = true;
            notes.push(`the ledger records ${units(ledger.burnedOnL2, 18)} EDM burned, more than L2's totalBurned ${units(counters.totalBurned, 18)}`);
        }
        else if (ledger.burnedOnL2 === counters.totalBurned) {
            report = "in-sync";
            notes.push(`the ledger has L2's totalBurned (${units(counters.totalBurned, 18)} EDM)`);
        }
        else if (counters.lastReportedBurned > ledger.burnedOnL2) {
            report = "report-in-flight";
            notes.push(`a report of ${units(counters.lastReportedBurned, 18)} EDM was sent and has not reached the ledger yet (it holds ${units(ledger.burnedOnL2, 18)}): ` +
                `normal until the withdrawal is proven and finalized; if it was finalized, check whether the message failed on L1 (withdrawalStatus)`);
            if (counters.totalBurned > counters.lastReportedBurned) {
                notes.push(`${units(counters.totalBurned - counters.lastReportedBurned, 18)} EDM was burned after that report: report again`);
            }
        }
        else {
            report = "not-reported";
            notes.push(`${units(counters.totalBurned - ledger.burnedOnL2, 18)} EDM burned on L2 is not reported to the ledger: call reportBurned`);
        }
        const backed = counters.totalSupply + counters.totalBurned;
        let escrow;
        if (ledger.escrowed === backed) {
            escrow = "equal";
            notes.push("L1 escrow equals L2 supply + burned");
        }
        else if (ledger.escrowed > backed) {
            escrow = "in-transit";
            notes.push(`L1 escrow is ${units(ledger.escrowed - backed, 18)} EDM above L2 supply + burned: deposits not yet minted on L2, or withdrawals not yet released on L1`);
        }
        else {
            escrow = "violated";
            violated = true;
            notes.push(`L1 escrow is ${units(backed - ledger.escrowed, 18)} EDM BELOW L2 supply + burned: L2 EDM exists that nothing on L1 backs`);
        }
        return { ok: !violated, report, escrow, counters, ledger, notes };
    }
    // ─── Withdrawals and events ─────────────────────────────────────────────────
    /** The stage on L1 of the withdrawal(s) an L2 transaction (e.g. `reportBurned`) initiated. */
    async withdrawalStatus(l2TxHash, options = {}) {
        const l2 = runnerOf("l2", this.runners, "withdrawalStatus");
        return (0, opstack_1.withdrawalStatus)(l2TxHash, runnerOf("l1", this.runners, "withdrawalStatus"), l2.provider, options);
    }
    /** Decode a receipt's logs: L2EDM, the ledger, the messengers, the message passer. */
    decodeEvents(receipt) {
        return (0, decode_1.decodeLogs)(receipt.logs, this.book);
    }
}
exports.EdmClient = EdmClient;
//# sourceMappingURL=bridge.js.map