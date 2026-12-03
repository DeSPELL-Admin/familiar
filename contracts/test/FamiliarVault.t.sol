// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";

import {FamiliarVault} from "../src/FamiliarVault.sol";
import {FamiliarLimits} from "../src/libraries/FamiliarLimits.sol";
import {PoolAdapter} from "../src/adapters/PoolAdapter.sol";
import {V4PoolAdapter} from "../src/adapters/V4PoolAdapter.sol";
import {FamiliarFixture} from "./utils/FamiliarFixture.sol";

/// @notice Range moves by the agent on the FamiliarHook pool: what the hook passes and what it reverts.
contract FamiliarVaultMoveTest is FamiliarFixture {
    using StateLibrary for IPoolManager;
    FamiliarVault internal vault;

    function setUp() public override {
        super.setUp();
        vault = _createVault(hookedKey, 2);
    }

    function test_AgentMoveWithinLimitsPasses() public {
        _setTier(vault, 1);
        // Shift both edges by 600 ticks (half the 1200-tick width) and swap about 5% of the vault.
        PoolAdapter.SwapIntent memory swap = _swap(10 ether, false, 0);
        (bytes memory violation,,) = vault.previewRebalance(_req(0, 1200, swap));
        assertEq(violation.length, 0, "preview says it fits");

        vm.prank(agent);
        vault.rebalance(_req(0, 1200, swap));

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
        (bytes memory violation,, uint256 vaultValue) = vault.previewRebalance(_req(0, 1200, swap));
        // forge-lint: disable-next-line(unsafe-typecast) first four bytes are the error selector.
        assertEq(bytes4(violation), FamiliarLimits.TierShareExceeded.selector);
        assertEq(
            violation,
            abi.encodeWithSelector(FamiliarLimits.TierShareExceeded.selector, _ceilBps(30 ether, vaultValue), 1000)
        );

        vm.expectRevert(_hookRevert(IHooks.beforeAddLiquidity.selector, violation));
        vm.prank(agent);
        vault.rebalance(_req(0, 1200, swap));
    }

    function test_HookRevertsMoveOverWidth() public {
        _setTier(vault, 1);
        // Edges shift 1800 ticks; tier 1 allows 1x the 1200-tick width.
        bytes memory reason =
            abi.encodeWithSelector(FamiliarLimits.MoveWidthExceeded.selector, int24(1800), int24(1200));
        vm.expectRevert(_hookRevert(IHooks.beforeAddLiquidity.selector, reason));
        vm.prank(agent);
        vault.rebalance(_req(1200, 2400, _noSwap()));

        // Tier 2 allows 2x the width, so the same move passes.
        _setTier(vault, 2);
        vm.prank(agent);
        vault.rebalance(_req(1200, 2400, _noSwap()));
        assertEq(vault.tickLower(), 1200);
    }

    function test_HookRevertsDuringCooldown() public {
        _setTier(vault, 1);
        vm.prank(agent);
        vault.rebalance(_req(-300, 900, _noSwap()));
        uint64 readyAt = uint64(block.timestamp) + COOLDOWN1;

        vm.warp(block.timestamp + COOLDOWN1 - 1);
        bytes memory reason = abi.encodeWithSelector(FamiliarLimits.CooldownActive.selector, readyAt);
        vm.expectRevert(_hookRevert(IHooks.beforeRemoveLiquidity.selector, reason));
        vm.prank(agent);
        vault.rebalance(_req(-600, 600, _noSwap()));

        vm.warp(readyAt);
        vm.prank(agent);
        vault.rebalance(_req(-600, 600, _noSwap()));
        assertEq(vault.tickLower(), -600);
    }

    function test_HookRevertsAgentAtTierZero() public {
        assertEq(vault.tier(), 0, "vaults start at tier 0");
        bytes memory reason = abi.encodeWithSelector(FamiliarLimits.SignatureRequired.selector);
        vm.expectRevert(_hookRevert(IHooks.beforeRemoveLiquidity.selector, reason));
        vm.prank(agent);
        vault.rebalance(_req(-590, 610, _noSwap()));
    }

    function test_HookRevertsWidthChange() public {
        _setTier(vault, 3);
        bytes memory reason = abi.encodeWithSelector(FamiliarLimits.WidthChanged.selector, int24(600), int24(1200));
        vm.expectRevert(_hookRevert(IHooks.beforeAddLiquidity.selector, reason));
        vm.prank(agent);
        vault.rebalance(_req(-300, 300, _noSwap()));

        // Widening alone would let the next move's shift grow with the width, so it needs the owner too.
        reason = abi.encodeWithSelector(FamiliarLimits.WidthChanged.selector, int24(2400), int24(1200));
        vm.expectRevert(_hookRevert(IHooks.beforeAddLiquidity.selector, reason));
        vm.prank(agent);
        vault.rebalance(_req(-1200, 1200, _noSwap()));

        vm.prank(owner);
        vault.rebalance(_req(-1200, 1200, _noSwap()));
        assertEq(vault.tickUpper(), 1200);
    }

    /// An honest agent's move names the price it saw; a trade that pushes the price just before it makes it revert.
    function test_PriceWindowStopsSandwich() public {
        _setTier(vault, 1);
        (uint160 seen,,,) = manager.getSlot0(hookedKey.toId());
        FamiliarVault.MoveRequest memory m = _req(0, 1200, _swap(10 ether, false, 0));
        (m.minSqrtPriceX96, m.maxSqrtPriceX96) = (seen - seen / 1000, seen + seen / 1000); // +-0.1%

        _marketSwap(hookedKey, true, 100 ether); // front-run
        (uint160 pushed,,,) = manager.getSlot0(hookedKey.toId());
        vm.expectRevert(
            abi.encodeWithSelector(
                FamiliarVault.PriceOutsideWindow.selector, pushed, m.minSqrtPriceX96, m.maxSqrtPriceX96
            )
        );
        vm.prank(agent);
        vault.rebalance(m);

        _marketSwap(hookedKey, false, 100 ether); // price comes back near where the agent saw it
        (uint160 back,,,) = manager.getSlot0(hookedKey.toId());
        assertTrue(back >= m.minSqrtPriceX96 && back <= m.maxSqrtPriceX96);
        vm.prank(agent);
        vault.rebalance(m);
        assertEq(vault.tickLower(), 0);
    }

    function test_BadRangeRevertsBeforeLimits() public {
        _setTier(vault, 1);
        // Out-of-bounds or unaligned ranges revert as such, never as a limit error with wrapped numbers.
        vm.expectRevert(abi.encodeWithSelector(V4PoolAdapter.InvalidRange.selector, type(int24).min, type(int24).max));
        vault.previewRebalance(_req(type(int24).min, type(int24).max, _noSwap()));
        vm.expectRevert(abi.encodeWithSelector(V4PoolAdapter.InvalidRange.selector, int24(5), int24(1205)));
        vm.prank(agent);
        vault.rebalance(_req(5, 1205, _noSwap()));
    }

    function test_OwnerMovesFreely() public {
        // Tier 0, far shift, narrowing and a large swap: the owner's own move always passes.
        vm.prank(owner);
        vault.rebalance(_req(3000, 3200, _swap(60 ether, false, 0)));
        assertEq(vault.tickLower(), 3000);
    }

    function test_StrangerCannotMove() public {
        vm.expectRevert(FamiliarVault.NotAgent.selector);
        vm.prank(stranger);
        vault.rebalance(_req(0, 1200, _noSwap()));
    }

    function test_SlippageGuard() public {
        _setTier(vault, 1);
        vm.expectRevert();
        vm.prank(agent);
        vault.rebalance(_req(0, 1200, _swap(10 ether, false, 10 ether)));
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
        (bytes memory violation,,) = vault.previewRebalance(_req(1800, 3000, swap));
        // forge-lint: disable-next-line(unsafe-typecast) first four bytes are the error selector.
        assertEq(bytes4(violation), FamiliarLimits.SignatureRequired.selector);

        bytes memory sig = _signMove(vault, _req(1800, 3000, swap), deadline);
        vm.expectEmit(address(vault));
        emit FamiliarVault.Rebalanced(LOWER, UPPER, 1800, 3000, 60 ether, _vaultValue(), FamiliarVault.Mover.Signature);
        vm.prank(agent);
        vault.rebalanceWithSignature(_req(1800, 3000, swap), deadline, sig);

        assertEq(vault.tickLower(), 1800);
        assertEq(vault.nonce(), 1);
    }

    function test_ExpiredSignatureFails() public {
        bytes memory sig = _signMove(vault, _req(1800, 3000, _noSwap()), deadline);
        vm.warp(deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(FamiliarVault.SignatureExpired.selector, deadline));
        vm.prank(agent);
        vault.rebalanceWithSignature(_req(1800, 3000, _noSwap()), deadline, sig);
    }

    function test_SignatureAtDeadlinePasses() public {
        bytes memory sig = _signMove(vault, _req(1800, 3000, _noSwap()), deadline);
        vm.warp(deadline);
        vm.prank(agent);
        vault.rebalanceWithSignature(_req(1800, 3000, _noSwap()), deadline, sig);
        assertEq(vault.tickLower(), 1800);
    }

    function test_SignatureCannotBeReplayed() public {
        bytes memory sig = _signMove(vault, _req(1800, 3000, _noSwap()), deadline);
        vm.startPrank(agent);
        vault.rebalanceWithSignature(_req(1800, 3000, _noSwap()), deadline, sig);
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vault.rebalanceWithSignature(_req(1800, 3000, _noSwap()), deadline, sig);
        vm.stopPrank();
    }

    function test_SignatureFromOtherChainFails() public {
        // Same vault address on both chains: the chain id in the domain keeps one chain's approval off the other.
        vm.chainId(1301);
        bytes32 unichainDomain = vault.domainSeparator();
        bytes memory sig = _signMove(vault, _req(1800, 3000, _noSwap()), deadline);

        vm.chainId(296);
        assertTrue(vault.domainSeparator() != unichainDomain);
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vm.prank(agent);
        vault.rebalanceWithSignature(_req(1800, 3000, _noSwap()), deadline, sig);

        vm.chainId(1301);
        vm.prank(agent);
        vault.rebalanceWithSignature(_req(1800, 3000, _noSwap()), deadline, sig);
    }

    function test_SignatureBindsRangeAndSwap() public {
        bytes memory sig = _signMove(vault, _req(1800, 3000, _swap(10 ether, false, 0)), deadline);
        vm.startPrank(agent);
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vault.rebalanceWithSignature(_req(1800, 3000, _swap(50 ether, false, 0)), deadline, sig);
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vault.rebalanceWithSignature(_req(1810, 3010, _swap(10 ether, false, 0)), deadline, sig);
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vault.rebalanceWithSignature(_req(1800, 3000, _swap(10 ether, false, 0)), deadline + 1, sig);
        vm.stopPrank();
    }

    function test_OnlyOwnerSignatureCounts() public {
        uint256 agentKey = 0xB0B;
        vm.prank(owner);
        vault.setAgent(vm.addr(agentKey));
        bytes memory sig = _sign(agentKey, vault.rebalanceDigest(_req(1800, 3000, _noSwap()), vault.nonce(), deadline));
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vm.prank(vm.addr(agentKey));
        vault.rebalanceWithSignature(_req(1800, 3000, _noSwap()), deadline, sig);
    }

    function test_DigestMatchesEip712() public view {
        PoolAdapter.SwapIntent memory swap = _swap(1 ether, true, 2);
        FamiliarVault.MoveRequest memory m = _req(-1200, 600, swap);
        (m.minSqrtPriceX96, m.maxSqrtPriceX96) = (uint160(3), uint160(4));
        bytes32 typeHash = keccak256(
            "Rebalance(int24 fromLower,int24 fromUpper,int24 tickLower,int24 tickUpper,bool zeroForOne,uint256 amountIn,uint256 minAmountOut,uint160 minSqrtPriceX96,uint160 maxSqrtPriceX96,uint256 nonce,uint256 deadline)"
        );
        // Static fields only, so the struct encoding is these words in order; the vault's range is the "from" range.
        bytes32 structHash = keccak256(
            bytes.concat(
                abi.encode(typeHash, LOWER, UPPER, int24(-1200), int24(600), true),
                abi.encode(uint256(1 ether), uint256(2), uint160(3), uint160(4), uint256(7), deadline)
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
        assertEq(vault.rebalanceDigest(m, 7, deadline), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    /// An approval holds only for the range the owner saw: once the vault has moved, it no longer verifies.
    function test_SignatureBindsStartingRange() public {
        bytes memory sig = _signMove(vault, _req(1800, 3000, _noSwap()), deadline);
        vm.prank(owner);
        vault.rebalance(_req(-300, 900, _noSwap()));
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vm.prank(agent);
        vault.rebalanceWithSignature(_req(1800, 3000, _noSwap()), deadline, sig);
    }

    /// Every move uses a nonce, so even a round trip back to the signed "from" range voids an unused approval.
    function test_AnyMoveEndsPendingApprovals() public {
        FamiliarVault.MoveRequest memory m = _req(1800, 3000, _noSwap());
        bytes memory sig = _signMove(vault, m, deadline);
        uint256 n = vault.nonce();

        _setTier(vault, 1);
        vm.prank(agent);
        vault.rebalance(_req(0, 1200, _noSwap())); // agent, within limits
        vm.prank(owner);
        vault.rebalance(_req(LOWER, UPPER, _noSwap())); // owner, back to the range the approval was signed from
        assertEq(vault.nonce(), n + 2);
        assertEq(vault.rebalanceDigest(m, n, deadline) == vault.rebalanceDigest(m, vault.nonce(), deadline), false);

        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vm.prank(agent);
        vault.rebalanceWithSignature(m, deadline, sig);
    }

    function test_SignatureBindsPriceWindow() public {
        FamiliarVault.MoveRequest memory m = _req(1800, 3000, _noSwap());
        bytes memory sig = _signMove(vault, m, deadline);
        m.minSqrtPriceX96 = 1; // widened by the submitter
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vm.prank(agent);
        vault.rebalanceWithSignature(m, deadline, sig);
    }

    function test_OwnerCancelsPendingSignature() public {
        bytes memory sig = _signMove(vault, _req(1800, 3000, _noSwap()), deadline);
        vm.expectEmit(address(vault));
        emit FamiliarVault.NonceInvalidated(0);
        vm.prank(owner);
        vault.invalidateNonce();
        vm.expectRevert(FamiliarVault.InvalidSignature.selector);
        vm.prank(agent);
        vault.rebalanceWithSignature(_req(1800, 3000, _noSwap()), deadline, sig);

        vm.expectRevert(FamiliarVault.NotOwner.selector);
        vm.prank(agent);
        vault.invalidateNonce();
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
        // The owner keeps a careful preset but sets tier 3 directly, above it.
        vm.prank(owner);
        vault.setTierCeiling(1);
        vm.prank(owner);
        vault.setTier(3);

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

    /// A more careful preset takes effect at once: the tier drops to the new ceiling.
    function test_LowerCeilingLowersTier() public {
        vm.prank(owner);
        vault.setTierCeiling(3);
        vm.startPrank(scorer);
        vault.setTierByScore(1);
        vault.setTierByScore(2);
        vault.setTierByScore(3);
        vm.stopPrank();

        vm.prank(owner);
        vault.setTierCeiling(1); // owner picks Careful
        assertEq(vault.tier(), 1);
        assertEq(vault.tierCeiling(), 1);

        vm.prank(owner);
        vault.setTierCeiling(3); // back to Active: the tier climbs again only by the record
        assertEq(vault.tier(), 1);
    }

    /// Only lowering the ceiling pulls the tier down: raising or re-saving it keeps a tier the owner set above it.
    function test_RaisingCeilingKeepsOwnerTier() public {
        vm.startPrank(owner);
        vault.setTierCeiling(1);
        vault.setTier(3);
        vault.setTierCeiling(2); // raise
        assertEq(vault.tier(), 3);
        vault.setTierCeiling(2); // same value again
        assertEq(vault.tier(), 3);
        vault.setTierCeiling(1); // lower
        assertEq(vault.tier(), 1);
        vm.stopPrank();
    }

    function test_ScorerLowersCeilingOnOwnerRequestOnly() public {
        vm.prank(owner);
        vault.setTier(2);
        vm.startPrank(scorer);
        vault.lowerCeilingForOwner(1); // "be conservative this week"
        assertEq(vault.tierCeiling(), 1);
        assertEq(vault.tier(), 1);
        assertEq(uint8(vault.tierSource()), uint8(FamiliarVault.TierSource.OwnerRequest));
        vm.expectRevert(abi.encodeWithSelector(FamiliarVault.CeilingNotLowered.selector, 2, 1));
        vault.lowerCeilingForOwner(2);
        vm.stopPrank();

        vm.expectRevert(FamiliarVault.NotScorer.selector);
        vm.prank(agent);
        vault.lowerCeilingForOwner(0);
    }

    function test_ScorerRepeatKeepsOwnerSource() public {
        vm.prank(owner);
        vault.setTier(2);
        vm.recordLogs();
        vm.prank(scorer);
        vault.setTierByScore(2);
        assertEq(vm.getRecordedLogs().length, 0, "no TierChanged for the same tier");
        assertEq(uint8(vault.tierSource()), uint8(FamiliarVault.TierSource.Owner));
    }

    function test_ReadyAtNeverAtTierZero() public {
        assertEq(vault.readyAt(), type(uint64).max);
        _setTier(vault, 1);
        assertEq(vault.readyAt(), 0);
        vm.prank(agent);
        vault.rebalance(_req(0, 1200, _noSwap()));
        assertEq(vault.readyAt(), block.timestamp + COOLDOWN1);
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

    /// Without a hook the vault applies the hook's rule itself: the first placement needs the owner.
    function test_FirstPlacementNeedsOwnerWithoutHook() public {
        address alice = makeAddr("alice");
        token1.mint(alice, DEPOSIT);
        vm.startPrank(alice);
        token1.approve(address(factory), DEPOSIT);
        FamiliarVault fresh = factory.createVault(plainKey, LOWER, UPPER, agent, 3, 0, DEPOSIT); // token1 only: idle
        fresh.setTier(3);
        vm.stopPrank();
        assertFalse(fresh.hasRange());

        // Half the vault swapped is within tier 3's 50%, but there is no range yet to judge the move from.
        FamiliarVault.MoveRequest memory m = _req(LOWER, UPPER, _swap(DEPOSIT / 2, false, 0));
        (bytes memory violation,,) = fresh.previewRebalance(m);
        assertEq(violation, abi.encodeWithSelector(FamiliarLimits.UnknownRange.selector));
        vm.expectRevert(violation);
        vm.prank(agent);
        fresh.rebalance(m);

        vm.prank(alice);
        fresh.rebalance(m);
        assertTrue(fresh.hasRange());
        assertGt(fresh.liquidity(), 0);
    }

    function test_VaultRevertsSwapOverTierShare() public {
        PoolAdapter.SwapIntent memory swap = _swap(30 ether, false, 0);
        (bytes memory violation,,) = vault.previewRebalance(_req(0, 1200, swap));
        // forge-lint: disable-next-line(unsafe-typecast) first four bytes are the error selector.
        assertEq(bytes4(violation), FamiliarLimits.TierShareExceeded.selector);
        vm.expectRevert(violation);
        vm.prank(agent);
        vault.rebalance(_req(0, 1200, swap));
    }

    function test_VaultRevertsMoveOverWidthAndCooldown() public {
        vm.expectRevert(abi.encodeWithSelector(FamiliarLimits.MoveWidthExceeded.selector, int24(1800), int24(1200)));
        vm.prank(agent);
        vault.rebalance(_req(1200, 2400, _noSwap()));

        vm.prank(agent);
        vault.rebalance(_req(0, 1200, _noSwap()));
        vm.expectRevert(
            abi.encodeWithSelector(FamiliarLimits.CooldownActive.selector, uint64(block.timestamp) + COOLDOWN1)
        );
        vm.prank(agent);
        vault.rebalance(_req(-600, 600, _noSwap()));
    }

    function test_SignedMovePassesWithoutHook() public {
        uint256 deadline = block.timestamp + 1 hours;
        PoolAdapter.SwapIntent memory swap = _swap(60 ether, false, 0);
        bytes memory sig = _signMove(vault, _req(3000, 4200, swap), deadline);
        vm.prank(agent);
        vault.rebalanceWithSignature(_req(3000, 4200, swap), deadline, sig);
        assertEq(vault.tickLower(), 3000);
    }
}

/// @notice Random deposits, moves and swaps: rounding never makes the vault owe the pool more than it holds, the hook's
/// record follows the vault, and a full withdrawal empties the vault to the owner.
/// @notice The share is exact for small balances too: never understated, and an in-limit swap is not refused.
contract FamiliarVaultValuationTest is FamiliarFixture {
    /// At price 1/4 the vault's 400 token0 are worth exactly 100 token1, so tier 1 allows a swap worth 10.
    /// 43 token0 are worth 10.75 (10.75%): rounding the swap down to 10 would let it through.
    function test_ShareIsNotUnderstated() public {
        FamiliarVault v = _quarterPriceVault(400);
        (,, uint256 value) = v.totalValue();
        assertEq(value, 100);

        _assertShare(v, _swap(43, true, 0), 11, _over(1075));
        _assertShare(v, _swap(40, true, 0), 10, "");
        _assertShare(v, _swap(11, false, 0), 11, _over(1100));
        _assertShare(v, _swap(10, false, 0), 10, "");
    }

    /// 419 token0 are worth 104.75 token1. 41 token0 (9.79%) fit tier 1; rounding the swap up to 11 and the vault down
    /// to 104 would call it 10.58% and refuse it.
    function test_ShareIsNotOverstated() public {
        FamiliarVault v = _quarterPriceVault(419);
        _assertShare(v, _swap(41, true, 0), 11, "");
        _assertShare(v, _swap(42, true, 0), 11, _over(1003)); // 10.02%
        _assertShare(v, _swap(10, false, 0), 10, ""); // 9.55%
        _assertShare(v, _swap(11, false, 0), 11, _over(1051)); // 10.50%
    }

    /// A vault on a hookless pool at price 1/4 that has had a range (so the agent may move) and now holds exactly
    /// `amount0` token0, idle.
    function _quarterPriceVault(uint256 amount0) internal returns (FamiliarVault v) {
        PoolKey memory key = _key(IHooks(address(0)));
        key.fee = 500;
        manager.initialize(key, uint160(PRICE_ONE >> 1)); // sqrt(1/4)

        token0.mint(owner, DEPOSIT + amount0);
        token1.mint(owner, DEPOSIT);
        vm.startPrank(owner);
        token0.approve(address(factory), DEPOSIT);
        token1.approve(address(factory), DEPOSIT);
        v = factory.createVault(key, -14400, -13200, agent, 1, DEPOSIT, DEPOSIT); // spans the price tick -13863
        v.withdraw(10_000);
        token0.approve(address(v), amount0);
        v.deposit(amount0, 0); // one token into a range around the price: stays idle
        v.setTier(1);
        vm.stopPrank();
        assertTrue(v.hasRange());
        assertEq(v.liquidity(), 0);
        assertEq(token0.balanceOf(address(v)), amount0);
        assertEq(token1.balanceOf(address(v)), 0);
    }

    function _over(uint256 shareBps) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(FamiliarLimits.TierShareExceeded.selector, shareBps, 1000);
    }

    function _assertShare(FamiliarVault v, PoolAdapter.SwapIntent memory swap, uint256 swapValue, bytes memory expected)
        internal
        view
    {
        (bytes memory violation, uint256 value,) = v.previewRebalance(_req(-14400, -13200, swap));
        assertEq(value, swapValue);
        assertEq(violation, expected);
    }
}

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
        vault.rebalance(_req(center - halfWidth, center + halfWidth, _swap(amountIn, zeroForOne, 0)));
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
        vault.rebalance(_req(0, 540, _swap(2, false, 0))); // the 2-wei swap lifts the price just off tick 0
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
        (bytes memory violation,,) = vault.previewRebalance(_req(newLower, newUpper, swap));
        assertEq(violation, "");
        vm.prank(agent);
        vault.rebalance(_req(newLower, newUpper, swap));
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
