// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

import {FamiliarVault} from "./FamiliarVault.sol";

/// @title FamiliarVaultDeployer
/// @notice Holds FamiliarVault's creation code so FamiliarVaultFactory stays under the 24 KB contract size limit. An
/// external library: the factory reaches it by DELEGATECALL, so each vault is still created by (and owned as factory
/// by) FamiliarVaultFactory itself. Deploy scripts link it automatically.
library FamiliarVaultDeployer {
    function deploy(
        IPoolManager manager,
        PoolKey calldata key,
        int24 tickLower,
        int24 tickUpper,
        address owner,
        address agent,
        address scorer,
        uint8 tierCeiling,
        uint32[3] memory cooldowns
    ) external returns (FamiliarVault) {
        return new FamiliarVault(manager, key, tickLower, tickUpper, owner, agent, scorer, tierCeiling, cooldowns);
    }
}
