// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TransientStateLibrary} from "@uniswap/v4-core/src/libraries/TransientStateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {SqrtPriceMath} from "@uniswap/v4-core/src/libraries/SqrtPriceMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {FixedPoint96} from "@uniswap/v4-core/src/libraries/FixedPoint96.sol";
import {SafeCast} from "@uniswap/v4-core/src/libraries/SafeCast.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

import {PoolAdapter} from "./PoolAdapter.sol";

/// @title V4PoolAdapter
/// @notice PoolAdapter for one Uniswap v4 pool, with or without a hook. The vault itself owns the position in the
/// PoolManager and settles every operation inside one `unlock`.
abstract contract V4PoolAdapter is PoolAdapter, IUnlockCallback {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;
    using StateLibrary for IPoolManager;
    using TransientStateLibrary for IPoolManager;

    error NotPoolManager();
    error NativeCurrencyNotSupported();
    error InvalidRange(int24 tickLower, int24 tickUpper);
    error SlippageExceeded(uint256 amountOut, uint256 minAmountOut);
    error InsufficientBalance();
    /// @notice A move left nothing in the new range (no position and no idle tokens that fit it).
    error NothingToMove();

    enum Op {
        Add,
        Remove,
        Move
    }

    struct Call {
        Op op;
        uint256 shareBps;
        int24 newLower;
        int24 newUpper;
        SwapIntent swap;
        bytes context;
    }

    /// Rounding slack kept back when sizing liquidity from token amounts, so the pool never asks for more than we hold.
    uint256 private constant ROUNDING_SLACK = 2;

    IPoolManager public immutable poolManager;
    PoolId public immutable poolId;
    Currency internal immutable currency0;
    Currency internal immutable currency1;
    uint24 internal immutable fee;
    int24 internal immutable tickSpacing;
    IHooks internal immutable hooks;

    /// @notice Liquidity of the vault's single position.
    uint128 public liquidity;

    constructor(IPoolManager manager, PoolKey memory key, int24 lower, int24 upper) {
        if (key.currency0.isAddressZero()) revert NativeCurrencyNotSupported();
        poolManager = manager;
        poolId = key.toId();
        (currency0, currency1, fee, tickSpacing, hooks) =
        (key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks);
        _validateRange(lower, upper);
        (tickLower, tickUpper) = (lower, upper);
    }

    /// @notice The pool this vault provides liquidity to.
    function poolKey() public view returns (PoolKey memory) {
        return PoolKey({currency0: currency0, currency1: currency1, fee: fee, tickSpacing: tickSpacing, hooks: hooks});
    }

    function token0() public view override returns (address) {
        return Currency.unwrap(currency0);
    }

    function token1() public view override returns (address) {
        return Currency.unwrap(currency1);
    }

    function _sqrtPriceX96() internal view override returns (uint160 sqrtPriceX96) {
        (sqrtPriceX96,,,) = poolManager.getSlot0(poolId);
    }

    function _positionAmounts(uint160 sqrtPriceX96) internal view override returns (uint256 amount0, uint256 amount1) {
        uint128 l = liquidity;
        if (l == 0) return (0, 0);
        uint160 sqrtA = TickMath.getSqrtPriceAtTick(tickLower);
        uint160 sqrtB = TickMath.getSqrtPriceAtTick(tickUpper);
        if (sqrtPriceX96 <= sqrtA) {
            amount0 = SqrtPriceMath.getAmount0Delta(sqrtA, sqrtB, l, false);
        } else if (sqrtPriceX96 < sqrtB) {
            amount0 = SqrtPriceMath.getAmount0Delta(sqrtPriceX96, sqrtB, l, false);
            amount1 = SqrtPriceMath.getAmount1Delta(sqrtA, sqrtPriceX96, l, false);
        } else {
            amount1 = SqrtPriceMath.getAmount1Delta(sqrtA, sqrtB, l, false);
        }
    }

    function _validateRange(int24 lower, int24 upper) internal view override {
        if (
            lower >= upper || lower < TickMath.minUsableTick(tickSpacing) || upper > TickMath.maxUsableTick(tickSpacing)
                || lower % tickSpacing != 0 || upper % tickSpacing != 0
        ) revert InvalidRange(lower, upper);
    }

    function _poolAdd(bytes memory context) internal override {
        _unlock(Call({op: Op.Add, shareBps: 0, newLower: 0, newUpper: 0, swap: _noSwap(), context: context}));
    }

    function _poolRemove(uint256 shareBps, bytes memory context)
        internal
        override
        returns (uint256 fees0, uint256 fees1)
    {
        bytes memory result = _unlock(
            Call({op: Op.Remove, shareBps: shareBps, newLower: 0, newUpper: 0, swap: _noSwap(), context: context})
        );
        (fees0, fees1) = abi.decode(result, (uint256, uint256));
    }

    function _poolMove(int24 newLower, int24 newUpper, SwapIntent memory swap, bytes memory context) internal override {
        _validateRange(newLower, newUpper);
        _unlock(Call({op: Op.Move, shareBps: 0, newLower: newLower, newUpper: newUpper, swap: swap, context: context}));
    }

    /// @inheritdoc IUnlockCallback
    function unlockCallback(bytes calldata raw) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        Call memory c = abi.decode(raw, (Call));
        PoolKey memory key = poolKey();
        uint256 fees0;
        uint256 fees1;

        if (c.op != Op.Add) {
            // A move takes the whole position (possibly none yet, when only idle tokens are placed); a withdrawal its share.
            // forge-lint: disable-next-line(unsafe-typecast) shareBps <= 10_000, so the result is at most `liquidity`.
            uint128 amount = c.op == Op.Move ? liquidity : uint128(uint256(liquidity) * c.shareBps / 10_000);
            if (amount != 0) {
                (, BalanceDelta fees) = poolManager.modifyLiquidity(
                    key,
                    ModifyLiquidityParams({
                        tickLower: tickLower,
                        tickUpper: tickUpper,
                        liquidityDelta: -int256(uint256(amount)),
                        salt: bytes32(0)
                    }),
                    c.context
                );
                liquidity -= amount;
                (fees0, fees1) = (_toUint(fees.amount0()), _toUint(fees.amount1()));
            }
        }

        if (c.op == Op.Move) {
            if (c.swap.amountIn != 0) _swap(key, c.swap);
            (tickLower, tickUpper) = (c.newLower, c.newUpper);
        }

        if (c.op != Op.Remove) {
            uint128 added = _addAvailable(key, c.context);
            if (c.op == Op.Move && added == 0) revert NothingToMove();
        }

        _settle(currency0);
        _settle(currency1);
        return abi.encode(fees0, fees1);
    }

    function _unlock(Call memory c) private returns (bytes memory) {
        return poolManager.unlock(abi.encode(c));
    }

    function _swap(PoolKey memory key, SwapIntent memory s) private {
        BalanceDelta delta = poolManager.swap(
            key,
            SwapParams({
                zeroForOne: s.zeroForOne,
                amountSpecified: -s.amountIn.toInt256(),
                sqrtPriceLimitX96: s.zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            ""
        );
        uint256 out = _toUint(s.zeroForOne ? delta.amount1() : delta.amount0());
        if (out < s.minAmountOut) revert SlippageExceeded(out, s.minAmountOut);
    }

    /// @dev Adds the largest liquidity that idle balances plus this unlock's credits can pay for.
    function _addAvailable(PoolKey memory key, bytes memory context) private returns (uint128 added) {
        uint256 avail0 = _available(currency0);
        uint256 avail1 = _available(currency1);
        added = _liquidityForAmounts(
            _sqrtPriceX96(),
            TickMath.getSqrtPriceAtTick(tickLower),
            TickMath.getSqrtPriceAtTick(tickUpper),
            avail0 > ROUNDING_SLACK ? avail0 - ROUNDING_SLACK : 0,
            avail1 > ROUNDING_SLACK ? avail1 - ROUNDING_SLACK : 0
        );
        if (added == 0) return 0;
        poolManager.modifyLiquidity(
            key,
            ModifyLiquidityParams({
                tickLower: tickLower, tickUpper: tickUpper, liquidityDelta: int256(uint256(added)), salt: bytes32(0)
            }),
            context
        );
        liquidity += added;
        hasRange = true;
    }

    /// @dev Largest liquidity the amounts pay for. Unlike periphery's LiquidityAmounts, which casts both legs to uint128
    /// before taking the smaller, this keeps both in uint256: with the price a hair above the lower edge, the token1 leg
    /// is astronomically large but unused, and casting it first would revert the whole deposit or move.
    function _liquidityForAmounts(uint160 sqrtP, uint160 sqrtA, uint160 sqrtB, uint256 amount0, uint256 amount1)
        private
        pure
        returns (uint128)
    {
        uint256 l;
        if (sqrtP <= sqrtA) {
            l = _liquidityFor0(sqrtA, sqrtB, amount0);
        } else if (sqrtP < sqrtB) {
            uint256 l0 = _liquidityFor0(sqrtP, sqrtB, amount0);
            uint256 l1 = _liquidityFor1(sqrtA, sqrtP, amount1);
            l = l0 < l1 ? l0 : l1;
        } else {
            l = _liquidityFor1(sqrtA, sqrtB, amount1);
        }
        // forge-lint: disable-next-line(unsafe-typecast) clamped to the uint128 range first.
        return l > type(uint128).max ? type(uint128).max : uint128(l);
    }

    function _liquidityFor0(uint160 sqrtA, uint160 sqrtB, uint256 amount0) private pure returns (uint256) {
        return FullMath.mulDiv(amount0, FullMath.mulDiv(sqrtA, sqrtB, FixedPoint96.Q96), sqrtB - sqrtA);
    }

    function _liquidityFor1(uint160 sqrtA, uint160 sqrtB, uint256 amount1) private pure returns (uint256) {
        return FullMath.mulDiv(amount1, FixedPoint96.Q96, sqrtB - sqrtA);
    }

    /// @dev Token balance plus the open delta for it in this unlock.
    function _available(Currency currency) private view returns (uint256) {
        // forge-lint: disable-next-line(unsafe-typecast) ERC20 balances stay far below 2^255.
        int256 total = int256(currency.balanceOfSelf()) + poolManager.currencyDelta(address(this), currency);
        if (total < 0) revert InsufficientBalance();
        // forge-lint: disable-next-line(unsafe-typecast) total is not negative here.
        return uint256(total);
    }

    function _settle(Currency currency) private {
        int256 delta = poolManager.currencyDelta(address(this), currency);
        if (delta < 0) {
            poolManager.sync(currency);
            // forge-lint: disable-next-line(unsafe-typecast) delta is negative, so -delta is positive.
            IERC20(Currency.unwrap(currency)).safeTransfer(address(poolManager), uint256(-delta));
            poolManager.settle();
        } else if (delta > 0) {
            // forge-lint: disable-next-line(unsafe-typecast) delta is positive.
            poolManager.take(currency, address(this), uint256(delta));
        }
    }

    function _noSwap() private pure returns (SwapIntent memory) {
        return SwapIntent({zeroForOne: false, amountIn: 0, minAmountOut: 0});
    }

    function _toUint(int128 x) private pure returns (uint256) {
        // forge-lint: disable-next-line(unsafe-typecast) only positive values are cast.
        return x > 0 ? uint256(uint128(x)) : 0;
    }
}
