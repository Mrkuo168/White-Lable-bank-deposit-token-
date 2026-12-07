// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AdminTimelock} from "../AdminTimelock.sol";
import {KeyRegistry} from "../KeyRegistry.sol";
import {SettlementConsumer} from "../SettlementConsumer.sol";

interface Vm {
    function warp(uint256 timestamp) external;
    function prank(address sender) external;
    function expectRevert(bytes calldata revertData) external;
}

/// Stand-in for the multisig / HSM-held proposer and the risk canceller.
contract Actor {
    function call(address target, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }
}

/// H-4: admin rights sit behind a timelock; risk-reducing actions stay instant.
contract AdminTimelockTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 constant DELAY = 1 days;
    address constant TOKEN = address(0x70C0);
    address constant SIGNER = address(0x5161);

    AdminTimelock timelock;
    KeyRegistry registry;
    SettlementConsumer consumer;
    Actor guardian;
    Actor canceller;

    function setUp() public {
        vm.warp(1_700_000_000);
        guardian = new Actor();
        canceller = new Actor();
        // This test contract plays the proposer (multisig).
        timelock = new AdminTimelock(address(this), address(canceller), DELAY);
        registry = new KeyRegistry(address(this), SIGNER, 1);
        consumer = new SettlementConsumer(address(registry), address(0xF0));

        registry.setGuardian(address(guardian));
        consumer.setGuardian(address(guardian));
        // Hand admin to the timelock (two-step), as the deploy script does.
        registry.setAdmin(address(timelock));
        consumer.setAdmin(address(timelock));
        timelock.acceptAdminOf(address(registry));
        timelock.acceptAdminOf(address(consumer));
    }

    function test_AdminIsTimelock() public view {
        require(registry.admin() == address(timelock), "registry admin");
        require(consumer.admin() == address(timelock), "consumer admin");
    }

    function test_FormerAdminCannotActDirectly() public {
        vm.expectRevert(abi.encodeWithSignature("Error(string)", "ADMIN_ONLY"));
        consumer.setAssetSupplyCap(TOKEN, 1);
    }

    function test_ChangeTakesEffectOnlyAfterDelay() public {
        bytes memory data = abi.encodeCall(SettlementConsumer.setAssetSupplyCap, (TOKEN, 500));
        timelock.schedule(address(consumer), data, bytes32("cap"));
        vm.expectRevert(abi.encodeWithSignature("Error(string)", "NOT_READY"));
        timelock.execute(address(consumer), data, bytes32("cap"));
        vm.warp(block.timestamp + DELAY);
        timelock.execute(address(consumer), data, bytes32("cap"));
        require(consumer.assetSupplyCap(TOKEN) == 500, "cap not applied");
    }

    function test_AddSignerGoesThroughTimelock() public {
        bytes memory data = abi.encodeCall(KeyRegistry.addSigner, (address(0xBEEF), 1));
        timelock.schedule(address(registry), data, bytes32(0));
        vm.warp(block.timestamp + DELAY);
        timelock.execute(address(registry), data, bytes32(0));
        require(registry.isSigner(address(0xBEEF)), "signer not added");
    }

    function test_OnlyProposerSchedules() public {
        bytes memory data = abi.encodeCall(SettlementConsumer.setAssetSupplyCap, (TOKEN, 1));
        vm.expectRevert(abi.encodeWithSignature("Error(string)", "PROPOSER_ONLY"));
        guardian.call(address(timelock), abi.encodeCall(AdminTimelock.schedule, (address(consumer), data, bytes32(0))));
    }

    function test_CancellerCanCancel() public {
        bytes memory data = abi.encodeCall(SettlementConsumer.setAssetSupplyCap, (TOKEN, 1));
        bytes32 id = timelock.schedule(address(consumer), data, bytes32(0));
        canceller.call(address(timelock), abi.encodeCall(AdminTimelock.cancel, (id)));
        vm.warp(block.timestamp + DELAY);
        vm.expectRevert(abi.encodeWithSignature("Error(string)", "NOT_SCHEDULED"));
        timelock.execute(address(consumer), data, bytes32(0));
    }

    function test_StaleOperationCannotRun() public {
        bytes memory data = abi.encodeCall(SettlementConsumer.setAssetSupplyCap, (TOKEN, 1));
        timelock.schedule(address(consumer), data, bytes32(0));
        vm.warp(block.timestamp + DELAY + 15 days);
        vm.expectRevert(abi.encodeWithSignature("Error(string)", "STALE"));
        timelock.execute(address(consumer), data, bytes32(0));
    }

    function test_GuardianPausesAtOnceButCannotUnpause() public {
        guardian.call(address(consumer), abi.encodeCall(SettlementConsumer.pause, ()));
        require(consumer.paused(), "not paused");
        vm.expectRevert(abi.encodeWithSignature("Error(string)", "ADMIN_ONLY"));
        guardian.call(address(consumer), abi.encodeCall(SettlementConsumer.unpause, ()));
    }

    function test_GuardianRevokesSignerAtOnceButCannotAdd() public {
        guardian.call(address(registry), abi.encodeCall(KeyRegistry.removeSigner, (SIGNER)));
        require(!registry.isSigner(SIGNER), "signer still active");
        vm.expectRevert(abi.encodeWithSignature("Error(string)", "ADMIN_ONLY"));
        guardian.call(address(registry), abi.encodeCall(KeyRegistry.addSigner, (SIGNER, 1)));
    }

    function test_DelayFloorAndSelfGovernance() public {
        vm.expectRevert(abi.encodeWithSignature("Error(string)", "DELAY_TOO_SHORT"));
        new AdminTimelock(address(this), address(canceller), 10 minutes);
        vm.expectRevert(abi.encodeWithSignature("Error(string)", "TIMELOCK_ONLY"));
        timelock.setMinDelay(2 days);
    }
}
