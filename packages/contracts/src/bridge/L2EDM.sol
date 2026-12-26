// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IOptimismMintableERC20, ILegacyMintableERC20} from "./interfaces/IOptimismMintableERC20.sol";
import {ICrossDomainMessenger} from "../export/interfaces/ICrossDomainMessenger.sol";

/// @notice What L2EDM sends to Ethereum (implemented by L1EDMBurnLedger).
interface IEDMBurnReceiver {
    function receiveTotalBurned(uint256 totalBurned) external;
}

/// @title L2EDM — EDM on EDMA L2, with a burn that holders can call
/// @notice EDM is native on Ethereum. This is its L2 representation for the rollup's canonical
///         StandardBridge: the L2StandardBridge mints it when EDM is deposited on L1 and burns
///         it when a holder withdraws, exactly like a factory-made OptimismMintableERC20
///         (same functions, same events, same ERC-165 answers, and the legacy `l1Token()` /
///         `l2Bridge()` getters that `L2StandardBridge.withdraw` needs).
///
///         The addition (decision D-7(c) as amended, spec §9.2): `burn(uint256)` and
///         `burnFrom(address,uint256)` let a HOLDER destroy its own EDM on L2 for good. That
///         is what `BurnReserve` calls first, and it counts a real burn only if its balance and
///         this token's total supply both fall — they do.
///
///         What a holder burn means for the supply, stated plainly. Every EDM on L2 is backed
///         by one EDM held by the L1StandardBridge (`deposits[L1 EDM][L2EDM]`). The bridge
///         releases L1 EDM only when it burns L2 EDM itself, for a withdrawal. EDM burned here
///         by a holder can never be withdrawn, so the EDM that backed it stays in the L1
///         bridge for ever:
///
///             L1 escrow for this pair  ==  L2 total supply  +  totalBurned   (+ in transit)
///
///         The burned EDM is out of circulation on both chains, but Ethereum's
///         `EDM.totalSupply()` does not fall: no contract can take tokens out of the bridge's
///         escrow to burn them. The number is therefore published instead: `totalBurned` here,
///         and `reportBurned` sends it through the L2CrossDomainMessenger to the
///         L1EDMBurnLedger, where anyone on Ethereum can read
///         `L1 totalSupply − burnedOnL2`. "For ever" holds as long as the L1StandardBridge
///         proxy is not upgraded to release the escrow; that is the same trust every bridged
///         balance already rests on.
///
///         No admin, no pause, no upgrade: bridge, messenger, L1 token and ledger are fixed at
///         construction.
/// @dev `mint(address,uint256)` / `burn(address,uint256)` are for the bridge only;
///      `burn(uint256)` is the holder's. With ethers the overloads are called as
///      `token["burn(uint256)"](amount)`.
contract L2EDM is ERC20, IOptimismMintableERC20, ILegacyMintableERC20 {
    /// @notice Least `minGasLimit` accepted by `reportBurned`. Sized for Ethereum after the
    ///         Glamsterdam/Amsterdam fork (live on Sepolia since 6 Oct 2026; decision D-27 of
    ///         the specification), whose EIP-8037 charges ≈ 88,000 more gas for every storage
    ///         slot written for the first time. Worst case of the ledger's `receiveTotalBurned`:
    ///         the first update, which fills two fresh slots (`burnedOnL2`, `updatedAt`), emits an
    ///         event and reads the bridge's escrow through its proxy — 247,525 gas measured on a
    ///         local post-Amsterdam L1 with op-contracts v9.0.0 on 2 Dec 2026 (70,285 before the
    ///         fork; testnet/README.md section 8.1). Later updates overwrite the same slots and
    ///         cost less. Rule: ≥ 1.5 × the worst case, rounded up to 50,000: 400,000 = 1.62 ×
    ///         247,525 (pre-Amsterdam floor: 150,000). A message that still runs short is not
    ///         lost: the L1 messenger records it as failed and anyone can replay it with more
    ///         gas. On L2 the floor costs nothing extra (the L2 messenger does not charge per
    ///         unit of `minGasLimit`); the finalizing L1 transaction must carry a gas limit of
    ///         at least ≈ minGasLimit × (64/63)² + 0.3 M.
    uint32 public constant MIN_REPORT_GAS_LIMIT = 400_000;
    /// @notice Most `minGasLimit` accepted by `reportBurned` (a withdrawal whose gas limit one
    ///         L1 transaction cannot carry could never be finalized).
    uint32 public constant MAX_REPORT_GAS_LIMIT = 1_000_000;

    /// @notice EDM on Ethereum L1.
    address public immutable REMOTE_TOKEN;
    /// @notice The L2StandardBridge (predeploy 0x4200…0010): the only minter.
    address public immutable BRIDGE;
    /// @notice The L2CrossDomainMessenger (predeploy 0x4200…0007) used by `reportBurned`.
    address public immutable MESSENGER;
    /// @notice L1EDMBurnLedger on Ethereum, or the zero address if the burn counter is not
    ///         mirrored to L1 (then `reportBurned` reverts).
    address public immutable BURN_LEDGER;

    /// @notice EDM destroyed on L2 by holders (`burn(uint256)`, `burnFrom`), ever. Only grows.
    ///         Does not include EDM burned by the bridge for withdrawals.
    uint256 public totalBurned;
    /// @notice EDM minted by the bridge for deposits from L1, ever.
    uint256 public totalBridgedIn;
    /// @notice EDM burned by the bridge for withdrawals to L1, ever.
    uint256 public totalBridgedOut;
    /// @notice `totalBurned` as of the last `reportBurned`.
    uint256 public lastReportedBurned;

    /// @notice Minted by the bridge (same event as OptimismMintableERC20).
    event Mint(address indexed account, uint256 amount);
    /// @notice Burned by the bridge for a withdrawal (same event as OptimismMintableERC20).
    event Burn(address indexed account, uint256 amount);
    /// @notice `account`'s EDM was destroyed for good; `operator` is who called (the account
    ///         itself for `burn`, the spender for `burnFrom`).
    event PermanentBurn(address indexed account, address indexed operator, uint256 amount, uint256 totalBurned);
    /// @notice The counter was sent to the L1 ledger.
    event BurnReported(uint256 totalBurned, address indexed ledger, uint32 minGasLimit);

    error ZeroAddress();
    error ZeroAmount();
    error EmptyString();
    error NotAContract(address account);
    error OnlyBridge(address caller);
    error LedgerNotSet();
    error GasLimitOutOfRange(uint32 given, uint32 min, uint32 max);

    /// @param bridge_      L2StandardBridge. Must be a contract.
    /// @param remoteToken_ EDM on Ethereum L1 (another chain: cannot be checked here).
    /// @param messenger_   L2CrossDomainMessenger. Must be a contract.
    /// @param burnLedger_  L1EDMBurnLedger on Ethereum, or zero for no mirroring.
    /// @param name_        ERC-20 name.
    /// @param symbol_      ERC-20 symbol.
    constructor(
        address bridge_,
        address remoteToken_,
        address messenger_,
        address burnLedger_,
        string memory name_,
        string memory symbol_
    ) ERC20(name_, symbol_) {
        if (bridge_ == address(0) || remoteToken_ == address(0) || messenger_ == address(0)) revert ZeroAddress();
        if (bridge_.code.length == 0) revert NotAContract(bridge_);
        if (messenger_.code.length == 0) revert NotAContract(messenger_);
        if (bytes(name_).length == 0 || bytes(symbol_).length == 0) revert EmptyString();
        BRIDGE = bridge_;
        REMOTE_TOKEN = remoteToken_;
        MESSENGER = messenger_;
        BURN_LEDGER = burnLedger_;
    }

    modifier onlyBridge() {
        if (msg.sender != BRIDGE) revert OnlyBridge(msg.sender);
        _;
    }

    // ─── What the StandardBridge calls ──────────────────────────────────────────

    /// @inheritdoc IOptimismMintableERC20
    function remoteToken() external view returns (address) {
        return REMOTE_TOKEN;
    }

    /// @inheritdoc IOptimismMintableERC20
    function bridge() external view returns (address) {
        return BRIDGE;
    }

    /// @inheritdoc ILegacyMintableERC20
    function l1Token() external view returns (address) {
        return REMOTE_TOKEN;
    }

    /// @notice Legacy getter of the bridge (as on OptimismMintableERC20).
    function l2Bridge() external view returns (address) {
        return BRIDGE;
    }

    /// @notice Mint for a deposit from L1. Bridge only.
    function mint(address to, uint256 amount)
        external
        override(IOptimismMintableERC20, ILegacyMintableERC20)
        onlyBridge
    {
        totalBridgedIn += amount;
        _mint(to, amount);
        emit Mint(to, amount);
    }

    /// @notice Burn for a withdrawal to L1. Bridge only; the L1 bridge releases the same amount.
    function burn(address from, uint256 amount)
        external
        override(IOptimismMintableERC20, ILegacyMintableERC20)
        onlyBridge
    {
        totalBridgedOut += amount;
        _burn(from, amount);
        emit Burn(from, amount);
    }

    /// @notice ERC-165: IERC165, ILegacyMintableERC20 and IOptimismMintableERC20, as
    ///         OptimismMintableERC20 answers.
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == type(IERC165).interfaceId || interfaceId == type(ILegacyMintableERC20).interfaceId
            || interfaceId == type(IOptimismMintableERC20).interfaceId;
    }

    // ─── The holder's burn ──────────────────────────────────────────────────────

    /// @notice Destroy `amount` of the caller's EDM for good. Total supply falls by `amount`;
    ///         the EDM backing it on L1 stays in the bridge for ever.
    function burn(uint256 amount) external {
        _permanentBurn(msg.sender, amount);
    }

    /// @notice Destroy `amount` of `account`'s EDM for good, using the caller's allowance.
    function burnFrom(address account, uint256 amount) external {
        _spendAllowance(account, msg.sender, amount);
        _permanentBurn(account, amount);
    }

    function _permanentBurn(address account, uint256 amount) private {
        if (amount == 0) revert ZeroAmount();
        uint256 total = totalBurned + amount;
        totalBurned = total;
        _burn(account, amount);
        emit PermanentBurn(account, msg.sender, amount, total);
    }

    // ─── Mirroring the counter to Ethereum ──────────────────────────────────────

    /// @notice Send the current `totalBurned` to the L1 ledger. Anyone may call, at any time;
    ///         the ledger keeps the highest value it has received, so order and repetition do
    ///         not matter. Like every L2→L1 message it arrives only after someone proves and
    ///         finalizes the withdrawal on Ethereum.
    /// @param minGasLimit Gas the L1 messenger must give the ledger;
    ///                    MIN_REPORT_GAS_LIMIT..MAX_REPORT_GAS_LIMIT.
    /// @return reported The value sent.
    function reportBurned(uint32 minGasLimit) external returns (uint256 reported) {
        address ledger = BURN_LEDGER;
        if (ledger == address(0)) revert LedgerNotSet();
        if (minGasLimit < MIN_REPORT_GAS_LIMIT || minGasLimit > MAX_REPORT_GAS_LIMIT) {
            revert GasLimitOutOfRange(minGasLimit, MIN_REPORT_GAS_LIMIT, MAX_REPORT_GAS_LIMIT);
        }
        reported = totalBurned;
        lastReportedBurned = reported;
        emit BurnReported(reported, ledger, minGasLimit);
        ICrossDomainMessenger(MESSENGER).sendMessage(
            ledger, abi.encodeCall(IEDMBurnReceiver.receiveTotalBurned, (reported)), minGasLimit
        );
    }
}
