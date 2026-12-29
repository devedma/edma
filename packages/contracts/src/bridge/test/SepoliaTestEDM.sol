// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title  SepoliaTestEDM — the TEST EDM of the public testnet. NO VALUE, never on Ethereum.
/// @notice Behaves like the live EDM on Ethereum (0xf6fb036ca17ceeb345fe39dfb132d1d80ab45029,
///         verified source, MIT), so the bridge, the burn ledger and the applications meet on
///         Sepolia what they will meet on Ethereum: 18 decimals, 500,000,000 minted once, no mint,
///         no proxy, no fee, no pause; a public `burn(uint256)` that lowers `totalSupply` and emits
///         `Burned` but NO `Transfer` to the zero address; the presale lock and the 5 × 20 % vesting
///         every 90 days; the same revert strings and events. test/bridge/SepoliaTestEDM.test.js
///         runs the same calls on this contract and on the live creation code and compares results.
///
///         Differences, all deliberate:
///           - name and symbol say it is a test token;
///           - the constructor gives the supply and the ownership to `holder` directly (the live
///             token gives them to the deployer), so a deployer key never holds anything;
///           - it refuses to be deployed on Ethereum (chain id 1).
///         The bridge LOCKS this token on L1; it never burns it.
contract SepoliaTestEDM is IERC20 {
    struct VestingSchedule {
        uint256 totalLocked;
        uint256 totalReleased;
        bool isFirstReleased;
    }

    uint256 public constant VESTING_INTERVAL = 90 days;
    string public constant name = "EDMA Test Token (Sepolia, no value)";
    string public constant symbol = "tEDM";
    uint8 public constant decimals = 18;

    uint256 public totalSupply = 500_000_000 * 10 ** 18;
    address public owner;
    bool public presaleActive = true;
    uint256 public presaleEndTime;
    address public presaleAddress;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => VestingSchedule) public vesting;
    mapping(address => bool) public excludedFromVesting;

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event Burned(address indexed from, uint256 amount);
    event TokensRecovered(address token, address recipient, uint256 amount);
    event ETHRecovered(address recipient, uint256 amount);
    event TokensVested(address indexed beneficiary, uint256 amount);
    event Received(address sender, uint256 value);
    event PresaleAddressUpdated(address oldAddress, address newAddress);
    event PresaleEnded(uint256 presaleEndTime);
    event ExclusionFromVestingUpdated(address addr, bool value);

    modifier onlyOwner() {
        require(owner == msg.sender, "Ownable: caller is not the owner");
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

    modifier validAddress(address account) {
        require(account != address(0), "EDMA: Address must not be zero");
        _;
    }

    constructor(address holder) validAddress(holder) {
        require(block.chainid != 1, "SepoliaTestEDM: never on Ethereum");
        owner = holder;
        emit OwnershipTransferred(address(0), holder);
        balanceOf[holder] = totalSupply;
        emit Transfer(address(0), holder, totalSupply);
    }

    receive() external payable {
        emit Received(msg.sender, msg.value);
    }

    // ── ownership (one step, as live) ──

    function renounceOwnership() external onlyOwner {
        emit OwnershipTransferred(owner, address(0));
        owner = address(0);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "Ownable: zero address");
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    // ── ERC-20 (as live: no infinite allowance, transferFrom emits Approval) ──

    function approve(address spender, uint256 amount) external returns (bool) {
        _approve(msg.sender, spender, amount);
        return true;
    }

    function increaseAllowance(address spender, uint256 addedValue) external returns (bool) {
        _approve(msg.sender, spender, allowance[msg.sender][spender] + addedValue);
        return true;
    }

    function decreaseAllowance(address spender, uint256 subtractedValue) external returns (bool) {
        _approve(msg.sender, spender, allowance[msg.sender][spender] - subtractedValue);
        return true;
    }

    function transfer(address recipient, uint256 amount) external returns (bool) {
        _transfer(msg.sender, recipient, amount);
        return true;
    }

    function transferFrom(address sender, address recipient, uint256 amount) external returns (bool) {
        _transfer(sender, recipient, amount);
        _approve(sender, msg.sender, allowance[sender][msg.sender] - amount);
        return true;
    }

    /// @notice Lowers the supply. Emits `Burned` only: no `Transfer` to the zero address (as live).
    function burn(uint256 amount) external {
        require(amount > 0 && balanceOf[msg.sender] >= amount, "Invalid token amount");
        _checkIfCanSpend(msg.sender, amount);
        balanceOf[msg.sender] -= amount;
        totalSupply -= amount;
        emit Burned(msg.sender, amount);
    }

    // ── presale and vesting ──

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

    function transferAndVest(address recipient, uint256 amount)
        external
        onlyPresale
        activePresale
        validAddress(recipient)
        returns (bool)
    {
        require(balanceOf[msg.sender] >= amount, "Insufficient balance");
        if (vesting[recipient].totalLocked == 0) {
            vesting[recipient] = VestingSchedule(amount, 0, false);
        } else {
            vesting[recipient].totalLocked += amount;
        }
        emit TokensVested(recipient, amount);
        _transfer(msg.sender, recipient, amount);
        return true;
    }

    function calculateUnlockableAmount(address sender) public view returns (uint256) {
        if (presaleActive) return 0;
        VestingSchedule storage vs = vesting[sender];
        if (vs.totalLocked == 0 || vs.totalLocked <= vs.totalReleased) return 0;
        if (vs.isFirstReleased && block.timestamp < presaleEndTime + VESTING_INTERVAL) return 0;

        // 20 % at the end of the presale, 20 % more after each 90 days, at most 5 × 20 %.
        uint256 steps = (block.timestamp - presaleEndTime) / VESTING_INTERVAL + 1;
        if (steps > 5) steps = 5;
        uint256 releasable = (vs.totalLocked * (steps * 20)) / 100 - vs.totalReleased;
        uint256 remaining = vs.totalLocked - vs.totalReleased;
        return releasable > remaining ? remaining : releasable;
    }

    // ── recovery ──

    function recoverStuckTokens(address token, address recipient, uint256 amount)
        external
        onlyOwner
        validAddress(recipient)
    {
        require(IERC20(token).transfer(recipient, amount), "EDMA: Token recovery failed");
        emit TokensRecovered(token, recipient, amount);
    }

    function recoverStuckETH(address recipient) external onlyOwner validAddress(recipient) {
        uint256 amount = address(this).balance;
        require(amount > 0, "EDMA: No ETH to recover");
        payable(recipient).transfer(amount);
        emit ETHRecovered(recipient, amount);
    }

    // ── internal ──

    function _checkIfCanSpend(address sender, uint256 amount) internal {
        VestingSchedule storage vs = vesting[sender];
        vs.totalReleased += calculateUnlockableAmount(sender);
        uint256 locked = vs.totalLocked - vs.totalReleased;
        if (locked > 0) {
            require(amount <= balanceOf[sender] - locked, "Amount exceeds unlocked balance");
            if (!vs.isFirstReleased && !presaleActive) vs.isFirstReleased = true;
        }
    }

    function _transfer(address sender, address recipient, uint256 amount)
        internal
        validAddress(recipient)
        validAddress(sender)
    {
        // The lock is looked at while the presale runs and until one minute after the last release.
        if (presaleActive || block.timestamp <= presaleEndTime + 5 * VESTING_INTERVAL + 60) {
            if (amount > 0 && !excludedFromVesting[sender]) _checkIfCanSpend(sender, amount);
        }
        balanceOf[sender] -= amount;
        balanceOf[recipient] += amount;
        emit Transfer(sender, recipient, amount);
    }

    function _approve(address from, address spender, uint256 amount)
        internal
        validAddress(from)
        validAddress(spender)
    {
        allowance[from][spender] = amount;
        emit Approval(from, spender, amount);
    }
}
