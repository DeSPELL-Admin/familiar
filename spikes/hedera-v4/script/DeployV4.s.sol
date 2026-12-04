// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {console2} from "forge-std/console2.sol";
import {V4Steps} from "./base/V4Steps.sol";

/// @notice Step 1 alone: PoolManager (official v4-core 1.0.2 artifact) + test routers. Hedera only - on Unichain
/// Sepolia deployments/<chainId>.json holds the official PoolManager instead and CreatePool runs against it.
///
///   forge script script/DeployV4.s.sol --rpc-url hedera_testnet --broadcast --slow --legacy
contract DeployV4 is V4Steps {
    function run() external returns (Core memory core) {
        uint256 key = _deployerKey();
        address owner = vm.addr(key);
        vm.startBroadcast(key);
        core = _deployV4(owner);
        vm.stopBroadcast();
        console2.log("PoolManager", address(core.manager));
        console2.log("PoolModifyLiquidityTest", address(core.liquidityRouter));
        console2.log("PoolSwapTest", address(core.swapRouter));
        Pool memory none;
        _writeDeployments(owner, address(0), core, none);
    }
}
