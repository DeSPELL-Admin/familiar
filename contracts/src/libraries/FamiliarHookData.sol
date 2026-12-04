// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @title FamiliarHookData
/// @notice What a FamiliarVault tells FamiliarHook about each liquidity change it makes, passed as v4 `hookData`.
library FamiliarHookData {
    enum Action {
        /// Owner adds tokens to the current range.
        Deposit,
        /// Owner takes a share of the position out.
        Withdraw,
        /// The range moves (remove, optional rebalancing swap, add).
        Move
    }

    struct Data {
        Action action;
        /// True when the owner sent it or signed it; the hook then skips the limit check.
        bool approved;
        /// Rebalancing swap input value, in token1 times 2^64 at the pre-move price, rounded up (Move only).
        uint256 swapValue;
        /// Vault value (position + idle tokens), in token1 times 2^64 at the pre-move price, rounded down (Move only).
        uint256 vaultValue;
    }

    function encode(Data memory data) internal pure returns (bytes memory) {
        return abi.encode(data);
    }

    function decode(bytes calldata hookData) internal pure returns (Data memory) {
        return abi.decode(hookData, (Data));
    }
}
