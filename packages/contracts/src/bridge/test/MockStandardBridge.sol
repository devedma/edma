// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC165Checker} from "@openzeppelin/contracts/utils/introspection/ERC165Checker.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IOptimismMintableERC20, ILegacyMintableERC20} from "../interfaces/IOptimismMintableERC20.sol";

interface IMockMessenger {
    function sendMessage(address target, bytes calldata message, uint32 minGasLimit) external payable;
    function xDomainMessageSender() external view returns (address);
}

/// @title MockStandardBridge — test-only port of the OP Stack StandardBridge (ERC-20 part)
/// @notice Hardhat runs one chain, so the tests deploy two of these, each with its own
///         MockCrossDomainMessenger: one plays the L1StandardBridge, the other the
///         L2StandardBridge. Not for deployment.
/// @dev The ERC-20 code paths are copied line for line from
///      optimism/packages/contracts-bedrock (October 2024 checkout, commit 2c24e652):
///        src/universal/StandardBridge.sol   bridgeERC20 (:199), bridgeERC20To (:222),
///                                           finalizeBridgeERC20 (:278), _initiateBridgeERC20 (:347),
///                                           _isOptimismMintableERC20 (:398), _isCorrectTokenPair (:409),
///                                           onlyEOA (:101), onlyOtherBridge (:107)
///        src/L2/L2StandardBridge.sol        withdraw (:101), withdrawTo (:130), _initiateWithdrawal (:160)
///        src/L1/L1StandardBridge.sol        depositERC20To, paused() = SuperchainConfig.paused()
///      Same checks in the same order, same revert strings, same `deposits` bookkeeping, same
///      message to the other bridge. What is missing: ETH, legacy events, proxy and initializer.
///      Test-only addition: `setPaused` (stands for SuperchainConfig.paused() on L1; the real L2
///      bridge is never paused).
contract MockStandardBridge {
    using SafeERC20 for IERC20;

    mapping(address => mapping(address => uint256)) public deposits;
    IMockMessenger public immutable messenger;
    address public otherBridge;
    bool public paused;

    event ERC20BridgeInitiated(
        address indexed localToken,
        address indexed remoteToken,
        address indexed from,
        address to,
        uint256 amount,
        bytes extraData
    );
    event ERC20BridgeFinalized(
        address indexed localToken,
        address indexed remoteToken,
        address indexed from,
        address to,
        uint256 amount,
        bytes extraData
    );

    constructor(address messenger_) {
        messenger = IMockMessenger(messenger_);
    }

    function setOtherBridge(address otherBridge_) external {
        require(otherBridge == address(0), "MockStandardBridge: other bridge set");
        otherBridge = otherBridge_;
    }

    function setPaused(bool paused_) external {
        paused = paused_;
    }

    modifier onlyEOA() {
        require(msg.sender.code.length == 0, "StandardBridge: function can only be called from an EOA");
        _;
    }

    modifier onlyOtherBridge() {
        require(
            msg.sender == address(messenger) && messenger.xDomainMessageSender() == otherBridge,
            "StandardBridge: function can only be called from the other bridge"
        );
        _;
    }

    // ─── StandardBridge ─────────────────────────────────────────────────────────
    function bridgeERC20(
        address _localToken,
        address _remoteToken,
        uint256 _amount,
        uint32 _minGasLimit,
        bytes calldata _extraData
    ) public onlyEOA {
        _initiateBridgeERC20(_localToken, _remoteToken, msg.sender, msg.sender, _amount, _minGasLimit, _extraData);
    }

    function bridgeERC20To(
        address _localToken,
        address _remoteToken,
        address _to,
        uint256 _amount,
        uint32 _minGasLimit,
        bytes calldata _extraData
    ) public {
        _initiateBridgeERC20(_localToken, _remoteToken, msg.sender, _to, _amount, _minGasLimit, _extraData);
    }

    function finalizeBridgeERC20(
        address _localToken,
        address _remoteToken,
        address _from,
        address _to,
        uint256 _amount,
        bytes calldata _extraData
    ) public onlyOtherBridge {
        require(paused == false, "StandardBridge: paused");
        if (_isOptimismMintableERC20(_localToken)) {
            require(
                _isCorrectTokenPair(_localToken, _remoteToken),
                "StandardBridge: wrong remote token for Optimism Mintable ERC20 local token"
            );

            IOptimismMintableERC20(_localToken).mint(_to, _amount);
        } else {
            deposits[_localToken][_remoteToken] = deposits[_localToken][_remoteToken] - _amount;
            IERC20(_localToken).safeTransfer(_to, _amount);
        }

        emit ERC20BridgeFinalized(_localToken, _remoteToken, _from, _to, _amount, _extraData);
    }

    // ─── L2StandardBridge (legacy withdraw path) ────────────────────────────────
    function withdraw(address _l2Token, uint256 _amount, uint32 _minGasLimit, bytes calldata _extraData)
        external
        onlyEOA
    {
        _initiateWithdrawal(_l2Token, msg.sender, msg.sender, _amount, _minGasLimit, _extraData);
    }

    function withdrawTo(
        address _l2Token,
        address _to,
        uint256 _amount,
        uint32 _minGasLimit,
        bytes calldata _extraData
    ) external {
        _initiateWithdrawal(_l2Token, msg.sender, _to, _amount, _minGasLimit, _extraData);
    }

    function _initiateWithdrawal(
        address _l2Token,
        address _from,
        address _to,
        uint256 _amount,
        uint32 _minGasLimit,
        bytes memory _extraData
    ) internal {
        address l1Token = ILegacyMintableERC20(_l2Token).l1Token();
        _initiateBridgeERC20(_l2Token, l1Token, _from, _to, _amount, _minGasLimit, _extraData);
    }

    // ─── L1StandardBridge (legacy deposit path) ─────────────────────────────────
    function depositERC20To(
        address _l1Token,
        address _l2Token,
        address _to,
        uint256 _amount,
        uint32 _minGasLimit,
        bytes calldata _extraData
    ) external {
        _initiateBridgeERC20(_l1Token, _l2Token, msg.sender, _to, _amount, _minGasLimit, _extraData);
    }

    // ─── Internals ──────────────────────────────────────────────────────────────
    function _initiateBridgeERC20(
        address _localToken,
        address _remoteToken,
        address _from,
        address _to,
        uint256 _amount,
        uint32 _minGasLimit,
        bytes memory _extraData
    ) internal {
        if (_isOptimismMintableERC20(_localToken)) {
            require(
                _isCorrectTokenPair(_localToken, _remoteToken),
                "StandardBridge: wrong remote token for Optimism Mintable ERC20 local token"
            );

            IOptimismMintableERC20(_localToken).burn(_from, _amount);
        } else {
            IERC20(_localToken).safeTransferFrom(_from, address(this), _amount);
            deposits[_localToken][_remoteToken] = deposits[_localToken][_remoteToken] + _amount;
        }

        emit ERC20BridgeInitiated(_localToken, _remoteToken, _from, _to, _amount, _extraData);

        messenger.sendMessage({
            target: otherBridge,
            message: abi.encodeWithSelector(
                this.finalizeBridgeERC20.selector,
                // Reversed relative to finalizeBridgeERC20: the call runs on the other chain.
                _remoteToken,
                _localToken,
                _from,
                _to,
                _amount,
                _extraData
            ),
            minGasLimit: _minGasLimit
        });
    }

    function _isOptimismMintableERC20(address _token) internal view returns (bool) {
        return ERC165Checker.supportsInterface(_token, type(ILegacyMintableERC20).interfaceId)
            || ERC165Checker.supportsInterface(_token, type(IOptimismMintableERC20).interfaceId);
    }

    function _isCorrectTokenPair(address _mintableToken, address _otherToken) internal view returns (bool) {
        if (ERC165Checker.supportsInterface(_mintableToken, type(ILegacyMintableERC20).interfaceId)) {
            return _otherToken == ILegacyMintableERC20(_mintableToken).l1Token();
        } else {
            return _otherToken == IOptimismMintableERC20(_mintableToken).remoteToken();
        }
    }
}
