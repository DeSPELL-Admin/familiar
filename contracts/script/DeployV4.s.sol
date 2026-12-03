// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {console2} from "forge-std/console2.sol";
import {PoolSteps} from "./base/PoolSteps.sol";

/// @notice Uniswap v4 core for our pools: PoolManager plus the v4-core test routers the scripts add liquidity and
/// swap through. Uniswap has no official v4 deployment on Hedera testnet, so there it deploys PoolManager from the
/// official v4-core 1.0.2 build artifact, unmodified. On Unichain Sepolia, record Uniswap's PoolManager as
/// `poolManager` in deployments/1301.json first and this only deploys the routers. Recorded contracts are reused.
///
///   node --env-file=<team key file> ../scripts/with-key.mjs -- \
///     forge script script/DeployV4.s.sol --rpc-url hedera_testnet --broadcast --slow --legacy \
///       --sender <deployer address>
contract DeployV4 is PoolSteps {
    function run() external returns (Record memory r) {
        uint256 key = _deployerKey();
        r = _load();
        vm.startBroadcast(key);
        _deployV4(r, vm.addr(key));
        vm.stopBroadcast();
        console2.log("PoolManager", r.poolManager);
        console2.log("PoolModifyLiquidityTest", r.modifyLiquidityRouter);
        console2.log("PoolSwapTest", r.swapRouter);
        _save(r);
    }
}
