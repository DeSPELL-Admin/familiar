// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {V4Steps} from "../script/base/V4Steps.sol";
import {SpikeHook} from "../src/SpikeHook.sol";
import {TransientProbe} from "../src/TransientProbe.sol";

interface Owned {
    function owner() external view returns (address);
}

/// @dev Exposes the script steps so the test runs exactly the path the scripts broadcast.
contract StepsHarness is V4Steps {
    function probe() external returns (address, uint256) {
        return _probe();
    }

    function deployV4(address owner) external returns (Core memory) {
        return _deployV4(owner);
    }

    function createPool(Core memory core, int24 initTick) external returns (Pool memory) {
        return _createPool(core, address(this), initTick);
    }
}

/// @notice Local run of the spike before spending testnet HBAR.
contract SpikeFlowTest is Test {
    using StateLibrary for IPoolManager;

    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    /// @dev Runtime code of the CREATE2 deployer proxy, identical to what Hedera testnet has at that address.
    bytes internal constant CREATE2_DEPLOYER_CODE =
        hex"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";

    StepsHarness internal steps;

    function setUp() public {
        if (CREATE2_DEPLOYER.code.length == 0) vm.etch(CREATE2_DEPLOYER, CREATE2_DEPLOYER_CODE);
        steps = new StepsHarness();
    }

    function test_probe() public {
        (address probe, uint256 readBack) = steps.probe();
        assertEq(readBack, 818);
        assertEq(uint160(probe) & Hooks.ALL_HOOK_MASK, uint160(Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG));
        assertEq(TransientProbe(probe).lastSlotAtStart(), 0);
        // Re-running reuses the deployed probe.
        (address again,) = steps.probe();
        assertEq(again, probe);
    }

    function test_deployCreatePoolAndSwap() public {
        V4Steps.Core memory core = steps.deployV4(address(this));
        assertEq(address(core.manager).code.length, 24_009, "official PoolManager runtime size");
        assertEq(Owned(address(core.manager)).owner(), address(this), "owner is the deployer, not the CREATE2 proxy");

        V4Steps.Pool memory p = steps.createPool(core, -29529);
        assertEq(uint160(p.hook) & Hooks.ALL_HOOK_MASK, uint160(Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG));
        assertGt(core.manager.getLiquidity(p.id), 0, "background liquidity");
        assertEq(SpikeHook(p.hook).swapCount(p.id), 1, "hook saw the swap");
        assertEq(SpikeHook(p.hook).transientMatches(p.id), 1, "hook transient value survived beforeSwap -> afterSwap");
        (, int24 tick,,) = core.manager.getSlot0(p.id);
        assertLt(p.tickLower, tick, "price inside background range");
        assertGt(p.tickUpper, tick, "price inside background range");
        assertGe(p.tickUpper - p.tickLower, 4050 + 6930 - 10, "range spans about -50%..+50%");

        // Re-running reuses every contract and the initialized pool; only the smoke swap repeats.
        V4Steps.Pool memory again = steps.createPool(core, -29529);
        assertEq(again.hook, p.hook);
        assertEq(again.tHBAR, p.tHBAR);
        assertEq(SpikeHook(p.hook).swapCount(p.id), 2);
    }
}
