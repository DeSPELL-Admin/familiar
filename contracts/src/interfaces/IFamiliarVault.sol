// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice What FamiliarHook reads from a vault.
interface IFamiliarVault {
    /// @notice Current tier, 0 to 3.
    function tier() external view returns (uint8);
}
