// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {console2} from "forge-std/console2.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {V4Steps} from "./base/V4Steps.sol";
import {SpikeHook} from "../src/SpikeHook.sol";

/// @notice The whole Hedera v4 spike in one broadcast (Uniswap has no official v4 deployment on Hedera):
///   0. TransientProbe at a CREATE2 address mined for hook flag bits; TSTORE/TLOAD in one transaction.
///      Nothing here assumes the deployer's Hedera account is hollow: it may already have its key (Hip583 checks
///      lazy create on a fresh address instead), and addresses come from CREATE2, not the EVM nonce.
///   1. PoolManager from the official v4-core 1.0.2 artifact (24,009 bytes) + v4-core test routers.
///   2. tHBAR/tUSD test tokens, SpikeHook at a mined address, pool, background liquidity -50%..+50%, one swap.
/// Writes deployments/<chainId>.json. Re-running after a partial failure skips what is already on chain.
///
///   node --env-file=<team key file> ../../scripts/with-key.mjs -- \
///     forge script script/RunSpike.s.sol --rpc-url hedera_testnet --broadcast --slow --legacy
contract RunSpike is V4Steps {
    using StateLibrary for IPoolManager;

    function run() external {
        uint256 key = _deployerKey();
        address owner = vm.addr(key);
        int24 initTick = int24(vm.envOr("INIT_TICK", int256(DEFAULT_INIT_TICK)));

        vm.startBroadcast(key);
        (address probe, uint256 readBack) = _probe();
        Core memory core = _deployV4(owner);
        Pool memory p = _createPool(core, owner, initTick);
        vm.stopBroadcast();

        console2.log("TransientProbe", probe);
        console2.log("  low 14 bits (0xC0 = beforeSwap|afterSwap)", uint160(probe) & Hooks.ALL_HOOK_MASK);
        console2.log("  TLOAD after TSTORE", readBack);
        console2.log("PoolManager", address(core.manager));
        console2.log("  runtime size", address(core.manager).code.length);
        console2.log("PoolModifyLiquidityTest", address(core.liquidityRouter));
        console2.log("PoolSwapTest", address(core.swapRouter));
        console2.log("tHBAR", p.tHBAR);
        console2.log("tUSD", p.tUSD);
        console2.log("SpikeHook", p.hook);
        console2.log("  low 14 bits", uint160(p.hook) & Hooks.ALL_HOOK_MASK);
        console2.log("poolId");
        console2.logBytes32(PoolId.unwrap(p.id));
        console2.log("pool liquidity", core.manager.getLiquidity(p.id));
        console2.log("hook swapCount", SpikeHook(p.hook).swapCount(p.id));
        console2.log("hook transientMatches", SpikeHook(p.hook).transientMatches(p.id));

        _writeDeployments(owner, probe, core, p);
    }
}
