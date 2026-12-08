// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title DepositTokenV2 — ContractSpec TOKEN@1.0.0 + IDENTITY@1.0.0 (SA/SD v4, slide 23)
/// @notice Deposit token for the v4 four-layer architecture (decision D-4):
///  - no EIP-712 instruction verification and no relayer: every state change is
///    a direct call by the key that holds the corresponding power, signed in the
///    key pillar (CustodyPort) after approval-bound signing (P4);
///  - five separated powers, each bound to its own key tier:
///      MINTER  (T1m)  mint
///      BURNER  (T1r)  burnFrom (redemption)
///      FREEZER (TC)   allowlist + freeze (compliance key, GL1 IDENTITY call)
///      PAUSER  (T0e)  pause only (risk-reducing, instant)
///      admin   (T0)   role changes, unpause, supply cap, clawback — held by
///                     AdminTimelock (two-step handover, 48h delay in prod)
///  - holders must be on the allowlist (expiry + per-transaction limit);
///  - gas is paid by the operating key (T2), which holds no power here.
/// The legacy Token.sol + SettlementConsumer.sol path stays for the old flow (R2).
contract DepositTokenV2 {
    struct Allow {
        uint64 until; // unix seconds; 0 = not allowed
        uint256 perTxLimit; // token units (18 decimals); 0 = no limit
    }

    string public name;
    string public symbol;
    uint8 public constant DECIMALS = 18;
    uint256 public totalSupply;
    uint256 public supplyCap; // 0 = no cap

    address public admin;
    address public pendingAdmin;
    address public minter;
    address public burner;
    address public freezer;
    address public pauser;
    bool public paused;

    mapping(address => uint256) public balanceOf;
    mapping(address => Allow) public allowlist;
    mapping(address => bool) public frozen;
    /// intentId (UUIDv7 as bytes32) => executed; L1 idempotency (isExecuted).
    mapping(bytes32 => bool) public executed;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Intent(bytes32 indexed intentId);
    event RoleUpdated(bytes32 indexed role, address indexed oldHolder, address indexed newHolder);
    event AdminProposed(address indexed current, address indexed proposed);
    event AdminAccepted(address indexed oldAdmin, address indexed newAdmin);
    event AllowlistUpdated(address indexed account, uint64 until, uint256 perTxLimit);
    event Frozen(address indexed account, bool frozen);
    event Paused(address indexed by);
    event Unpaused(address indexed by);
    event SupplyCapUpdated(uint256 oldCap, uint256 newCap);
    event Clawback(address indexed from, address indexed to, uint256 value);

    modifier only(address holder) {
        require(msg.sender == holder, "ROLE_MISSING");
        _;
    }

    modifier whenNotPaused() {
        require(!paused, "PAUSED");
        _;
    }

    modifier once(bytes32 intentId) {
        require(intentId != bytes32(0), "INTENT_ZERO");
        require(!executed[intentId], "DUPLICATE_INTENT");
        executed[intentId] = true;
        emit Intent(intentId);
        _;
    }

    constructor(
        string memory tokenName,
        string memory tokenSymbol,
        address admin_,
        address minter_,
        address burner_,
        address freezer_,
        address pauser_
    ) {
        require(
            admin_ != address(0) && minter_ != address(0) && burner_ != address(0) && freezer_ != address(0)
                && pauser_ != address(0),
            "ZERO_ADDRESS"
        );
        // Five powers must be five different keys (PwC five-way separation).
        require(
            minter_ != burner_ && minter_ != freezer_ && minter_ != pauser_ && burner_ != freezer_
                && burner_ != pauser_ && freezer_ != pauser_ && admin_ != minter_ && admin_ != burner_
                && admin_ != freezer_ && admin_ != pauser_,
            "ROLES_NOT_SEPARATED"
        );
        name = tokenName;
        symbol = tokenSymbol;
        admin = admin_;
        minter = minter_;
        burner = burner_;
        freezer = freezer_;
        pauser = pauser_;
        emit AdminAccepted(address(0), admin_);
        emit RoleUpdated("MINTER", address(0), minter_);
        emit RoleUpdated("BURNER", address(0), burner_);
        emit RoleUpdated("FREEZER", address(0), freezer_);
        emit RoleUpdated("PAUSER", address(0), pauser_);
    }

    function decimals() external pure returns (uint8) {
        return DECIMALS;
    }

    // --- TOKEN ---------------------------------------------------------------

    function mint(bytes32 intentId, address to, uint256 amount) external only(minter) whenNotPaused once(intentId) {
        _checkReceiver(to, amount);
        require(supplyCap == 0 || totalSupply + amount <= supplyCap, "SUPPLY_CAP");
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function burnFrom(bytes32 intentId, address from, uint256 amount) external only(burner) whenNotPaused once(intentId) {
        require(!frozen[from], "FROZEN");
        _debit(from, amount);
        totalSupply -= amount;
        emit Transfer(from, address(0), amount);
    }

    function transfer(address to, uint256 amount) external whenNotPaused returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    /// Same as transfer, tagged with the platform intent for idempotency and reconciliation.
    function transferWithIntent(bytes32 intentId, address to, uint256 amount) external whenNotPaused once(intentId) {
        _move(msg.sender, to, amount);
    }

    // --- IDENTITY (FREEZER = compliance key TC) --------------------------------

    function setAllowed(address account, uint64 until, uint256 perTxLimit) external only(freezer) {
        require(account != address(0), "ZERO_ADDRESS");
        allowlist[account] = Allow(until, perTxLimit);
        emit AllowlistUpdated(account, until, perTxLimit);
    }

    function setFrozen(address account, bool value) external only(freezer) {
        frozen[account] = value;
        emit Frozen(account, value);
    }

    function isAllowed(address account) public view returns (bool) {
        return allowlist[account].until >= block.timestamp;
    }

    // --- GOVERNANCE ------------------------------------------------------------

    function pause() external only(pauser) {
        paused = true;
        emit Paused(msg.sender);
    }

    /// Re-enabling is not risk-reducing: admin (timelock) only.
    function unpause() external only(admin) {
        paused = false;
        emit Unpaused(msg.sender);
    }

    function setSupplyCap(uint256 cap) external only(admin) {
        require(cap == 0 || cap >= totalSupply, "CAP_BELOW_SUPPLY");
        emit SupplyCapUpdated(supplyCap, cap);
        supplyCap = cap;
    }

    /// Court order / sanctions: move funds out of a FROZEN account. Admin (timelock) only.
    function clawback(bytes32 intentId, address from, address to, uint256 amount) external only(admin) once(intentId) {
        require(frozen[from], "NOT_FROZEN");
        require(!frozen[to] && isAllowed(to), "NOT_ALLOWLISTED");
        _debit(from, amount);
        balanceOf[to] += amount;
        emit Clawback(from, to, amount);
        emit Transfer(from, to, amount);
    }

    function setRole(bytes32 role, address holder) external only(admin) {
        require(holder != address(0), "ZERO_ADDRESS");
        require(
            holder != admin && holder != minter && holder != burner && holder != freezer && holder != pauser,
            "ROLES_NOT_SEPARATED"
        );
        address old = address(0);
        if (role == "MINTER") {
            old = minter;
            minter = holder;
        } else if (role == "BURNER") {
            old = burner;
            burner = holder;
        } else if (role == "FREEZER") {
            old = freezer;
            freezer = holder;
        } else if (role == "PAUSER") {
            old = pauser;
            pauser = holder;
        } else {
            revert("UNKNOWN_ROLE");
        }
        emit RoleUpdated(role, old, holder);
    }

    function setAdmin(address proposed) external only(admin) {
        pendingAdmin = proposed;
        emit AdminProposed(admin, proposed);
    }

    function acceptAdmin() external {
        require(msg.sender == pendingAdmin && msg.sender != address(0), "NOT_PENDING_ADMIN");
        emit AdminAccepted(admin, msg.sender);
        admin = msg.sender;
        pendingAdmin = address(0);
    }

    // --- internals -------------------------------------------------------------

    function _move(address from, address to, uint256 amount) internal {
        require(!frozen[from], "FROZEN");
        require(isAllowed(from), "NOT_ALLOWLISTED");
        _checkReceiver(to, amount);
        uint256 limit = allowlist[from].perTxLimit;
        require(limit == 0 || amount <= limit, "PER_TX_LIMIT");
        _debit(from, amount);
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }

    function _checkReceiver(address to, uint256 amount) internal view {
        require(to != address(0), "ZERO_ADDRESS");
        require(amount > 0, "AMOUNT_ZERO");
        require(!frozen[to], "FROZEN");
        require(isAllowed(to), "NOT_ALLOWLISTED");
    }

    function _debit(address from, uint256 amount) internal {
        uint256 bal = balanceOf[from];
        require(bal >= amount, "INSUFFICIENT_BALANCE");
        balanceOf[from] = bal - amount;
    }
}
