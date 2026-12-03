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

/// @notice Test stand-in for FamiliarHook: counts swaps, and passes the swap amount from beforeSwap to afterSwap
/// through transient storage (the same check the DES-818 Hedera testnet spike runs on chain), with FamiliarHook's
/// constructor (poolManager, factory) so a factory mock can deploy it the way FamiliarVaultFactory does.
contract CountingHook is BaseHook {
    using PoolIdLibrary for PoolKey;

    bytes32 private constant SWAP_SLOT = keccak256("familiar.spike.swap");

    address public immutable factory;
    mapping(PoolId => uint256) public swapCount;
    mapping(PoolId => uint256) public transientMatches;

    constructor(IPoolManager manager, address factory_) BaseHook(manager) {
        factory = factory_;
    }

    function getHookPermissions() public pure override returns (Hooks.Permissions memory p) {
        p.beforeSwap = true;
        p.afterSwap = true;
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
        swapCount[id] += 1;
        if (stored == params.amountSpecified) transientMatches[id] += 1;
        return (this.afterSwap.selector, 0);
    }
}
