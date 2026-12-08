// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AdminTimelock} from "../AdminTimelock.sol";
import {DepositTokenV2} from "../DepositTokenV2.sol";

interface Vm {
    function warp(uint256 timestamp) external;
    function prank(address sender) external;
    function expectRevert(bytes calldata revertData) external;
}

/// D-4: five powers on five keys, allowlist with expiry/limit, freeze, pause, cap, no EIP-712.
contract DepositTokenV2Test {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address constant MINTER = address(0x71); // T1m
    address constant BURNER = address(0x72); // T1r
    address constant FREEZER = address(0x7C); // TC
    address constant PAUSER = address(0x70E); // T0e
    address constant ALICE = address(0xA11CE);
    address constant BOB = address(0xB0B);
    uint256 constant DELAY = 2 days;

    AdminTimelock timelock;
    DepositTokenV2 token;

    function _err(string memory reason) internal pure returns (bytes memory) {
        return abi.encodeWithSignature("Error(string)", reason);
    }

    function setUp() public {
        vm.warp(1_800_000_000);
        timelock = new AdminTimelock(address(this), address(0xCA), DELAY);
        token = new DepositTokenV2("Demo TWD Deposit Token", "TWDTD", address(this), MINTER, BURNER, FREEZER, PAUSER);
        token.setAdmin(address(timelock));
        timelock.acceptAdminOf(address(token));
        vm.prank(FREEZER);
        token.setAllowed(ALICE, uint64(block.timestamp + 365 days), 0);
        vm.prank(FREEZER);
        token.setAllowed(BOB, uint64(block.timestamp + 365 days), 50e18);
    }

    function test_AdminIsTimelock() public view {
        require(token.admin() == address(timelock), "admin");
    }

    function test_MintOnlyByMinterAndOncePerIntent() public {
        vm.expectRevert(_err("ROLE_MISSING"));
        vm.prank(BURNER);
        token.mint("i1", ALICE, 100e18);
        vm.prank(MINTER);
        token.mint("i1", ALICE, 100e18);
        require(token.balanceOf(ALICE) == 100e18 && token.totalSupply() == 100e18, "minted");
        require(token.executed("i1"), "executed");
        vm.expectRevert(_err("DUPLICATE_INTENT"));
        vm.prank(MINTER);
        token.mint("i1", ALICE, 100e18);
    }

    function test_MintToNonAllowlistedRefused() public {
        vm.expectRevert(_err("NOT_ALLOWLISTED"));
        vm.prank(MINTER);
        token.mint("i1", address(0xBAD), 1e18);
    }

    function test_AllowlistExpiryAndPerTxLimit() public {
        vm.prank(MINTER);
        token.mint("i1", BOB, 100e18);
        vm.expectRevert(_err("PER_TX_LIMIT"));
        vm.prank(BOB);
        token.transfer(ALICE, 60e18);
        vm.prank(BOB);
        token.transfer(ALICE, 50e18);
        vm.warp(block.timestamp + 366 days);
        vm.expectRevert(_err("NOT_ALLOWLISTED"));
        vm.prank(BOB);
        token.transfer(ALICE, 1e18);
    }

    function test_BurnerCannotMintMinterCannotBurn() public {
        vm.prank(MINTER);
        token.mint("i1", ALICE, 10e18);
        vm.expectRevert(_err("ROLE_MISSING"));
        vm.prank(MINTER);
        token.burnFrom("i2", ALICE, 1e18);
        vm.prank(BURNER);
        token.burnFrom("i2", ALICE, 4e18);
        require(token.totalSupply() == 6e18, "burned");
    }

    function test_FreezeBlocksBothSides() public {
        vm.prank(MINTER);
        token.mint("i1", ALICE, 10e18);
        vm.prank(FREEZER);
        token.setFrozen(ALICE, true);
        vm.expectRevert(_err("FROZEN"));
        vm.prank(ALICE);
        token.transfer(BOB, 1e18);
        vm.expectRevert(_err("FROZEN"));
        vm.prank(MINTER);
        token.mint("i2", ALICE, 1e18);
    }

    function test_PauseInstantUnpauseOnlyThroughTimelock() public {
        vm.prank(PAUSER);
        token.pause();
        vm.expectRevert(_err("PAUSED"));
        vm.prank(MINTER);
        token.mint("i1", ALICE, 1e18);
        vm.expectRevert(_err("ROLE_MISSING"));
        vm.prank(PAUSER);
        token.unpause();
        bytes memory data = abi.encodeCall(DepositTokenV2.unpause, ());
        timelock.schedule(address(token), data, bytes32("up"));
        vm.warp(block.timestamp + DELAY);
        timelock.execute(address(token), data, bytes32("up"));
        require(!token.paused(), "unpaused");
    }

    function test_SupplyCapAndClawbackGoThroughTimelock() public {
        bytes memory cap = abi.encodeCall(DepositTokenV2.setSupplyCap, (100e18));
        timelock.schedule(address(token), cap, bytes32("cap"));
        vm.warp(block.timestamp + DELAY);
        timelock.execute(address(token), cap, bytes32("cap"));
        vm.prank(MINTER);
        token.mint("i1", ALICE, 100e18);
        vm.expectRevert(_err("SUPPLY_CAP"));
        vm.prank(MINTER);
        token.mint("i2", ALICE, 1);

        vm.prank(FREEZER);
        token.setFrozen(ALICE, true);
        bytes memory cb = abi.encodeCall(DepositTokenV2.clawback, (bytes32("i3"), ALICE, BOB, 30e18));
        timelock.schedule(address(token), cb, bytes32("cb"));
        vm.warp(block.timestamp + DELAY);
        timelock.execute(address(token), cb, bytes32("cb"));
        require(token.balanceOf(BOB) == 30e18, "clawback");
    }

    function test_RolesMustStaySeparated() public {
        bytes memory data = abi.encodeCall(DepositTokenV2.setRole, (bytes32("BURNER"), MINTER));
        timelock.schedule(address(token), data, bytes32("r"));
        vm.warp(block.timestamp + DELAY);
        vm.expectRevert(_err("ROLES_NOT_SEPARATED"));
        timelock.execute(address(token), data, bytes32("r"));
    }
}
