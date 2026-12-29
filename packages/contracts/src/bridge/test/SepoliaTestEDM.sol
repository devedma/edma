// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title SepoliaTestEDM — a TEST token that behaves like EDM on Ethereum. It has no value.
/// @notice The public testnet (L2 chain 7410 on Sepolia) needs an L1 token to bridge. This is a
///         port of the EDM contract that is live on Ethereum
///         (`EDMA` at 0xf6fb036ca17ceeb345fe39dfb132d1d80ab45029, source verified there, MIT;
///         compiled with solc 0.8.20), kept function for function and revert string for revert
///         string, so that everything the bridge, the ledger and the tools meet on Sepolia is
///         what they will meet on Ethereum. The differences are these and no others:
///           - `name()` is "EDMA Test Token (Sepolia, no value)" and `symbol()` is "tEDM"
///             (the live token: "EDMA" / "EDM"), so nobody can take it for EDM;
///           - the compiler is the repository's (0.8.24); the ownership code of the live
///             contract's `Ownable` base is written into this contract, unchanged in behaviour;
///           - the parameter names that shadowed `owner()` are renamed (no effect on selectors).
///         Never deploy it on Ethereum (chain 1): `script/bridge` refuses.
///
///         What the live EDM is, as read from its source and its state on 29 Dec 2026:
///           - 18 decimals; 500,000,000 minted once to the deployer; NO mint function; not a
///             proxy and not upgradeable; no pause, no blacklist, no fee on transfer, no rebase;
///           - `burn(uint256)` is public: it lowers the caller's balance and `totalSupply()` and
///             emits `Burned(from, amount)` — NOT `Transfer(from, address(0), amount)`;
///           - an owner (one-step `transferOwnership`, `renounceOwnership`) who can name the
///             presale address, end the presale (once), exclude addresses from the vesting
///             check, and recover ETH or other tokens sent to the token contract itself;
///           - a presale lock: `transferAndVest`, callable only by the presale address while
///             the presale is active, sends tokens that are locked in the recipient's wallet;
///             nothing unlocks while the presale is active; when the owner ends it, 20 % unlocks
///             at once and 20 % more every 90 days. On Ethereum the presale was still ACTIVE on
///             29 Dec 2026 (`presaleActive()` true, `presaleEndTime()` 0).
///
///         What the rollup's StandardBridge and L1EDMBurnLedger should know (none of it stops
///         the standard bridge, which LOCKS EDM on L1 and never burns it):
///           1. A holder's locked (vesting) tokens cannot be deposited: the bridge's
///              `transferFrom` reverts "Amount exceeds unlocked balance". Only free EDM crosses.
///           2. Every spend by a holder with a vesting schedule writes that schedule
///              (`checkIfCanSpend`), so its gas varies; the bridge itself has no schedule and
///              pays the plain cost — unless the presale address sends it tokens with
///              `transferAndVest`, which gives the BRIDGE a schedule: those tokens are then
///              locked in the bridge like in any wallet. They are not part of
///              `deposits[EDM][L2EDM]`, so no withdrawal is short of funds, but each release
///              then costs more gas until the vesting period is over.
///           3. `transferFrom` always lowers the allowance (also an unlimited one) and emits
///              `Approval` each time; a missing allowance reverts with a panic (0x11), not a
///              named error. The bridge's SafeERC20 accepts both.
///           4. A burn on L1 is invisible to tools that follow `Transfer` events: read
///              `totalSupply()`. `L1EDMBurnLedger.effectiveTotalSupply()` does, so it stays
///              right: `totalSupply()` (already less the L1 burns) minus what was burned on L2.
///           5. `script/bridge/deploy-edm.js` prints "burn(uint256) selector FOUND" for this
///              token and for the live one. That is the hint for the "burn by withdrawal" option
///              of script/bridge/README.md; the decision in force is option 1 (locked in the
///              bridge, published by the ledger).
///           6. There is no ERC-165: `supportsInterface` reverts, which the bridge reads as
///              "not a bridge-mintable token" — the token is escrowed, as it must be.
///           7. Transfers to the zero address revert ("EDMA: Address must not be zero"), a
///              transfer of 0 is allowed and skips the vesting check.
contract SepoliaTestEDM is IERC20 {
    struct VestingSchedule {
        uint256 totalLocked;
        uint256 totalReleased;
        bool isFirstReleased;
    }

    uint256 public constant VESTING_INTERVAL = 90 days;

    string private constant _NAME = "EDMA Test Token (Sepolia, no value)";
    string private constant _SYMBOL = "tEDM";
    uint8 private constant _DECIMALS = 18;

    address private _owner;
    uint256 private _totalSupply = 500_000_000 * 10 ** _DECIMALS;

    bool public presaleActive = true;
    uint256 public presaleEndTime;
    address public presaleAddress;

    mapping(address => uint256) private _balances;
    mapping(address => mapping(address => uint256)) private _allowances;
    mapping(address => VestingSchedule) public vesting;
    mapping(address => bool) public excludedFromVesting;

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event Burned(address indexed from, uint256 amount);
    event TokensRecovered(address token, address recipient, uint256 amount);
    event ETHRecovered(address recipient, uint256 amount);
    event TokensVested(address indexed beneficiary, uint256 amount);
    event Received(address sender, uint256 value);
    event PresaleAddressUpdated(address oldAddress, address newAddress);
    event PresaleEnded(uint256 endTime);
    event ExclusionFromVestingUpdated(address addr, bool value);

    modifier onlyOwner() {
        require(_owner == msg.sender, "Ownable: caller is not the owner");
        _;
    }

    modifier onlyPresale() {
        require(presaleAddress == msg.sender, "EDMA: caller is not the presale");
        _;
    }

    modifier activePresale() {
        require(presaleActive, "EDMA: presale already ended.");
        _;
    }

    modifier validAddress(address addressToCheck) {
        require(addressToCheck != address(0), "EDMA: Address must not be zero");
        _;
    }

    constructor() {
        _owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
        _balances[msg.sender] = _totalSupply;
        emit Transfer(address(0), msg.sender, _totalSupply);
    }

    receive() external payable {
        emit Received(msg.sender, msg.value);
    }

    // ─── Ownership (the live contract's Ownable: one step, no pending owner) ─────

    function owner() public view returns (address) {
        return _owner;
    }

    function renounceOwnership() public onlyOwner {
        emit OwnershipTransferred(_owner, address(0));
        _owner = address(0);
    }

    function transferOwnership(address newOwner) public onlyOwner {
        require(newOwner != address(0), "Ownable: zero address");
        emit OwnershipTransferred(_owner, newOwner);
        _owner = newOwner;
    }

    // ─── Token information ──────────────────────────────────────────────────────

    function name() public pure returns (string memory) {
        return _NAME;
    }

    function symbol() public pure returns (string memory) {
        return _SYMBOL;
    }

    function decimals() public pure returns (uint8) {
        return _DECIMALS;
    }

    function totalSupply() public view override returns (uint256) {
        return _totalSupply;
    }

    function balanceOf(address account) public view override returns (uint256) {
        return _balances[account];
    }

    function allowance(address holder, address spender) public view override returns (uint256) {
        return _allowances[holder][spender];
    }

    // ─── Burn ───────────────────────────────────────────────────────────────────

    /// @notice Destroy `amount` of the caller's free tokens. Emits `Burned`, not `Transfer`.
    function burn(uint256 amount) external {
        require(amount > 0 && _balances[msg.sender] >= amount, "Invalid token amount");
        checkIfCanSpend(msg.sender, amount);
        _balances[msg.sender] -= amount;
        _totalSupply -= amount;
        emit Burned(msg.sender, amount);
    }

    // ─── Presale and vesting ────────────────────────────────────────────────────

    function transferAndVest(address recipient, uint256 amount)
        external
        onlyPresale
        activePresale
        validAddress(recipient)
        returns (bool)
    {
        require(balanceOf(msg.sender) >= amount, "Insufficient balance");
        if (vesting[recipient].totalLocked == 0) {
            vesting[recipient] = VestingSchedule(amount, 0, false);
        } else {
            vesting[recipient].totalLocked = vesting[recipient].totalLocked + amount;
        }
        emit TokensVested(recipient, amount);
        _transfer(msg.sender, recipient, amount);
        return true;
    }

    function calculateUnlockableAmount(address sender) public view returns (uint256 toUnlockAmount) {
        // Nothing unlocks while the presale is active.
        if (presaleActive) {
            return 0;
        }

        VestingSchedule storage vs = vesting[sender];
        if (vs.totalLocked == 0 || vs.totalLocked <= vs.totalReleased) {
            return 0;
        }
        if (vs.isFirstReleased && block.timestamp < presaleEndTime + VESTING_INTERVAL) {
            return 0;
        }
        uint256 intervalPassed = ((block.timestamp - presaleEndTime) / VESTING_INTERVAL);

        if (!vs.isFirstReleased && intervalPassed == 0) {
            intervalPassed = 1; // 20 % is released when the presale ends, before the first 90 days
        } else if (intervalPassed >= 1) {
            intervalPassed = intervalPassed + 1; // the initial release counts as the first interval
        }
        if (intervalPassed > 5) {
            intervalPassed = 5; // 5 x 20 % = 100 %
        }

        uint256 totalReleasable = (vs.totalLocked * (intervalPassed * 20)) / 100;
        uint256 currentReleasable = totalReleasable - vs.totalReleased;
        if (currentReleasable == 0) {
            return 0;
        }
        if (currentReleasable > vs.totalLocked - vs.totalReleased) {
            return vs.totalLocked - vs.totalReleased;
        }
        return currentReleasable;
    }

    function setPresale(address newPresaleAddress) external onlyOwner activePresale validAddress(newPresaleAddress) {
        emit PresaleAddressUpdated(presaleAddress, newPresaleAddress);
        presaleAddress = newPresaleAddress;
    }

    function endPresale() external onlyOwner activePresale returns (bool) {
        presaleActive = false;
        presaleEndTime = block.timestamp;
        emit PresaleEnded(presaleEndTime);
        return true;
    }

    function setExcludedFromVesting(address addr, bool excluded) external onlyOwner {
        excludedFromVesting[addr] = excluded;
        emit ExclusionFromVestingUpdated(addr, excluded);
    }

    // ─── ERC-20 ─────────────────────────────────────────────────────────────────

    function approve(address spender, uint256 amount) public override returns (bool) {
        _approve(msg.sender, spender, amount);
        return true;
    }

    function transfer(address recipient, uint256 amount) public override returns (bool) {
        _transfer(msg.sender, recipient, amount);
        return true;
    }

    function transferFrom(address sender, address recipient, uint256 amount) public override returns (bool) {
        _transfer(sender, recipient, amount);
        _approve(sender, msg.sender, _allowances[sender][msg.sender] - amount);
        return true;
    }

    function increaseAllowance(address spender, uint256 addedValue) public returns (bool) {
        _approve(msg.sender, spender, _allowances[msg.sender][spender] + addedValue);
        return true;
    }

    function decreaseAllowance(address spender, uint256 subtractedValue) public returns (bool) {
        _approve(msg.sender, spender, _allowances[msg.sender][spender] - subtractedValue);
        return true;
    }

    // ─── Recovery of what was sent to this contract by mistake ──────────────────

    function recoverStuckTokens(address token, address recipient, uint256 amount)
        external
        onlyOwner
        validAddress(recipient)
    {
        require(IERC20(token).transfer(recipient, amount), "EDMA: Token recovery failed");
        emit TokensRecovered(token, recipient, amount);
    }

    function recoverStuckETH(address recipient) external onlyOwner validAddress(recipient) {
        uint256 balance = address(this).balance;
        require(balance > 0, "EDMA: No ETH to recover");
        payable(recipient).transfer(balance);
        emit ETHRecovered(recipient, balance);
    }

    // ─── Internal ───────────────────────────────────────────────────────────────

    function checkIfCanSpend(address sender, uint256 amount) internal {
        uint256 toRelease = calculateUnlockableAmount(sender);
        if (toRelease > 0) {
            vesting[sender].totalReleased = vesting[sender].totalReleased + toRelease;
        }

        uint256 lockedBalance = vesting[sender].totalLocked - vesting[sender].totalReleased;
        if (lockedBalance > 0) {
            require(amount <= balanceOf(sender) - lockedBalance, "Amount exceeds unlocked balance");
            if (!vesting[sender].isFirstReleased && !presaleActive) {
                vesting[sender].isFirstReleased = true;
            }
        }
    }

    function _transfer(address sender, address recipient, uint256 amount)
        internal
        validAddress(recipient)
        validAddress(sender)
    {
        uint256 totalVestingPeriod = (5 * VESTING_INTERVAL) + 60; // one minute more, as in the live contract

        // The locked balance is checked only while the presale is active or the vesting runs.
        if (presaleActive || block.timestamp <= totalVestingPeriod + presaleEndTime) {
            if (amount > 0 && !excludedFromVesting[sender]) {
                checkIfCanSpend(sender, amount);
            }
        }

        _balances[sender] -= amount;
        _balances[recipient] += amount;

        emit Transfer(sender, recipient, amount);
    }

    function _approve(address holder, address spender, uint256 amount)
        internal
        validAddress(holder)
        validAddress(spender)
    {
        _allowances[holder][spender] = amount;
        emit Approval(holder, spender, amount);
    }
}
