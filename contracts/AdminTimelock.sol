// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IAcceptAdmin {
    function acceptAdmin() external;
}

/// @title AdminTimelock
/// @notice Holds the admin role of KeyRegistry and SettlementConsumer so that no
/// single key can change signers, caps or relayers on the spot. Every admin call
/// is proposed by `proposer` (a multisig such as Safe, or an HSM-held key under
/// dual control), becomes executable only after `minDelay`, and can be cancelled
/// by the proposer or the `canceller` (risk / compliance) while it waits.
/// Emergency actions that only reduce risk (pause, removing a signer) are given
/// to a separate guardian on the target contracts and do not go through here.
contract AdminTimelock {
    uint256 public constant MIN_DELAY_FLOOR = 1 hours;
    uint256 public constant GRACE_PERIOD = 14 days;

    address public proposer;
    address public canceller;
    uint256 public minDelay;
    /// operation id => earliest execution time (0 = not scheduled)
    mapping(bytes32 => uint256) public readyAt;

    event CallScheduled(bytes32 indexed id, address indexed target, bytes data, bytes32 salt, uint256 readyAt);
    event CallExecuted(bytes32 indexed id, address indexed target, bytes data);
    event CallCancelled(bytes32 indexed id, address indexed by);
    event ProposerUpdated(address indexed oldProposer, address indexed newProposer);
    event CancellerUpdated(address indexed oldCanceller, address indexed newCanceller);
    event MinDelayUpdated(uint256 oldDelay, uint256 newDelay);

    modifier onlyProposer() {
        require(msg.sender == proposer, "PROPOSER_ONLY");
        _;
    }

    modifier onlySelf() {
        require(msg.sender == address(this), "TIMELOCK_ONLY");
        _;
    }

    constructor(address initialProposer, address initialCanceller, uint256 initialDelay) {
        require(initialProposer != address(0), "PROPOSER_ZERO");
        require(initialCanceller != address(0), "CANCELLER_ZERO");
        require(initialDelay >= MIN_DELAY_FLOOR, "DELAY_TOO_SHORT");
        proposer = initialProposer;
        canceller = initialCanceller;
        minDelay = initialDelay;
        emit ProposerUpdated(address(0), initialProposer);
        emit CancellerUpdated(address(0), initialCanceller);
        emit MinDelayUpdated(0, initialDelay);
    }

    function operationId(address target, bytes calldata data, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode(target, data, salt));
    }

    function schedule(address target, bytes calldata data, bytes32 salt) external onlyProposer returns (bytes32 id) {
        require(target != address(0), "TARGET_ZERO");
        id = operationId(target, data, salt);
        require(readyAt[id] == 0, "ALREADY_SCHEDULED");
        uint256 when = block.timestamp + minDelay;
        readyAt[id] = when;
        emit CallScheduled(id, target, data, salt, when);
    }

    function execute(address target, bytes calldata data, bytes32 salt) external onlyProposer {
        bytes32 id = operationId(target, data, salt);
        uint256 when = readyAt[id];
        require(when != 0, "NOT_SCHEDULED");
        require(block.timestamp >= when, "NOT_READY");
        require(block.timestamp <= when + GRACE_PERIOD, "STALE");
        delete readyAt[id];
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        emit CallExecuted(id, target, data);
    }

    function cancel(bytes32 id) external {
        require(msg.sender == proposer || msg.sender == canceller, "CANCEL_UNAUTHORIZED");
        require(readyAt[id] != 0, "NOT_SCHEDULED");
        delete readyAt[id];
        emit CallCancelled(id, msg.sender);
    }

    /// Completes a two-step admin handover that the target's current admin has
    /// already offered to this timelock. It cannot grant anything that was not
    /// offered, so anyone may call it (this lets a deployer finish set-up).
    function acceptAdminOf(address target) external {
        IAcceptAdmin(target).acceptAdmin();
    }

    // --- Self-governed settings: only reachable through schedule + execute ---

    function setProposer(address newProposer) external onlySelf {
        require(newProposer != address(0), "PROPOSER_ZERO");
        emit ProposerUpdated(proposer, newProposer);
        proposer = newProposer;
    }

    function setCanceller(address newCanceller) external onlySelf {
        require(newCanceller != address(0), "CANCELLER_ZERO");
        emit CancellerUpdated(canceller, newCanceller);
        canceller = newCanceller;
    }

    function setMinDelay(uint256 newDelay) external onlySelf {
        require(newDelay >= MIN_DELAY_FLOOR, "DELAY_TOO_SHORT");
        emit MinDelayUpdated(minDelay, newDelay);
        minDelay = newDelay;
    }
}
