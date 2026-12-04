// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Cheap on-chain probe for the two EVM features Uniswap v4 depends on.
/// - Transient storage (EIP-1153): `probe` writes with TSTORE and reads back with TLOAD in the same transaction,
///   and checks the slot started empty (transient storage must be cleared between transactions).
/// - CREATE2 hook addresses: the probe script deploys this contract through the CREATE2 deployer proxy at a salt
///   mined so the low 14 address bits equal v4 hook permission flags, then checks the address matches the prediction.
contract TransientProbe {
    event Probed(uint256 written, uint256 readBack, uint256 slotAtStart);

    uint256 public lastWritten;
    uint256 public lastReadBack;
    uint256 public lastSlotAtStart;

    function probe(uint256 value) external returns (uint256 readBack) {
        uint256 slotAtStart;
        assembly ("memory-safe") {
            slotAtStart := tload(0)
            tstore(0, value)
            readBack := tload(0)
        }
        lastWritten = value;
        lastReadBack = readBack;
        lastSlotAtStart = slotAtStart;
        emit Probed(value, readBack, slotAtStart);
    }

    /// @notice Reads the transient slot in a fresh call. Must be 0 after `probe` because the slot is per-transaction.
    function peek() external view returns (uint256 value) {
        assembly ("memory-safe") {
            value := tload(0)
        }
    }
}
