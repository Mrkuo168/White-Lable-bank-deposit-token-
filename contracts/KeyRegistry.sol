// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract KeyRegistry {
    address public admin;
    address public pendingAdmin;
    /// May revoke a signer immediately (e.g. suspected key compromise); cannot add one.
    address public guardian;
    mapping(address => bool) public isSigner;
    mapping(address => uint8) public roleMask; // bit i set => signer may sign intent i

    event AdminUpdated(address indexed oldAdmin, address indexed newAdmin);
    event GuardianUpdated(address indexed oldGuardian, address indexed newGuardian);
    event AdminTransferStarted(address indexed currentAdmin, address indexed pendingAdmin);
    event SignerAdded(address indexed signer);
    event SignerRolesSet(address indexed signer, uint8 roles);
    event SignerRemoved(address indexed signer);

    modifier onlyAdmin() {
        _onlyAdmin();
        _;
    }

    function _onlyAdmin() internal view {
        require(msg.sender == admin, "ADMIN_ONLY");
    }

    constructor(address initialAdmin, address initialSigner, uint8 initialRoles) {
        require(initialAdmin != address(0), "ADMIN_ZERO");
        admin = initialAdmin;
        guardian = initialAdmin;
        emit AdminUpdated(address(0), initialAdmin);
        emit GuardianUpdated(address(0), initialAdmin);
        if (initialSigner != address(0)) {
            isSigner[initialSigner] = true;
            roleMask[initialSigner] = initialRoles;
            emit SignerAdded(initialSigner);
            emit SignerRolesSet(initialSigner, initialRoles);
        }
    }

    /// Two-step handover: the new admin must call acceptAdmin() itself.
    function setAdmin(address newAdmin) external onlyAdmin {
        require(newAdmin != address(0), "ADMIN_ZERO");
        pendingAdmin = newAdmin;
        emit AdminTransferStarted(admin, newAdmin);
    }

    function acceptAdmin() external {
        require(msg.sender == pendingAdmin, "PENDING_ADMIN_ONLY");
        address oldAdmin = admin;
        admin = msg.sender;
        pendingAdmin = address(0);
        emit AdminUpdated(oldAdmin, msg.sender);
    }

    function addSigner(address signer, uint8 roles) external onlyAdmin {
        require(signer != address(0), "SIGNER_ZERO");
        require(!isSigner[signer], "SIGNER_EXISTS");
        isSigner[signer] = true;
        roleMask[signer] = roles;
        emit SignerAdded(signer);
        emit SignerRolesSet(signer, roles);
    }

    function setGuardian(address newGuardian) external onlyAdmin {
        require(newGuardian != address(0), "GUARDIAN_ZERO");
        emit GuardianUpdated(guardian, newGuardian);
        guardian = newGuardian;
    }

    /// Revoking only reduces risk, so the guardian may do it without the timelock.
    function removeSigner(address signer) external {
        require(msg.sender == admin || msg.sender == guardian, "REMOVE_UNAUTHORIZED");
        require(isSigner[signer], "SIGNER_MISSING");
        isSigner[signer] = false;
        roleMask[signer] = 0;
        emit SignerRemoved(signer);
    }

    function isAuthorized(address signer) external view returns (bool) {
        return isSigner[signer];
    }

    function canSign(address signer, uint8 intent) external view returns (bool) {
        if (intent > 7 || !isSigner[signer]) return false;
        return roleMask[signer] & uint8(1 << intent) != 0;
    }
}
