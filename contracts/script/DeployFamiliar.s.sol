// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {console2} from "forge-std/console2.sol";
import {FamiliarHook, FAMILIAR_HOOK_FLAGS} from "../src/FamiliarHook.sol";
import {FamiliarVaultFactory} from "../src/FamiliarVaultFactory.sol";
import {PoolSteps} from "./base/PoolSteps.sol";

/// @notice FamiliarVaultFactory and its FamiliarHook (DES-816) on top of DeployV4, recorded in
/// deployments/<chainId>.json: the factory, then factory.deployHook(salt) with the salt mined for deployer = factory
/// (the factory only accepts the hook it deployed). CreatePool then makes the pool with that hook.
/// The factory creates vaults through the external FamiliarVaultDeployer library: forge links it and deploys it first
/// through the CREATE2 deployer (one more transaction, skipped when it already exists). Forge sends that transaction
/// before run() from --sender, not from the broadcast key, so --sender must be the deployer's address; run() stops
/// early when it is not.
/// SCORER_ADDRESS is the one account every vault accepts tier updates from (DES-828). It is fixed in the factory, so
/// changing it means a new factory, hook and pool. Defaults to the recorded scorer, then the deployer.
///
///   node --env-file=<team key file> ../scripts/with-key.mjs -- \
///     forge script script/DeployFamiliar.s.sol --rpc-url hedera_testnet --broadcast --slow --legacy \
///       --sender <deployer address>
contract DeployFamiliar is PoolSteps {
    function run() external returns (Record memory r) {
        uint256 key = _deployerKey();
        require(tx.origin == vm.addr(key), "DeployFamiliar: pass --sender <deployer address> (library deploy)");
        r = _load();
        require(r.poolManager != address(0), "DeployFamiliar: run DeployV4 first");
        r.scorer = vm.envOr("SCORER_ADDRESS", r.scorer != address(0) ? r.scorer : vm.addr(key));

        vm.startBroadcast(key);
        _deployFactory(r, type(FamiliarVaultFactory).creationCode, [uint32(1800), 900, 300]);
        _deployHook(r, type(FamiliarHook).creationCode, FAMILIAR_HOOK_FLAGS);
        vm.stopBroadcast();

        console2.log("scorer", r.scorer);
        console2.log("FamiliarVaultFactory", r.factory);
        console2.log("FamiliarHook", r.hook);
        _save(r);
    }
}
