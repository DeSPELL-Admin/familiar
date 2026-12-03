// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice What FamiliarVaultFactory reads from a pool's hook before creating a vault on it.
interface IFamiliarHook {
    /// @notice The factory whose vaults the hook limits.
    function factory() external view returns (address);
}
