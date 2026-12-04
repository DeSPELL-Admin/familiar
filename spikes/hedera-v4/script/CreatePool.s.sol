// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {console2} from "forge-std/console2.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {V4Steps} from "./base/V4Steps.sol";

/// @notice Step 2 alone (chain-agnostic): reads PoolManager and routers from deployments/<chainId>.json, then
/// tokens, mined hook, pool, background liquidity and one smoke swap. INIT_TICK overrides the start price.
///
///   forge script script/CreatePool.s.sol --rpc-url hedera_testnet --broadcast --slow --legacy
contract CreatePool is V4Steps {
    function run() external returns (Pool memory p) {
        uint256 key = _deployerKey();
        address owner = vm.addr(key);
        Core memory core = _readCore();
        int24 initTick = int24(vm.envOr("INIT_TICK", int256(DEFAULT_INIT_TICK)));
        vm.startBroadcast(key);
        p = _createPool(core, owner, initTick);
        vm.stopBroadcast();
        console2.log("hook", p.hook);
        console2.logBytes32(PoolId.unwrap(p.id));
        _writeDeployments(owner, address(0), core, p);
    }
}
