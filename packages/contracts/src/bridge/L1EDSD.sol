// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {PermanentAdmin} from "../settlement/PermanentAdmin.sol";
import {IOptimismMintableERC20} from "./interfaces/IOptimismMintableERC20.sol";

/// @title L1EDSD — USDvf on Ethereum, "USD Verified (bridged)" (the L1 representation of the L2-native USDvf)
/// @notice The token's public name is USD Verified (USDvf); "EDSD" remains the internal contract name
///         (this contract: `L1EDSD`, public name "USD Verified (bridged)", symbol "USDvf").
///         Spec §7.2 E-6 / C-4: free USDvf can be bridged to Ethereum, once the closed loop has
///         ended (decision D-30): while `EDSD.transfersOpen()` is false the L2StandardBridge is
///         not a participant and cannot receive EDSD, so nothing can be bridged until the L2
///         default admin calls the one-way `EDSD.openTransfers()`. EDSD lives on EDMA L2;
///         this token is what a holder has on Ethereum after bridging through the rollup's
///         canonical StandardBridge. Every L1EDSD is backed by one EDSD held in escrow by the
///         L2StandardBridge for this pair: `totalSupply() <= deposits(EDSD, L1EDSD)` always,
///         with equality when no bridge message is in transit (a withdrawal not yet finalized,
///         or one whose mint failed and awaits replay, leaves escrow above supply):
///
///           L2 → L1   L2StandardBridge.bridgeERC20[To](EDSD, L1EDSD, …) takes the EDSD from the
///                     holder with `transferFrom` (so only FREE balance can leave, and nothing
///                     leaves while EDSD is paused), and after the withdrawal is proven and
///                     finalized the L1StandardBridge calls `mint` here.
///           L1 → L2   L1StandardBridge.bridgeERC20[To](L1EDSD, EDSD, …) calls `burn` here (no
///                     allowance is needed: the bridge burns from the caller), and the
///                     L2StandardBridge then transfers the escrowed EDSD to the recipient.
///
///         What the bridge checks, and what this contract therefore does (optimism
///         contracts-bedrock, src/universal/StandardBridge.sol `_isOptimismMintableERC20`,
///         `_isCorrectTokenPair`): ERC-165 says yes to IOptimismMintableERC20 and NO to
///         ILegacyMintableERC20 (a legacy token is paired through `l1Token()`, which makes no
///         sense on L1), and `remoteToken()` is the L2 EDSD.
///
///         It is not EDSD: there are no locked balances here (locked EDSD cannot reach the
///         bridge), no redemption and no controllers. To redeem, a holder bridges back to EDMA
///         L2 and uses `EDSD.requestRedemption` there.
///
///         Emergency pause, same rules as EDSD: PAUSER_ROLE (a guardian key) pauses, only the
///         default admin unpauses; while paused nothing moves — transfers, `mint` and `burn`
///         all revert. Consequences, both recoverable:
///           - a withdrawal finalized on L1 while this token is paused: `mint` reverts, the
///             L1CrossDomainMessenger records the message as failed, and anyone can replay it
///             (`relayMessage` with the same arguments) after the unpause. The EDSD stays in
///             the L2 escrow meanwhile;
///           - bridging back while paused: `burn` reverts, so the deposit transaction itself
///             reverts and nothing is sent.
///
///         Administration as everywhere else (PermanentAdmin): one default admin, handed over
///         in two steps with a delay, never renounced. The admin can grant and revoke
///         PAUSER_ROLE and unpause; it can NOT mint, burn, move tokens or change the bridge.
///         Not upgradeable. The only minter is `BRIDGE`, fixed at construction — so the supply
///         is exactly as trustworthy as the rollup's L1StandardBridge proxy and whoever can
///         upgrade it.
contract L1EDSD is ERC20, PermanentAdmin, Pausable, IOptimismMintableERC20 {
    /// @notice May call `pause` (a fast "guardian" key). Cannot unpause.
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    /// @notice EDSD on EDMA L2: the token this one represents.
    address public immutable REMOTE_TOKEN;
    /// @notice The rollup's L1StandardBridge (proxy): the only account that can mint and burn.
    address public immutable BRIDGE;

    /// @notice Minted by the bridge (same event as OptimismMintableERC20).
    event Mint(address indexed account, uint256 amount);
    /// @notice Burned by the bridge (same event as OptimismMintableERC20).
    event Burn(address indexed account, uint256 amount);

    error ZeroAddress();
    error EmptyString();
    error NotAContract(address account);
    error OnlyBridge(address caller);

    /// @param bridge_      L1StandardBridge PROXY of the EDMA rollup. Must be a contract.
    /// @param remoteToken_ EDSD on EDMA L2 (an address of another chain: it cannot be checked here).
    /// @param name_        ERC-20 name; must say that this is bridged USDvf (e.g. "USD Verified (bridged)").
    /// @param symbol_      ERC-20 symbol.
    /// @param admin        Default admin (grants PAUSER_ROLE, unpauses). Must be non-zero.
    /// @param adminDelay   Seconds a handover of the default admin must wait.
    constructor(
        address bridge_,
        address remoteToken_,
        string memory name_,
        string memory symbol_,
        address admin,
        uint48 adminDelay
    ) ERC20(name_, symbol_) AccessControlDefaultAdminRules(adminDelay, admin) {
        if (bridge_ == address(0) || remoteToken_ == address(0)) revert ZeroAddress();
        if (bridge_.code.length == 0) revert NotAContract(bridge_);
        if (bytes(name_).length == 0 || bytes(symbol_).length == 0) revert EmptyString();
        BRIDGE = bridge_;
        REMOTE_TOKEN = remoteToken_;
    }

    modifier onlyBridge() {
        if (msg.sender != BRIDGE) revert OnlyBridge(msg.sender);
        _;
    }

    /// @notice 6, as USDvf on L2: the bridge moves raw amounts and never converts decimals.
    function decimals() public pure override returns (uint8) {
        return 6;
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

    /// @inheritdoc IOptimismMintableERC20
    /// @dev Reverts while paused (the pause is enforced in `_update`).
    function mint(address to, uint256 amount) external onlyBridge {
        _mint(to, amount);
        emit Mint(to, amount);
    }

    /// @inheritdoc IOptimismMintableERC20
    /// @dev Reverts while paused. No allowance: the bridge passes its own caller as `from`.
    function burn(address from, uint256 amount) external onlyBridge {
        _burn(from, amount);
        emit Burn(from, amount);
    }

    /// @notice ERC-165. True for IERC165, IOptimismMintableERC20 and the access-control
    ///         interfaces; false for ILegacyMintableERC20.
    function supportsInterface(bytes4 interfaceId)
        public
        view
        override(AccessControlDefaultAdminRules, IERC165)
        returns (bool)
    {
        return interfaceId == type(IOptimismMintableERC20).interfaceId || super.supportsInterface(interfaceId);
    }

    // ─── Emergency pause ────────────────────────────────────────────────────────

    /// @notice Stop every movement of this token (transfers, mint, burn).
    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    /// @notice Resume. Only the default admin.
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    /// @dev The one function every transfer, mint and burn goes through.
    function _update(address from, address to, uint256 value) internal override {
        _requireNotPaused();
        super._update(from, to, value);
    }
}
