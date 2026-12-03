// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ICrossDomainMessenger} from "../export/interfaces/ICrossDomainMessenger.sol";
import {IStandardBridgeDeposits} from "./interfaces/IStandardBridgeDeposits.sol";
import {IEDMBurnReceiver} from "./L2EDM.sol";

/// @title L1EDMBurnLedger — how much EDM has been burned on EDMA L2, readable on Ethereum
/// @notice EDM burned by a holder on L2 (`L2EDM.burn`) leaves the EDM that backed it locked in
///         the rollup's L1StandardBridge for ever, and Ethereum's `EDM.totalSupply()` unchanged
///         (see L2EDM). This contract is where Ethereum learns the number: L2EDM sends its
///         `totalBurned` counter through the rollup's own messenger, and this ledger keeps the
///         highest value received. From it:
///
///             effectiveTotalSupply()  =  EDM.totalSupply()  −  burnedOnL2
///
///         What is and is not proven on-chain:
///           - that the number comes from L2EDM: yes — it is accepted only from the
///             L1CrossDomainMessenger while that relays a message whose L2 sender is L2EDM
///             (the check PoVMirror uses), i.e. it is backed by the rollup's withdrawal proof;
///           - that the burned EDM is really still in the bridge: yes, at every update —
///             `burnedOnL2` may never exceed what the L1StandardBridge holds for this pair
///             (`deposits[EDM][L2EDM]`), or the update reverts;
///           - that it will stay there: that rests on the L1StandardBridge not being upgraded
///             to release it. Nothing in this contract can move a token.
///         The value lags L2 by the time it takes to report and relay (a withdrawal: proof,
///         then the rollup's finality window). It never overstates what was burned.
/// @dev No owner. The one privileged action is `setL2Token`, once, by the deployer: the ledger
///      and L2EDM reference each other, so one address has to be set after deployment (as
///      PoVExporter.setMirror).
///
///      DEPLOYMENT CONSTRAINT: this contract MUST be deployed directly by the account that will
///      call `setL2Token` (a plain CREATE transaction from that EOA), NOT through a factory
///      (CREATE2 deployer, Safe singleton factory, CreateX, a multisig's batched "create"…). The
///      deployer is `msg.sender` of the constructor; deployed through a factory it is the
///      FACTORY, which in general cannot call `setL2Token`, and the ledger is then useless for
///      ever (no other path names the L2 token). The constructor is kept as it is for ABI
///      stability. A deployment script should check, before using the ledger, that
///      `setL2Token` from the intended account succeeds (or simulate it with eth_call right
///      after deployment) and that `l2Token()` equals the L2EDM address afterwards.
contract L1EDMBurnLedger is IEDMBurnReceiver {
    /// @notice The rollup's L1CrossDomainMessenger (proxy).
    address public immutable MESSENGER;
    /// @notice The rollup's L1StandardBridge (proxy), holder of the escrow.
    address public immutable BRIDGE;
    /// @notice EDM on Ethereum.
    address public immutable EDM;
    address private immutable _deployer;

    /// @notice L2EDM on EDMA L2: the only accepted sender. Zero until `setL2Token`.
    address public l2Token;
    /// @notice Highest `L2EDM.totalBurned` received.
    uint256 public burnedOnL2;
    /// @notice L1 timestamp of the last increase of `burnedOnL2` (0: never).
    uint64 public updatedAt;

    event L2TokenSet(address indexed l2Token);
    /// @notice `burnedOnL2` rose from `previous` to `burnedOnL2`.
    event BurnedOnL2Updated(uint256 previous, uint256 burnedOnL2);
    /// @notice A message carried a value not above the one already recorded (out of order or
    ///         repeated); nothing changed.
    event StaleReportIgnored(uint256 reported, uint256 burnedOnL2);

    error ZeroAddress();
    error NotAContract(address account);
    error NotDeployer(address caller);
    error L2TokenAlreadySet();
    error L2TokenNotSet();
    error NotMessenger(address caller);
    error NotL2Token(address xDomainSender);
    error BurnedExceedsEscrow(uint256 reported, uint256 escrowed);

    /// @param messenger_ L1CrossDomainMessenger PROXY of the EDMA rollup.
    /// @param bridge_    L1StandardBridge PROXY of the EDMA rollup.
    /// @param edm_       EDM on Ethereum.
    constructor(address messenger_, address bridge_, address edm_) {
        if (messenger_ == address(0) || bridge_ == address(0) || edm_ == address(0)) revert ZeroAddress();
        if (messenger_.code.length == 0) revert NotAContract(messenger_);
        if (bridge_.code.length == 0) revert NotAContract(bridge_);
        if (edm_.code.length == 0) revert NotAContract(edm_);
        MESSENGER = messenger_;
        BRIDGE = bridge_;
        EDM = edm_;
        _deployer = msg.sender;
    }

    /// @notice Name the L2 token. Once, by the deployer (`msg.sender` of the constructor — the
    ///         factory, if one was used: deploy this contract directly, see the contract notes).
    function setL2Token(address l2Token_) external {
        if (msg.sender != _deployer) revert NotDeployer(msg.sender);
        if (l2Token != address(0)) revert L2TokenAlreadySet();
        if (l2Token_ == address(0)) revert ZeroAddress();
        l2Token = l2Token_;
        emit L2TokenSet(l2Token_);
    }

    /// @inheritdoc IEDMBurnReceiver
    /// @dev Only the L1 messenger, only while it relays a message sent by L2EDM. A value that
    ///      is not higher than the recorded one is ignored without reverting (messages can be
    ///      relayed in any order). A value above the escrow reverts: the message is then
    ///      recorded as failed by the messenger and can be replayed.
    function receiveTotalBurned(uint256 totalBurned) external {
        address token = l2Token;
        if (token == address(0)) revert L2TokenNotSet();
        if (msg.sender != MESSENGER) revert NotMessenger(msg.sender);
        address xSender = ICrossDomainMessenger(MESSENGER).xDomainMessageSender();
        if (xSender != token) revert NotL2Token(xSender);

        uint256 previous = burnedOnL2;
        if (totalBurned <= previous) {
            emit StaleReportIgnored(totalBurned, previous);
            return;
        }
        uint256 held = escrowed();
        if (totalBurned > held) revert BurnedExceedsEscrow(totalBurned, held);
        burnedOnL2 = totalBurned;
        updatedAt = uint64(block.timestamp);
        emit BurnedOnL2Updated(previous, totalBurned);
    }

    /// @notice EDM the L1StandardBridge holds for the pair (EDM, L2EDM): everything on L2, in
    ///         transit, or burned on L2.
    function escrowed() public view returns (uint256) {
        return IStandardBridgeDeposits(BRIDGE).deposits(EDM, l2Token);
    }

    /// @notice Escrowed EDM that is not known to be burned: at most this much can ever come
    ///         back to Ethereum through the bridge.
    /// @dev Saturates at zero instead of reverting. Every update checks `burnedOnL2 <= escrowed()`,
    ///      so the escrow can fall below `burnedOnL2` only if the L1StandardBridge releases burned
    ///      EDM (an upgrade of the bridge, outside this contract's control). A view used by
    ///      monitoring must still answer then; compare `escrowed()` with `burnedOnL2` to detect
    ///      that case (decision D-31).
    function escrowedNotBurned() external view returns (uint256) {
        uint256 held = escrowed();
        uint256 burned = burnedOnL2;
        return held > burned ? held - burned : 0;
    }

    /// @notice `EDM.totalSupply()` on Ethereum minus the EDM burned on L2.
    /// @dev Saturates at zero instead of reverting, for the same reason as `escrowedNotBurned`
    ///      (Ethereum's supply can fall below `burnedOnL2` only if EDM burned on L2 were released
    ///      and then burned on Ethereum).
    function effectiveTotalSupply() external view returns (uint256) {
        uint256 supply = IERC20(EDM).totalSupply();
        uint256 burned = burnedOnL2;
        return supply > burned ? supply - burned : 0;
    }
}
