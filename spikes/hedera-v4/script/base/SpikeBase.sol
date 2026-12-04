// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script} from "forge-std/Script.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";

/// @notice Shared helpers for the Hedera v4 spike scripts.
/// Every contract goes through the CREATE2 deployer proxy (already on Hedera testnet at the usual address), so
/// addresses are deterministic, forge's simulated addresses match the chain, and a re-run after a partial failure
/// skips what is already deployed instead of paying for it again (gas on Hedera testnet is ~1.6 HBAR per 1M gas).
abstract contract SpikeBase is Script {
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

    /// @dev Official v4-core 1.0.2 build (via-IR, 44,444,444 runs), shipped inside the npm package.
    string internal constant POOL_MANAGER_ARTIFACT =
        "node_modules/@uniswap/v4-core/out/PoolManager.sol/PoolManager.json";

    uint256 internal constant HOOK_SALT_SEARCH_LIMIT = 200_000;

    function _deployerKey() internal view returns (uint256) {
        return vm.envUint("DEPLOYER_PRIVATE_KEY");
    }

    function _predict(bytes32 salt, bytes memory initCode) internal pure returns (address) {
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), CREATE2_DEPLOYER, salt, keccak256(initCode)))))
        );
    }

    /// @dev Deploys `initCode` at the CREATE2 address for `salt`, or returns that address if code is already there.
    function _create2(bytes32 salt, bytes memory initCode) internal returns (address deployed) {
        address predicted = _predict(salt, initCode);
        if (predicted.code.length > 0) return predicted;
        (bool ok, bytes memory ret) = CREATE2_DEPLOYER.call(abi.encodePacked(salt, initCode));
        require(ok && ret.length == 20, "SpikeBase: CREATE2 deploy failed");
        // forge-lint: disable-next-line(unsafe-typecast)
        deployed = address(bytes20(ret));
        require(deployed == predicted, "SpikeBase: CREATE2 address mismatch");
        require(deployed.code.length > 0, "SpikeBase: no code at deployed address");
    }

    /// @dev First salt whose CREATE2 address has exactly `flags` in its low 14 bits (v4 hook permission bits).
    /// Unlike HookMiner.find this does not call EXTCODESIZE per candidate: on a fork every such call is an RPC
    /// round trip. The search is deterministic, so a re-run finds the same address and `_create2` reuses it.
    function _mineHookSalt(uint160 flags, bytes memory initCode) internal pure returns (bytes32 salt, address hook) {
        flags = flags & Hooks.ALL_HOOK_MASK;
        bytes32 codeHash = keccak256(initCode);
        for (uint256 i; i < HOOK_SALT_SEARCH_LIMIT; i++) {
            hook = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), CREATE2_DEPLOYER, i, codeHash)))));
            if (uint160(hook) & Hooks.ALL_HOOK_MASK == flags) return (bytes32(i), hook);
        }
        revert("SpikeBase: no hook salt found");
    }

    function _deploymentsPath() internal view returns (string memory) {
        return string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), ".json");
    }
}
