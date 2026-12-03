// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {console2} from "forge-std/console2.sol";
import {PoolSteps} from "./base/PoolSteps.sol";

/// @notice Our pool on either chain, from deployments/<chainId>.json: test tokens (reused when recorded), the pool
/// with the recorded `hook`, and background liquidity over -50%..+50% of the start price.
/// Deploy order: DeployV4 -> DeployFamiliar (factory, then the factory's own FamiliarHook) -> CreatePool (pool with
/// that hook, fixed fee) -> CreateVault (demo vault +-1%). SMOKE_SWAP=true also sells 1 base token.
/// INIT_TICK is the base token price in quote tokens as a tick (Hedera default -29529 ~= 0.0522 USD per HBAR).
///
///   node --env-file=<team key file> ../scripts/with-key.mjs -- \
///     forge script script/CreatePool.s.sol --rpc-url hedera_testnet --broadcast --slow --legacy \
///       --sender <deployer address>
contract CreatePool is PoolSteps {
    int24 internal constant HEDERA_DEFAULT_INIT_TICK = -29529;

    function run() external returns (Record memory r) {
        uint256 key = _deployerKey();
        r = _load();
        require(
            r.poolManager != address(0) && r.modifyLiquidityRouter != address(0) && r.swapRouter != address(0),
            "CreatePool: run DeployV4 first"
        );
        bool hedera = block.chainid == HEDERA_TESTNET;
        int24 initTick =
            hedera ? int24(vm.envOr("INIT_TICK", int256(HEDERA_DEFAULT_INIT_TICK))) : int24(vm.envInt("INIT_TICK"));
        TokenSpec memory base = hedera
            ? TokenSpec({name: "Familiar Test HBAR", symbol: "tHBAR"})
            : TokenSpec({name: "Familiar Test ETH", symbol: "tETH"});
        TokenSpec memory quote = TokenSpec({name: "Familiar Test USD", symbol: "tUSD"});

        vm.startBroadcast(key);
        _deployTestTokens(r, base, quote);
        _createPool(r, vm.addr(key), initTick);
        if (vm.envOr("SMOKE_SWAP", false)) _smokeSwap(r);
        vm.stopBroadcast();

        console2.log("base token", r.baseToken);
        console2.log("quote token", r.quoteToken);
        console2.log("hook", r.hook);
        console2.log("poolId");
        console2.logBytes32(r.poolId);
        _save(r);
    }
}
