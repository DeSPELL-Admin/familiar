// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @title PoolAdapter
/// @notice The slot through which FamiliarVault talks to a pool. The vault holds one concentrated-liquidity position
/// and keeps all limit logic to itself; an adapter only wraps add, remove and swap for one kind of pool.
/// @dev Implemented: Uniswap v4 (V4PoolAdapter). Planned: v3-style pools (Uniswap v3, SaucerSwap V2 on Hedera), so the
/// same vault rules can apply to existing deep pools that have no FamiliarHook.
abstract contract PoolAdapter {
    /// @notice The rebalancing swap of a range move, exact input.
    struct SwapIntent {
        bool zeroForOne;
        uint256 amountIn;
        uint256 minAmountOut;
    }

    /// @notice Lower tick of the vault's single position.
    int24 public tickLower;
    /// @notice Upper tick of the vault's single position.
    int24 public tickUpper;
    /// @notice The vault has added liquidity to a range at least once (FamiliarHook keeps the same fact in its record).
    /// Until then there is no range to limit a move from, so the agent cannot move alone.
    bool public hasRange;

    function token0() public view virtual returns (address);

    function token1() public view virtual returns (address);

    /// @notice Current pool price as sqrt(token1/token0) in Q64.96.
    function _sqrtPriceX96() internal view virtual returns (uint160);

    /// @notice Token amounts held by the position at `sqrtPriceX96`, excluding uncollected fees.
    function _positionAmounts(uint160 sqrtPriceX96) internal view virtual returns (uint256 amount0, uint256 amount1);

    /// @notice Rejects a range the pool cannot hold.
    function _validateRange(int24 lower, int24 upper) internal view virtual;

    /// @notice Puts every idle token that fits into the current range. `context` goes to the pool's hook.
    function _poolAdd(bytes memory context) internal virtual;

    /// @notice Takes `shareBps` of the position out to idle tokens and collects all of its fees.
    /// @return fees0 Fees collected in token0.
    /// @return fees1 Fees collected in token1.
    function _poolRemove(uint256 shareBps, bytes memory context) internal virtual returns (uint256 fees0, uint256 fees1);

    /// @notice Moves the whole position: remove all, optional rebalancing swap, add all to the new range.
    function _poolMove(int24 newLower, int24 newUpper, SwapIntent memory swap, bytes memory context) internal virtual;
}
