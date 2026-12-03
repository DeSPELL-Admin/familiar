// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script} from "forge-std/Script.sol";

/// @notice Shared helpers for the deploy scripts (Unichain Sepolia and Hedera testnet).
/// Contracts go through the CREATE2 deployer proxy (present on both chains at the usual address), so addresses are
/// deterministic, forge's simulated addresses match the chain, and a re-run after a partial failure reuses what is
/// already deployed. That matters on Hedera testnet, where gas costs ~1.6 HBAR per 1M gas.
/// The deployer key comes from scripts/with-key.mjs as DEPLOYER_PRIVATE_KEY (decision dec-2026-12-03-027).
abstract contract DeployBase is Script {
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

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
        require(ok && ret.length == 20, "DeployBase: CREATE2 deploy failed");
        // The proxy returns exactly the 20 address bytes (checked above), so the cast keeps all of them.
        // forge-lint: disable-next-line(unsafe-typecast)
        deployed = address(bytes20(ret));
        require(deployed == predicted, "DeployBase: CREATE2 address mismatch");
        require(deployed.code.length > 0, "DeployBase: no code at deployed address");
    }

    /// @dev deployments/<chainId>.json: the config file every step reads from and writes to.
    function _deploymentsPath() internal view returns (string memory) {
        return string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), ".json");
    }

    function _deployments() internal view returns (string memory json) {
        string memory path = _deploymentsPath();
        if (vm.isFile(path)) json = vm.readFile(path);
    }

    /// @dev Address recorded under `key`, or address(0) when the file or key is missing.
    function _recorded(string memory json, string memory key) internal view returns (address) {
        string memory path = string.concat(".", key);
        if (bytes(json).length == 0 || !vm.keyExistsJson(json, path)) return address(0);
        return vm.parseJsonAddress(json, path);
    }

    /// @dev Recorded address that still has code on this chain, or address(0).
    function _recordedContract(string memory json, string memory key) internal view returns (address a) {
        a = _recorded(json, key);
        if (a != address(0) && a.code.length == 0) a = address(0);
    }
}
