// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";

/// @title FamiliarLimits
/// @notice The one limit check shared by FamiliarVault and FamiliarHook. A range move the agent sends alone must fit
/// the vault's current tier; anything outside needs the owner's EIP-712 signature.
///
/// | Tier | Share of the vault the agent may swap | Range move per action | Cooldown        |
/// |------|---------------------------------------|-----------------------|-----------------|
/// | 0    | none: every move needs a signature    | none                  | -               |
/// | 1    | 10%                                   | 1x range width        | set at deploy   |
/// | 2    | 25%                                   | 2x range width        | set at deploy   |
/// | 3    | 50%                                   | 4x range width        | set at deploy   |
///
/// - Share: value of the swap that rebalances the two tokens for the new range, divided by the vault's value, both
///   in token1 at the pool price before the move.
/// - Range move: the agent keeps the width (changing it is the owner's call), and the edge shift |newLower - oldLower|,
///   in ticks, must be at most the multiple times that width.
/// - Cooldown: seconds after the previous move before the agent may move alone again. Default 30 / 15 / 5 minutes;
///   demo deployments may shorten them to match the replay speed.
///
/// `check*` functions return the ABI-encoded custom error (empty when the move fits), so a view can report the exact
/// revert data a transaction would produce; `enforce` reverts with it.
library FamiliarLimits {
    uint8 internal constant MAX_TIER = 3;
    uint256 internal constant BPS = 10_000;

    /// @notice Tier 0: the agent cannot move alone; every move needs the owner's signature.
    error SignatureRequired();
    /// @notice The previous move was too recent; the agent may move alone again at `readyAt` (unix seconds).
    error CooldownActive(uint64 readyAt);
    /// @notice The new range has a different width; only the owner (own transaction or signature) changes the width.
    error WidthChanged(int24 widthTicks, int24 expectedTicks);
    /// @notice A range edge moved further than the tier allows.
    error MoveWidthExceeded(int24 shiftTicks, int24 limitTicks);
    /// @notice The rebalancing swap is a larger share of the vault than the tier allows (basis points, rounded up).
    error TierShareExceeded(uint256 shareBps, uint256 limitBps);
    /// @notice The vault has never placed liquidity, so there is no range to judge the agent's move from; the first
    /// placement needs the owner (own transaction or signature).
    error UnknownRange();
    /// @notice Tiers run from 0 to 3.
    error InvalidTier(uint8 tier);

    struct Limit {
        /// Largest swap value / vault value the agent may move alone, in basis points.
        uint16 shareBps;
        /// Largest edge shift per move, as a multiple of the old range width. Zero means tier 0.
        uint8 moveMultiple;
        /// Seconds between moves the agent makes alone.
        uint32 cooldown;
    }

    struct Move {
        int24 fromLower;
        int24 fromUpper;
        int24 toLower;
        int24 toUpper;
        /// Value of the rebalancing swap input, in token1.
        uint256 swapValue;
        /// Value of the whole vault (position + idle tokens), in token1.
        uint256 vaultValue;
        /// Time of the previous move (0 if none).
        uint64 lastMoveAt;
        /// Time of this move.
        uint64 at;
    }

    /// @notice The limits of `tier`. `cooldowns` are the tier 1, 2 and 3 cooldowns in seconds.
    function limitOf(uint8 tier, uint32[3] memory cooldowns) internal pure returns (Limit memory) {
        if (tier == 0) return Limit({shareBps: 0, moveMultiple: 0, cooldown: 0});
        if (tier == 1) return Limit({shareBps: 1_000, moveMultiple: 1, cooldown: cooldowns[0]});
        if (tier == 2) return Limit({shareBps: 2_500, moveMultiple: 2, cooldown: cooldowns[1]});
        if (tier == 3) return Limit({shareBps: 5_000, moveMultiple: 4, cooldown: cooldowns[2]});
        revert InvalidTier(tier);
    }

    /// @notice The whole check, in order: tier 0, cooldown, width, edge shift, share. Callers pass ranges the pool
    /// accepts (ticks within +-887272).
    function check(Limit memory limit, Move memory move) internal pure returns (bytes memory violation) {
        violation = checkTiming(limit, move.lastMoveAt, move.at);
        if (violation.length != 0) return violation;
        violation = checkRange(limit, move.fromLower, move.fromUpper, move.toLower, move.toUpper);
        if (violation.length != 0) return violation;
        return checkShare(limit, move.swapValue, move.vaultValue);
    }

    /// @notice Tier 0 and cooldown: what can be judged before the move's amounts are known.
    function checkTiming(Limit memory limit, uint64 lastMoveAt, uint64 at) internal pure returns (bytes memory) {
        if (limit.moveMultiple == 0) return abi.encodeWithSelector(SignatureRequired.selector);
        if (lastMoveAt != 0) {
            uint64 readyAt = lastMoveAt + limit.cooldown;
            if (at < readyAt) return abi.encodeWithSelector(CooldownActive.selector, readyAt);
        }
        return "";
    }

    /// @notice The width stays the same, and the range shifts at most `moveMultiple` times that width.
    function checkRange(Limit memory limit, int24 fromLower, int24 fromUpper, int24 toLower, int24 toUpper)
        internal
        pure
        returns (bytes memory)
    {
        // Ticks are bounded by +-887272, so every value below fits in int24.
        int256 width = int256(fromUpper) - fromLower;
        int256 newWidth = int256(toUpper) - toLower;
        if (newWidth != width) {
            // forge-lint: disable-next-line(unsafe-typecast) widths fit in int24 (see above).
            return abi.encodeWithSelector(WidthChanged.selector, int24(newWidth), int24(width));
        }
        int256 shift = _abs(int256(toLower) - fromLower);
        int256 maxShift = width * int256(uint256(limit.moveMultiple));
        if (shift > maxShift) {
            // forge-lint: disable-next-line(unsafe-typecast) shift <= 2 * 887272 and maxShift <= 4 * 2 * 887272 < 2^23.
            return abi.encodeWithSelector(MoveWidthExceeded.selector, int24(shift), int24(maxShift));
        }
        return "";
    }

    /// @notice The swap may be at most `shareBps` of the vault's value.
    function checkShare(Limit memory limit, uint256 swapValue, uint256 vaultValue)
        internal
        pure
        returns (bytes memory)
    {
        if (swapValue == 0) return "";
        uint256 shareBps = vaultValue == 0 ? type(uint256).max : FullMath.mulDivRoundingUp(swapValue, BPS, vaultValue);
        if (shareBps > limit.shareBps) {
            return abi.encodeWithSelector(TierShareExceeded.selector, shareBps, uint256(limit.shareBps));
        }
        return "";
    }

    /// @notice Reverts with `violation` when it is not empty.
    function enforce(bytes memory violation) internal pure {
        if (violation.length != 0) {
            assembly ("memory-safe") {
                revert(add(violation, 0x20), mload(violation))
            }
        }
    }

    function _abs(int256 x) private pure returns (int256) {
        return x < 0 ? -x : x;
    }
}
