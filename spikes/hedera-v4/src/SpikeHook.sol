// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {BaseHook} from "@uniswap/v4-periphery/src/utils/BaseHook.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

/// @notice Stand-in hook for the Hedera v4 spike until FamiliarHook (DES-816) exists.
/// It proves a CREATE2-mined hook address is honoured by PoolManager on Hedera: beforeSwap and afterSwap only run
/// when the address carries those permission bits. beforeSwap hands a value to afterSwap through transient storage,
/// so a counted swap also shows hook-level TSTORE/TLOAD working inside a real v4 swap.
contract SpikeHook is BaseHook {
    using PoolIdLibrary for PoolKey;

    /// @dev Transient slot used to pass the swap amount from beforeSwap to afterSwap.
    bytes32 private constant SWAP_SLOT = keccak256("familiar.spike.swap");

    event SwapSeen(PoolId indexed poolId, int256 amountSpecified, bool transientMatched);

    mapping(PoolId => uint256) public swapCount;
    mapping(PoolId => uint256) public transientMatches;

    constructor(IPoolManager manager) BaseHook(manager) {}

    function getHookPermissions() public pure override returns (Hooks.Permissions memory) {
        return Hooks.Permissions({
            beforeInitialize: false,
            afterInitialize: false,
            beforeAddLiquidity: false,
            afterAddLiquidity: false,
            beforeRemoveLiquidity: false,
            afterRemoveLiquidity: false,
            beforeSwap: true,
            afterSwap: true,
            beforeDonate: false,
            afterDonate: false,
            beforeSwapReturnDelta: false,
            afterSwapReturnDelta: false,
            afterAddLiquidityReturnDelta: false,
            afterRemoveLiquidityReturnDelta: false
        });
    }

    function _beforeSwap(address, PoolKey calldata, SwapParams calldata params, bytes calldata)
        internal
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        bytes32 slot = SWAP_SLOT;
        int256 amount = params.amountSpecified;
        assembly ("memory-safe") {
            tstore(slot, amount)
        }
        return (this.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }

    function _afterSwap(address, PoolKey calldata key, SwapParams calldata params, BalanceDelta, bytes calldata)
        internal
        override
        returns (bytes4, int128)
    {
        bytes32 slot = SWAP_SLOT;
        int256 stored;
        assembly ("memory-safe") {
            stored := tload(slot)
            tstore(slot, 0)
        }
        PoolId id = key.toId();
        bool matched = stored == params.amountSpecified;
        swapCount[id] += 1;
        if (matched) transientMatches[id] += 1;
        emit SwapSeen(id, params.amountSpecified, matched);
        return (this.afterSwap.selector, 0);
    }
}
