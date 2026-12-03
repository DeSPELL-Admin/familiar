// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {FamiliarLimits} from "../src/libraries/FamiliarLimits.sol";

contract LimitsHarness {
    function enforce(bytes memory violation) external pure {
        FamiliarLimits.enforce(violation);
    }

    function limitOf(uint8 tier) external pure returns (FamiliarLimits.Limit memory) {
        return FamiliarLimits.limitOf(tier, [uint32(1800), 900, 300]);
    }
}

/// @notice The limit-check library alone, against the tier table written out by hand.
contract FamiliarLimitsTest is Test {
    int24 internal constant MAX_TICK = 887272;
    uint32[3] internal cooldowns = [uint32(1800), 900, 300];
    LimitsHarness internal harness = new LimitsHarness();

    function test_TierTable() public view {
        _assertLimit(0, 0, 0, 0);
        _assertLimit(1, 1_000, 1, 1800);
        _assertLimit(2, 2_500, 2, 900);
        _assertLimit(3, 5_000, 4, 300);
    }

    function test_InvalidTierReverts() public {
        vm.expectRevert(abi.encodeWithSelector(FamiliarLimits.InvalidTier.selector, 4));
        harness.limitOf(4);
    }

    function test_EnforceRevertsWithTheEncodedError() public {
        bytes memory v = abi.encodeWithSelector(FamiliarLimits.CooldownActive.selector, uint64(1234));
        vm.expectRevert(v);
        harness.enforce(v);
        harness.enforce(""); // empty passes
    }

    function test_AgentKeepsTheWidth() public view {
        FamiliarLimits.Limit memory t3 = FamiliarLimits.limitOf(3, cooldowns);
        // Narrowing and widening both need the owner, at any tier.
        assertEq(
            FamiliarLimits.check(t3, _move(-600, 600, -300, 300, 0, 1, 0, 1)),
            abi.encodeWithSelector(FamiliarLimits.WidthChanged.selector, int24(600), int24(1200))
        );
        assertEq(
            FamiliarLimits.check(t3, _move(-600, 600, -1200, 1200, 0, 1, 0, 1)),
            abi.encodeWithSelector(FamiliarLimits.WidthChanged.selector, int24(2400), int24(1200))
        );
    }

    function test_EdgesOfEachLimit() public view {
        FamiliarLimits.Limit memory t1 = FamiliarLimits.limitOf(1, cooldowns);
        // Exactly 10% share and exactly 1x width shift pass.
        assertEq(FamiliarLimits.check(t1, _move(-600, 600, 600, 1800, 10, 100, 1000, 2800)).length, 0);
        // One wei more swap fails.
        assertEq(
            FamiliarLimits.check(t1, _move(-600, 600, 600, 1800, 1001, 10_000, 0, 1)),
            abi.encodeWithSelector(FamiliarLimits.TierShareExceeded.selector, 1001, 1000)
        );
        // One tick more shift fails.
        assertEq(
            FamiliarLimits.check(t1, _move(-600, 600, 601, 1801, 0, 1, 0, 1)),
            abi.encodeWithSelector(FamiliarLimits.MoveWidthExceeded.selector, int24(1201), int24(1200))
        );
        // One second short of the cooldown fails; at the cooldown passes.
        assertEq(
            FamiliarLimits.check(t1, _move(-600, 600, -600, 600, 0, 1, 1000, 2799)),
            abi.encodeWithSelector(FamiliarLimits.CooldownActive.selector, uint64(2800))
        );
        // Swap with an empty vault always exceeds.
        assertEq(
            FamiliarLimits.check(t1, _move(-600, 600, -600, 600, 1, 0, 0, 1)),
            abi.encodeWithSelector(FamiliarLimits.TierShareExceeded.selector, type(uint256).max, 1000)
        );
    }

    /// The library returns exactly what the plan's tier table says, for any move. Half the runs keep the width, so
    /// the shift and share checks are reached, not only the width check.
    function testFuzz_CheckMatchesTierTable(
        uint8 tierSeed,
        int24 fromLower,
        int24 fromUpper,
        int24 toLower,
        int24 toUpper,
        uint256 swapValue,
        uint256 vaultValue,
        uint64 lastMoveAt,
        uint64 at
    ) public view {
        uint8 tier = uint8(bound(tierSeed, 0, 3));
        (fromLower, fromUpper) = _range(fromLower, fromUpper);
        (toLower, toUpper) = _range(toLower, toUpper);
        if (tierSeed % 2 == 0) (toLower, toUpper) = _sameWidth(fromLower, fromUpper, toLower);
        swapValue = bound(swapValue, 0, type(uint128).max);
        vaultValue = bound(vaultValue, 0, type(uint128).max);
        lastMoveAt = uint64(bound(lastMoveAt, 0, type(uint32).max));
        at = uint64(bound(at, 0, type(uint32).max));
        FamiliarLimits.Move memory m =
            _move(fromLower, fromUpper, toLower, toUpper, swapValue, vaultValue, lastMoveAt, at);

        assertEq(FamiliarLimits.check(FamiliarLimits.limitOf(tier, cooldowns), m), _spec(tier, m));
    }

    /// A move that fits a tier also fits every higher tier, except for the cooldown of the move just before it.
    function testFuzz_HigherTierNeverStricter(
        uint8 tierSeed,
        int24 fromLower,
        int24 fromUpper,
        int24 toLower,
        int24 toUpper,
        uint256 swapValue,
        uint256 vaultValue
    ) public view {
        uint8 tier = uint8(bound(tierSeed, 0, 2));
        (fromLower, fromUpper) = _range(fromLower, fromUpper);
        (toLower, toUpper) = _range(toLower, toUpper);
        if (toUpper % 2 == 0) (toLower, toUpper) = _sameWidth(fromLower, fromUpper, toLower);
        swapValue = bound(swapValue, 0, type(uint128).max);
        vaultValue = bound(vaultValue, 0, type(uint128).max);
        FamiliarLimits.Move memory m = _move(fromLower, fromUpper, toLower, toUpper, swapValue, vaultValue, 0, 1);
        if (FamiliarLimits.check(FamiliarLimits.limitOf(tier, cooldowns), m).length == 0) {
            assertEq(FamiliarLimits.check(FamiliarLimits.limitOf(tier + 1, cooldowns), m).length, 0);
        }
    }

    // -------------------------------------------------------------- reference

    /// The tier table from the plan, written out independently of the library.
    function _spec(uint8 tier, FamiliarLimits.Move memory m) internal pure returns (bytes memory) {
        uint256[4] memory shareBps = [uint256(0), 1000, 2500, 5000];
        int256[4] memory multiple = [int256(0), 1, 2, 4];
        uint64[4] memory cooldown = [uint64(0), 1800, 900, 300];

        if (tier == 0) return abi.encodeWithSelector(FamiliarLimits.SignatureRequired.selector);
        if (m.lastMoveAt != 0 && m.at < m.lastMoveAt + cooldown[tier]) {
            return abi.encodeWithSelector(FamiliarLimits.CooldownActive.selector, m.lastMoveAt + cooldown[tier]);
        }
        int256 oldWidth = int256(m.fromUpper) - m.fromLower;
        int256 newWidth = int256(m.toUpper) - m.toLower;
        if (newWidth != oldWidth) {
            // forge-lint: disable-next-line(unsafe-typecast) bounded ticks keep widths inside int24.
            return abi.encodeWithSelector(FamiliarLimits.WidthChanged.selector, int24(newWidth), int24(oldWidth));
        }
        int256 shift = int256(m.toLower) - m.fromLower;
        if (shift < 0) shift = -shift;
        if (shift > multiple[tier] * oldWidth) {
            // forge-lint: disable-next-line(unsafe-typecast) bounded ticks keep both values inside int24.
            int24 maxShift = int24(multiple[tier] * oldWidth);
            // forge-lint: disable-next-line(unsafe-typecast) as above.
            return abi.encodeWithSelector(FamiliarLimits.MoveWidthExceeded.selector, int24(shift), maxShift);
        }
        if (m.swapValue != 0) {
            if (m.vaultValue == 0) {
                return
                    abi.encodeWithSelector(FamiliarLimits.TierShareExceeded.selector, type(uint256).max, shareBps[tier]);
            }
            if (m.swapValue * 10_000 > shareBps[tier] * m.vaultValue) {
                uint256 ceil = (m.swapValue * 10_000 + m.vaultValue - 1) / m.vaultValue;
                return abi.encodeWithSelector(FamiliarLimits.TierShareExceeded.selector, ceil, shareBps[tier]);
            }
        }
        return "";
    }

    /// A range of the same width as [fromLower, fromUpper], placed near `seed` and inside the tick bounds.
    function _sameWidth(int24 fromLower, int24 fromUpper, int24 seed) internal pure returns (int24 lower, int24 upper) {
        int24 width = fromUpper - fromLower;
        lower = int24(bound(seed, -MAX_TICK, MAX_TICK - width));
        upper = lower + width;
    }

    function _range(int24 a, int24 b) internal pure returns (int24 lower, int24 upper) {
        lower = int24(bound(a, -MAX_TICK, MAX_TICK - 1));
        upper = int24(bound(b, lower + 1, MAX_TICK));
    }

    function _move(
        int24 fromLower,
        int24 fromUpper,
        int24 toLower,
        int24 toUpper,
        uint256 swapValue,
        uint256 vaultValue,
        uint64 lastMoveAt,
        uint64 at
    ) internal pure returns (FamiliarLimits.Move memory) {
        return FamiliarLimits.Move({
            fromLower: fromLower,
            fromUpper: fromUpper,
            toLower: toLower,
            toUpper: toUpper,
            swapValue: swapValue,
            vaultValue: vaultValue,
            lastMoveAt: lastMoveAt,
            at: at
        });
    }

    function _assertLimit(uint8 tier, uint16 shareBps, uint8 multiple, uint32 cooldown) internal view {
        FamiliarLimits.Limit memory l = FamiliarLimits.limitOf(tier, cooldowns);
        assertEq(l.shareBps, shareBps);
        assertEq(l.moveMultiple, multiple);
        assertEq(l.cooldown, cooldown);
    }
}
