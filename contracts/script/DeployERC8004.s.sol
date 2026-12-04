// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {console2} from "forge-std/console2.sol";
import {ERC8004Steps} from "./base/ERC8004Steps.sol";

/// @notice The ERC-8004 registries for agent identity and reputation (DES-831), recorded in
/// deployments/<chainId>-erc8004.json. The same script on both chains: on Hedera testnet it finds the official
/// registries and sends nothing; on Unichain Sepolia it deploys the reference v2.0.0 implementation behind our own
/// proxies (see ERC8004Steps). Re-running keeps a recorded pair that still works.
///
///   node --env-file=<team key file> ../scripts/with-key.mjs -- \
///     forge script script/DeployERC8004.s.sol --rpc-url unichain_sepolia --broadcast --slow
contract DeployERC8004 is ERC8004Steps {
    function run() external returns (Registries memory r) {
        uint256 key = _deployerKey();
        r = _loadERC8004();
        vm.startBroadcast(key);
        _deployERC8004(r, vm.addr(key));
        vm.stopBroadcast();

        console2.log("official", r.official);
        console2.log("IdentityRegistry", r.identity);
        console2.log("ReputationRegistry", r.reputation);
        _saveERC8004(r);
    }
}
