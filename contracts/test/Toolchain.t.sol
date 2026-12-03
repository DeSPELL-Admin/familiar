// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";

/// @notice Checks the compiler settings that Uniswap v4 contracts rely on.
/// v4 uses transient storage (EIP-1153), which needs evm_version = cancun or later.
contract ToolchainTest is Test {
    function test_TransientStorageRoundTrip() public {
        uint256 slot = uint256(keccak256("familiar.toolchain"));
        uint256 value;
        assembly {
            tstore(slot, 42)
            value := tload(slot)
        }
        assertEq(value, 42);
    }

    function test_TransientStorageStartsEmpty() public view {
        uint256 slot = uint256(keccak256("familiar.toolchain.empty"));
        uint256 value;
        assembly {
            value := tload(slot)
        }
        assertEq(value, 0);
    }
}
