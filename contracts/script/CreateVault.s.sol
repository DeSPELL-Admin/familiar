// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {console2} from "forge-std/console2.sol";
import {FamiliarLimits} from "../src/libraries/FamiliarLimits.sol";
import {PoolSteps} from "./base/PoolSteps.sol";

/// @notice Demo vault (DES-818) on our pool, after DeployFamiliar and CreatePool: the deployer opens a FamiliarVault
/// over about +-1% of the current price and deposits DEMO_BASE_AMOUNT base tokens (wei; default 10,000 tHBAR on
/// Hedera, 1 tETH elsewhere) plus the quote tokens worth the same. AGENT_ADDRESS (default: the deployer) may move it
/// up to TIER_CEILING (default 3). One vault per owner and pool: a re-run finds the existing one.
///
///   node --env-file=<team key file> ../scripts/with-key.mjs -- \
///     forge script script/CreateVault.s.sol --rpc-url hedera_testnet --broadcast --slow --legacy \
///       --sender <deployer address>
contract CreateVault is PoolSteps {
    function run() external returns (Record memory r) {
        uint256 key = _deployerKey();
        address deployer = vm.addr(key);
        r = _load();
        uint256 baseAmount = vm.envOr("DEMO_BASE_AMOUNT", block.chainid == HEDERA_TESTNET ? 10_000e18 : 1e18);
        address agent = vm.envOr("AGENT_ADDRESS", deployer);
        uint256 ceiling = vm.envOr("TIER_CEILING", uint256(FamiliarLimits.MAX_TIER));
        require(ceiling <= FamiliarLimits.MAX_TIER, "CreateVault: TIER_CEILING is 0..3");
        // forge-lint: disable-next-line(unsafe-typecast)
        uint8 tierCeiling = uint8(ceiling);

        vm.startBroadcast(key);
        _createDemoVault(r, deployer, agent, tierCeiling, baseAmount);
        vm.stopBroadcast();

        console2.log("demo vault", r.demoVault);
        _save(r);
    }
}
