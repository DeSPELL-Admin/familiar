// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";

import {FamiliarVault} from "../src/FamiliarVault.sol";
import {FamiliarLimits} from "../src/libraries/FamiliarLimits.sol";
import {PoolAdapter} from "../src/adapters/PoolAdapter.sol";
import {FamiliarFixture} from "./utils/FamiliarFixture.sol";

/// @notice Range moves by the agent on the FamiliarHook pool: what the hook passes and what it reverts.
contract FamiliarVaultMoveTest is FamiliarFixture {
    FamiliarVault internal vault;

    function setUp() public override {
        super.setUp();
        vault = _createVault(hookedKey, 2);
    }

    function test_AgentMoveWithinLimitsPasses() public {
        _setTier(vault, 1);
        // Shift both edges by 600 ticks (half the 1200-tick width) and swap about 5% of the vault.
        PoolAdapter.SwapIntent memory swap = _swap(10 ether, false, 0);
        (bytes memory violation,,) = vault.previewRebalance(0, 1200, swap);
        assertEq(violation.length, 0, "preview says it fits");

        vm.prank(agent);
        vault.rebalance(0, 1200, swap);

        assertEq(vault.tickLower(), 0);
        assertEq(vault.tickUpper(), 1200);
        assertGt(vault.liquidity(), 0);
        assertEq(vault.lastMoveAt(), block.timestamp);
        (int24 lower, int24 upper, uint64 lastMoveAt, bool hasRange) = hook.records(address(vault));
        assertEq(lower, 0, "hook recorded the new range");
        assertEq(upper, 1200);
        assertEq(lastMoveAt, block.timestamp);
        assertTrue(hasRange);
    }

    function test_HookRevertsSwapOverTierShare() public {
        _setTier(vault, 1);
        // Vault is worth about 200 token1; a 30 token1 swap is about 15%, over tier 1's 10%.
        PoolAdapter.SwapIntent memory swap = _swap(30 ether, false, 0);
        (bytes memory violation,, uint256 vaultValue) = vault.previewRebalance(0, 1200, swap);
        // forge-lint: disable-next-line(unsafe-typecast) first four bytes are the error selector.
        assertEq(bytes4(violation), FamiliarLimits.TierShareExceeded.selector);
        assertEq(
            violation,
            abi.encodeWithSelector(FamiliarLimits.TierShareExceeded.selector, _ceilBps(30 ether, vaultValue), 1000)
        );

        vm.expectRevert(_hookRevert(IHooks.beforeAddLiquidity.selector, violation));
        vm.prank(agent);
        vault.rebalance(0, 1200, swap);
    }

    function test_HookRevertsMoveOverWidth() public {
        _setTier(vault, 1);
        // Edges shift 1800 ticks; tier 1 allows 1x the 1200-tick width.
        bytes memory reason =
            abi.encodeWithSelector(FamiliarLimits.MoveWidthExceeded.selector, int24(1800), int24(1200));
        vm.expectRevert(_hookRevert(IHooks.beforeAddLiquidity.selector, reason));
        vm.prank(agent);
        vault.rebalance(1200, 2400, _noSwap());

        // Tier 2 allows 2x the width, so the same move passes.
        _setTier(vault, 2);
        vm.prank(agent);
        vault.rebalance(1200, 2400, _noSwap());
        assertEq(vault.tickLower(), 1200);
    }

    function test_HookRevertsDuringCooldown() public {
        _setTier(vault, 1);
        vm.prank(agent);
        vault.rebalance(-300, 900, _noSwap());
        uint64 readyAt = uint64(block.timestamp) + COOLDOWN1;

        vm.warp(block.timestamp + COOLDOWN1 - 1);
        bytes memory reason = abi.encodeWithSelector(FamiliarLimits.CooldownActive.selector, readyAt);
        vm.expectRevert(_hookRevert(IHooks.beforeRemoveLiquidity.selector, reason));
        vm.prank(agent);
        vault.rebalance(-600, 600, _noSwap());

        vm.warp(readyAt);
        vm.prank(agent);
        vault.rebalance(-600, 600, _noSwap());
        assertEq(vault.tickLower(), -600);
    }

    function test_HookRevertsAgentAtTierZero() public {
        assertEq(vault.tier(), 0, "vaults start at tier 0");
        bytes memory reason = abi.encodeWithSelector(FamiliarLimits.SignatureRequired.selector);
        vm.expectRevert(_hookRevert(IHooks.beforeRemoveLiquidity.selector, reason));
        vm.prank(agent);
        vault.rebalance(-590, 610, _noSwap());
    }

    function test_HookRevertsNarrowing() public {
        _setTier(vault, 3);
        bytes memory reason = abi.encodeWithSelector(FamiliarLimits.RangeNarrowed.selector, int24(600), int24(1200));
        vm.expectRevert(_hookRevert(IHooks.beforeAddLiquidity.selector, reason));
        vm.prank(agent);
        vault.rebalance(-300, 300, _noSwap());

        // Widening is allowed alone.
        vm.prank(agent);
        vault.rebalance(-1200, 1200, _noSwap());
        assertEq(vault.tickUpper(), 1200);
    }

    function test_OwnerMovesFreely() public {
        // Tier 0, far shift, narrowing and a large swap: the owner's own move always passes.
        vm.prank(owner);
        vault.rebalance(3000, 3200, _swap(60 ether, false, 0));
        assertEq(vault.tickLower(), 3000);
    }

    function test_StrangerCannotMove() public {
        vm.expectRevert(FamiliarVault.NotAgent.selector);
        vm.prank(stranger);
        vault.rebalance(0, 1200, _noSwap());
    }

    function test_SlippageGuard() public {
        _setTier(vault, 1);
        vm.expectRevert();
        vm.prank(agent);
        vault.rebalance(0, 1200, _swap(10 ether, false, 10 ether));
    }

    function _ceilBps(uint256 swapValue, uint256 vaultValue) internal pure returns (uint256) {
        return (swapValue * 10_000 + vaultValue - 1) / vaultValue;
    }
}

/// @notice Over-limit moves with the owner's EIP-712 signature.
contract FamiliarVaultSignatureTest is FamiliarFixture {
    FamiliarVault internal vault;
    uint256 internal deadline;

    function setUp() public override {
        super.setUp();
        vault = _createVault(hookedKey, 2);
        deadline = block.timestamp + 10 minutes;
    }

    function test_SignedMovePassesOverLimit() public {
        // Tier 0 (agent cannot move alone), 2400-tick shift and a ~30% swap: all over the limit.
        PoolAdapter.SwapIntent memory swap = _swap(60 ether, false, 0);
        (bytes memory violation,,) = vault.previewRebalance(1800, 3000, swap);
        // forge-lint: disable-next-line(unsafe-typecast) first four bytes are the error selector.
        assertEq(bytes4(violation), FamiliarLimits.SignatureRequired.selector);

        bytes memory sig = _signMove(vault, 1800, 3000, swap, deadline);
        vm.expectEmit(address(vault));
        emit FamiliarVault.Rebalanced(LOWER, UPPER, 1800, 3000, 60 ether, _vaultValue(), FamiliarVault.Mover.Signature);
        vm.prank(agent);
        vault.rebalanceWithSignature(1800, 3000, swap, deadline, sig);

        assertEq(vault.tickLower(), 1800);
        assertEq(vault.nonce(), 1);
    }

    function test_ExpiredSignatureFails() public {
        bytes memory sig = _signMove(vault, 1800, 3000, _noSwap(), deadline);
        vm.warp(deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(FamiliarVault.SignatureExpired.selector, deadline));
        vm.prank(agent);
        vault.rebalanceWithSignature(1800, 3000, _noSwap(), deadline, sig);
    }

    function test_SignatureAtDeadlinePasses() public {
        bytes memory sig = _signMove(vault, 1800, 3000, _noSwap(), deadline);
        vm.warp(deadline);
        vm.prank(agent);
        vault.rebalanceWithSignature(1800, 3000, _noSwap(), deadline, sig);
        assertEq(vault.tickLower(), 1800);
    }

    function test_SignatureCannotBeReplayed() public {
        bytes memory sig = _signMove(vault, 1800, 3000, _noSwap(), deadline);
        vm.startPrank(agent);
        vault.rebalanceWithSignature(1800, 3000, _noSwap(), deadline, sig);
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vault.rebalanceWithSignature(1800, 3000, _noSwap(), deadline, sig);
        vm.stopPrank();
    }

    function test_SignatureFromOtherChainFails() public {
        // Same vault address on both chains: the chain id in the domain keeps one chain's approval off the other.
        vm.chainId(1301);
        bytes32 unichainDomain = vault.domainSeparator();
        bytes memory sig = _signMove(vault, 1800, 3000, _noSwap(), deadline);

        vm.chainId(296);
        assertTrue(vault.domainSeparator() != unichainDomain);
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vm.prank(agent);
        vault.rebalanceWithSignature(1800, 3000, _noSwap(), deadline, sig);

        vm.chainId(1301);
        vm.prank(agent);
        vault.rebalanceWithSignature(1800, 3000, _noSwap(), deadline, sig);
    }

    function test_SignatureBindsRangeAndSwap() public {
        bytes memory sig = _signMove(vault, 1800, 3000, _swap(10 ether, false, 0), deadline);
        vm.startPrank(agent);
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vault.rebalanceWithSignature(1800, 3000, _swap(50 ether, false, 0), deadline, sig);
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vault.rebalanceWithSignature(1810, 3010, _swap(10 ether, false, 0), deadline, sig);
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vault.rebalanceWithSignature(1800, 3000, _swap(10 ether, false, 0), deadline + 1, sig);
        vm.stopPrank();
    }

    function test_OnlyOwnerSignatureCounts() public {
        uint256 agentKey = 0xB0B;
        vm.prank(owner);
        vault.setAgent(vm.addr(agentKey));
        bytes memory sig = _sign(agentKey, vault.rebalanceDigest(1800, 3000, _noSwap(), vault.nonce(), deadline));
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vm.prank(vm.addr(agentKey));
        vault.rebalanceWithSignature(1800, 3000, _noSwap(), deadline, sig);
    }

    function test_DigestMatchesEip712() public view {
        PoolAdapter.SwapIntent memory swap = _swap(1 ether, true, 2);
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "Rebalance(int24 tickLower,int24 tickUpper,bool zeroForOne,uint256 amountIn,uint256 minAmountOut,uint256 nonce,uint256 deadline)"
                ),
                int24(-1200),
                int24(600),
                true,
                uint256(1 ether),
                uint256(2),
                uint256(7),
                deadline
            )
        );
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("FamiliarVault"),
                keccak256("1"),
                block.chainid,
                address(vault)
            )
        );
        assertEq(vault.domainSeparator(), domain);
        assertEq(
            vault.rebalanceDigest(-1200, 600, swap, 7, deadline),
            keccak256(abi.encodePacked("\x19\x01", domain, structHash))
        );
    }

    function _vaultValue() internal view returns (uint256 value) {
        (,, value) = vault.totalValue();
    }
}

/// @notice Who may withdraw and change tiers.
contract FamiliarVaultRolesTest is FamiliarFixture {
    FamiliarVault internal vault;

    function setUp() public override {
        super.setUp();
        vault = _createVault(hookedKey, 2);
    }

    function test_OwnerWithdrawsToOwner() public {
        vm.prank(owner);
        (uint256 amount0, uint256 amount1) = vault.withdraw(10_000);
        assertApproxEqAbs(amount0, DEPOSIT, 10, "all of token0 back");
        assertApproxEqAbs(amount1, DEPOSIT, 10, "all of token1 back");
        assertEq(token0.balanceOf(owner), amount0);
        assertEq(token1.balanceOf(owner), amount1);
        assertEq(vault.liquidity(), 0);
        assertEq(token0.balanceOf(address(vault)), 0);
        assertEq(token1.balanceOf(address(vault)), 0);
    }

    function test_OwnerWithdrawsShare() public {
        vm.prank(owner);
        (uint256 amount0, uint256 amount1) = vault.withdraw(2_500);
        assertApproxEqAbs(amount0, DEPOSIT / 4, 10);
        assertApproxEqAbs(amount1, DEPOSIT / 4, 10);
        (,, uint256 left) = vault.totalValue();
        assertApproxEqAbs(left, 2 * DEPOSIT * 3 / 4, 20);
    }

    function test_WithdrawIncludesFees() public {
        _marketSwap(hookedKey, true, 50 ether);
        _marketSwap(hookedKey, false, 50 ether);
        vm.prank(owner);
        (uint256 amount0, uint256 amount1) = vault.withdraw(10_000);
        assertGt(amount0 + amount1, 2 * DEPOSIT, "swap fees earned by the vault come back too");
    }

    function test_OthersCannotWithdraw() public {
        address[3] memory others = [agent, scorer, stranger];
        for (uint256 i; i < others.length; i++) {
            vm.expectRevert(FamiliarVault.NotOwner.selector);
            vm.prank(others[i]);
            vault.withdraw(10_000);
        }
    }

    function test_InvalidWithdrawShare() public {
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(FamiliarVault.InvalidShare.selector, 0));
        vault.withdraw(0);
        vm.expectRevert(abi.encodeWithSelector(FamiliarVault.InvalidShare.selector, 10_001));
        vault.withdraw(10_001);
        vm.stopPrank();
    }

    function test_AgentCannotChangeSettings() public {
        vm.startPrank(agent);
        vm.expectRevert(FamiliarVault.NotOwner.selector);
        vault.setTier(3);
        vm.expectRevert(FamiliarVault.NotOwner.selector);
        vault.setTierCeiling(3);
        vm.expectRevert(FamiliarVault.NotOwner.selector);
        vault.setAgent(agent);
        vm.expectRevert(FamiliarVault.NotScorer.selector);
        vault.setTierByScore(1);
        vm.expectRevert(FamiliarVault.NotScorer.selector);
        vault.lowerTierForOwner(0);
        vm.expectRevert(FamiliarVault.NotOwner.selector);
        vault.deposit(1, 1);
        vm.expectRevert(FamiliarVault.NotFactory.selector);
        vault.addIdle();
        vm.stopPrank();
        assertEq(vault.tier(), 0);
    }

    function test_OwnerSetsAnyTierDirectly() public {
        vm.startPrank(owner);
        vault.setTier(3); // above the ceiling of 2
        assertEq(vault.tier(), 3);
        assertEq(uint8(vault.tierSource()), uint8(FamiliarVault.TierSource.Owner));
        vault.setTier(0);
        assertEq(vault.tier(), 0);
        vault.setTier(2);
        assertEq(vault.tier(), 2);
        vm.expectRevert(abi.encodeWithSelector(FamiliarLimits.InvalidTier.selector, 4));
        vault.setTier(4);
        vm.stopPrank();
    }

    function test_ScorerRaisesOneStepUpToCeiling() public {
        vm.startPrank(scorer);
        vm.expectRevert(abi.encodeWithSelector(FamiliarVault.TierRaiseNotAllowed.selector, 2, 2));
        vault.setTierByScore(2); // two steps at once

        vault.setTierByScore(1);
        vault.setTierByScore(2);
        assertEq(vault.tier(), 2);
        assertEq(uint8(vault.tierSource()), uint8(FamiliarVault.TierSource.Score));

        vm.expectRevert(abi.encodeWithSelector(FamiliarVault.TierRaiseNotAllowed.selector, 3, 2));
        vault.setTierByScore(3); // above the ceiling (preset)

        vault.setTierByScore(1); // one bad result: down at once
        assertEq(vault.tier(), 1);
        vm.stopPrank();
    }

    function test_ScorerCannotRaiseOwnerTierFurtherButCanLower() public {
        vm.prank(owner);
        vault.setTier(3);
        vm.prank(owner);
        vault.setTierCeiling(1);

        vm.startPrank(scorer);
        vault.setTierByScore(2); // a loss drops the owner-set tier one step
        assertEq(vault.tier(), 2);
        vm.expectRevert(abi.encodeWithSelector(FamiliarVault.TierRaiseNotAllowed.selector, 3, 1));
        vault.setTierByScore(3);
        vm.stopPrank();
    }

    function test_ScorerLowersOnOwnerRequestOnly() public {
        vm.prank(owner);
        vault.setTier(2);
        vm.startPrank(scorer);
        vault.lowerTierForOwner(0); // "don't act alone today"
        assertEq(vault.tier(), 0);
        assertEq(uint8(vault.tierSource()), uint8(FamiliarVault.TierSource.OwnerRequest));
        vm.expectRevert(abi.encodeWithSelector(FamiliarVault.TierNotLowered.selector, 1, 0));
        vault.lowerTierForOwner(1);
        vm.stopPrank();
    }

    function test_TierChangesMoveTheHookLimit() public {
        vm.prank(owner);
        vault.setTier(3);
        FamiliarLimits.Limit memory l = hook.limitOf(address(vault));
        assertEq(l.shareBps, 5_000);
        assertEq(l.moveMultiple, 4);
        assertEq(l.cooldown, COOLDOWN3);
        vm.prank(scorer);
        vault.lowerTierForOwner(1);
        l = hook.limitOf(address(vault));
        assertEq(l.shareBps, 1_000);
        assertEq(l.cooldown, COOLDOWN1);
    }
}

/// @notice The vault enforces the same limits itself on a pool without FamiliarHook.
contract FamiliarVaultPlainPoolTest is FamiliarFixture {
    FamiliarVault internal vault;

    function setUp() public override {
        super.setUp();
        vault = _createVault(plainKey, 2);
        _setTier(vault, 1);
    }

    function test_VaultRevertsSwapOverTierShare() public {
        PoolAdapter.SwapIntent memory swap = _swap(30 ether, false, 0);
        (bytes memory violation,,) = vault.previewRebalance(0, 1200, swap);
        // forge-lint: disable-next-line(unsafe-typecast) first four bytes are the error selector.
        assertEq(bytes4(violation), FamiliarLimits.TierShareExceeded.selector);
        vm.expectRevert(violation);
        vm.prank(agent);
        vault.rebalance(0, 1200, swap);
    }

    function test_VaultRevertsMoveOverWidthAndCooldown() public {
        vm.expectRevert(abi.encodeWithSelector(FamiliarLimits.MoveWidthExceeded.selector, int24(1800), int24(1200)));
        vm.prank(agent);
        vault.rebalance(1200, 2400, _noSwap());

        vm.prank(agent);
        vault.rebalance(0, 1200, _noSwap());
        vm.expectRevert(
            abi.encodeWithSelector(FamiliarLimits.CooldownActive.selector, uint64(block.timestamp) + COOLDOWN1)
        );
        vm.prank(agent);
        vault.rebalance(-600, 600, _noSwap());
    }

    function test_SignedMovePassesWithoutHook() public {
        uint256 deadline = block.timestamp + 1 hours;
        PoolAdapter.SwapIntent memory swap = _swap(60 ether, false, 0);
        bytes memory sig = _signMove(vault, 3000, 4200, swap, deadline);
        vm.prank(agent);
        vault.rebalanceWithSignature(3000, 4200, swap, deadline, sig);
        assertEq(vault.tickLower(), 3000);
    }
}

/// @notice Random deposits, moves and swaps: rounding never makes the vault owe the pool more than it holds, the hook's
/// record follows the vault, and a full withdrawal empties the vault to the owner.
contract FamiliarVaultFuzzTest is FamiliarFixture {
    using StateLibrary for IPoolManager;

    function testFuzz_OwnerMoveThenWithdrawAll(
        uint256 amount0,
        uint256 amount1,
        int24 centerSeed,
        int24 halfWidthSeed,
        bool zeroForOne,
        uint256 swapSeed
    ) public {
        amount0 = bound(amount0, 1e12, 100 ether);
        amount1 = bound(amount1, 1e12, 100 ether);
        int24 center = int24(bound(centerSeed, -300, 300)) * SPACING;
        int24 halfWidth = int24(bound(halfWidthSeed, 1, 300)) * SPACING;

        token0.mint(owner, amount0);
        token1.mint(owner, amount1);
        vm.startPrank(owner);
        token0.approve(address(factory), amount0);
        token1.approve(address(factory), amount1);
        FamiliarVault vault = factory.createVault(hookedKey, LOWER, UPPER, agent, 3, amount0, amount1);
        assertGt(vault.liquidity(), 0);

        (uint256 held0, uint256 held1,) = vault.totalValue();
        uint256 amountIn = bound(swapSeed, 0, (zeroForOne ? held0 : held1) / 2);
        vault.rebalance(center - halfWidth, center + halfWidth, _swap(amountIn, zeroForOne, 0));
        assertEq(vault.tickLower(), center - halfWidth);
        assertEq(vault.tickUpper(), center + halfWidth);
        (int24 lower, int24 upper,,) = hook.records(address(vault));
        assertEq(lower, center - halfWidth);
        assertEq(upper, center + halfWidth);

        (uint256 out0, uint256 out1) = vault.withdraw(10_000);
        vm.stopPrank();
        assertEq(vault.liquidity(), 0);
        assertEq(token0.balanceOf(address(vault)), 0);
        assertEq(token1.balanceOf(address(vault)), 0);
        assertEq(token0.balanceOf(owner), out0);
        assertEq(token1.balanceOf(owner), out1);
    }

    /// Regression (found by fuzzing): with the price a hair above the range's lower edge, sizing liquidity must not
    /// revert on the unused token1 leg.
    function test_MoveWhenPriceSitsJustAboveLowerEdge() public {
        FamiliarVault vault = _createVault(hookedKey, 3);
        vm.prank(owner);
        vault.rebalance(0, 540, _swap(2, false, 0)); // the 2-wei swap lifts the price just off tick 0
        assertGt(vault.liquidity(), 0);
        (uint160 sqrtPriceX96,,,) = manager.getSlot0(hookedKey.toId());
        assertGt(sqrtPriceX96, PRICE_ONE);
        // A deposit at that price works too.
        token0.mint(owner, 1 ether);
        vm.startPrank(owner);
        token0.approve(address(vault), 1 ether);
        vault.deposit(1 ether, 0);
        vm.stopPrank();
    }

    function testFuzz_WithdrawShareIsProportional(uint256 shareBps) public {
        shareBps = bound(shareBps, 1, 10_000);
        FamiliarVault vault = _createVault(hookedKey, 2);
        (,, uint256 before) = vault.totalValue();
        vm.prank(owner);
        (uint256 out0, uint256 out1) = vault.withdraw(shareBps);
        (,, uint256 left) = vault.totalValue();
        // At price 1 both tokens are worth the same; each side loses at most a couple of wei to rounding.
        assertApproxEqAbs(out0 + out1, before * shareBps / 10_000, 4);
        assertApproxEqAbs(left, before - before * shareBps / 10_000, 4);
    }

    /// The agent's in-limit moves at tier 3 keep passing one after another, a cooldown apart. Each new range keeps
    /// the current price inside (so the vault holds both tokens it needs) and each swap is at most a fifth of the vault.
    function testFuzz_AgentMovesWithinLimits(int24[4] memory shifts, uint256[4] memory swaps) public {
        FamiliarVault vault = _createVault(hookedKey, 3);
        _setTier(vault, 3);
        for (uint256 i; i < shifts.length; i++) {
            _agentStep(vault, shifts[i], swaps[i]);
            vm.warp(block.timestamp + COOLDOWN3);
        }
    }

    function _agentStep(FamiliarVault vault, int24 shiftSeed, uint256 swapSeed) internal {
        int24 shift = _shiftKeepingPrice(vault, shiftSeed);
        int24 newLower = vault.tickLower() + shift;
        int24 newUpper = vault.tickUpper() + shift;
        PoolAdapter.SwapIntent memory swap = _smallSwap(vault, swapSeed);
        (bytes memory violation,,) = vault.previewRebalance(newLower, newUpper, swap);
        assertEq(violation, "");
        vm.prank(agent);
        vault.rebalance(newLower, newUpper, swap);
        assertEq(vault.tickLower(), newLower);
    }

    /// A shift in whole tick spacings with newLower <= tick - SPACING and newUpper >= tick + SPACING.
    function _shiftKeepingPrice(FamiliarVault vault, int24 seed) internal view returns (int24) {
        (, int24 tick,,) = manager.getSlot0(hookedKey.toId());
        int256 minSteps = _ceilDiv(int256(tick) + SPACING - vault.tickUpper(), SPACING);
        int256 maxSteps = _floorDiv(int256(tick) - SPACING - vault.tickLower(), SPACING);
        return int24(bound(seed, minSteps, maxSteps)) * SPACING;
    }

    /// A swap of at most a fifth of the vault's value and half of the input token it holds.
    function _smallSwap(FamiliarVault vault, uint256 seed) internal view returns (PoolAdapter.SwapIntent memory) {
        (uint256 held0, uint256 held1, uint256 value) = vault.totalValue();
        bool zeroForOne = seed % 2 == 1;
        uint256 held = zeroForOne ? held0 : held1;
        uint256 cap = value / 5 < held / 2 ? value / 5 : held / 2;
        return _swap(bound(seed, 0, cap), zeroForOne, 0);
    }

    function _floorDiv(int256 a, int256 b) internal pure returns (int256 q) {
        q = a / b;
        if (a % b != 0 && (a < 0) != (b < 0)) q--;
    }

    function _ceilDiv(int256 a, int256 b) internal pure returns (int256) {
        return -_floorDiv(-a, b);
    }
}
