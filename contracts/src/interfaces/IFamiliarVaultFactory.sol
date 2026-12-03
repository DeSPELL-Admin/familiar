// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice What FamiliarHook needs from the factory: which addresses are its vaults, and the tier cooldowns.
interface IFamiliarVaultFactory {
    /// @notice True for every vault this factory created.
    function isVault(address account) external view returns (bool);

    /// @notice Tier 1, 2 and 3 cooldowns in seconds, shared by every vault and the hook.
    function cooldowns() external view returns (uint32[3] memory);
}
