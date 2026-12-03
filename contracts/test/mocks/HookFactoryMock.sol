// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {CountingHook} from "./CountingHook.sol";

/// @notice Test stand-in for FamiliarVaultFactory (DES-816): same constructor, and deploys its one hook itself with
/// CREATE2 in deployHook(salt). BaseHook's constructor reverts unless the address carries the hook's permission bits.
contract HookFactoryMock {
    error HookAlreadyDeployed(address hook);

    address public immutable poolManager;
    address public immutable scorer;
    uint32[3] public cooldowns;
    address public hook;

    constructor(IPoolManager manager, address scorer_, uint32[3] memory cooldowns_) {
        poolManager = address(manager);
        scorer = scorer_;
        cooldowns = cooldowns_;
    }

    function deployHook(bytes32 salt) external returns (address deployed) {
        if (hook != address(0)) revert HookAlreadyDeployed(hook);
        deployed = address(new CountingHook{salt: salt}(IPoolManager(poolManager), address(this)));
        hook = deployed;
    }
}
