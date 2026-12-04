// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {ImmutableState} from "@uniswap/v4-periphery/src/base/ImmutableState.sol";

import {FamiliarHook, FAMILIAR_HOOK_FLAGS} from "../src/FamiliarHook.sol";
import {FamiliarVault} from "../src/FamiliarVault.sol";
import {FamiliarVaultFactory} from "../src/FamiliarVaultFactory.sol";
import {V4PoolAdapter} from "../src/adapters/V4PoolAdapter.sol";
import {FamiliarLimits} from "../src/libraries/FamiliarLimits.sol";
import {FamiliarHookData} from "../src/libraries/FamiliarHookData.sol";
import {FamiliarFixture} from "./utils/FamiliarFixture.sol";

/// @notice FamiliarHook on its own: fixed fee, other LPs untouched, and checks against its own records.
contract FamiliarHookTest is FamiliarFixture {
    function test_PermissionsMatchAddress() public view {
        Hooks.Permissions memory p = hook.getHookPermissions();
        assertTrue(p.beforeInitialize && p.beforeAddLiquidity && p.beforeRemoveLiquidity);
        assertFalse(p.beforeSwap || p.afterSwap || p.afterAddLiquidity || p.afterRemoveLiquidity);
        assertFalse(p.beforeSwapReturnDelta || p.afterSwapReturnDelta);
        assertFalse(p.afterAddLiquidityReturnDelta || p.afterRemoveLiquidityReturnDelta);
        assertEq(uint160(address(hook)) & Hooks.ALL_HOOK_MASK, FAMILIAR_HOOK_FLAGS);
        assertEq(hook.FLAGS(), FAMILIAR_HOOK_FLAGS);
    }

    function test_RejectsDynamicFeePool() public {
        PoolKey memory key = _key(IHooks(address(hook)));
        key.fee = LPFeeLibrary.DYNAMIC_FEE_FLAG;
        vm.expectRevert(
            _hookRevert(
                IHooks.beforeInitialize.selector, abi.encodeWithSelector(FamiliarHook.DynamicFeeNotAllowed.selector)
            )
        );
        manager.initialize(key, PRICE_ONE);
    }

    function test_OtherLiquidityProvidersAreNotLimited() public {
        // A plain LP adds and removes on the hook pool without hook data, as the demo's background liquidity does.
        ModifyLiquidityParams memory params =
            ModifyLiquidityParams({tickLower: -60, tickUpper: 60, liquidityDelta: 1 ether, salt: bytes32(uint256(1))});
        lpRouter.modifyLiquidity(hookedKey, params, "");
        params.liquidityDelta = -1 ether;
        lpRouter.modifyLiquidity(hookedKey, params, "");
    }

    function test_OnlyPoolManagerCallsHook() public {
        vm.expectRevert(ImmutableState.NotPoolManager.selector);
        hook.beforeAddLiquidity(stranger, hookedKey, _params(-600, 600), "");
    }

    /// The hook judges a vault's move by its own record of the old range and last move, not by the vault's storage.
    function test_ChecksVaultMoveAgainstOwnRecord() public {
        FamiliarVault vault = _createVault(hookedKey, 2);
        _setTier(vault, 1);
        bytes memory data = _data(FamiliarHookData.Action.Move, false, 0, 200 ether);

        vm.prank(address(manager));
        vm.expectRevert(abi.encodeWithSelector(FamiliarLimits.MoveWidthExceeded.selector, int24(3000), int24(1200)));
        hook.beforeAddLiquidity(address(vault), hookedKey, _params(2400, 3600), data);

        // A share the vault reports over the limit is rejected too.
        data = _data(FamiliarHookData.Action.Move, false, 21 ether, 200 ether);
        vm.prank(address(manager));
        vm.expectRevert(abi.encodeWithSelector(FamiliarLimits.TierShareExceeded.selector, 1050, 1000));
        hook.beforeAddLiquidity(address(vault), hookedKey, _params(0, 1200), data);
    }

    function test_ApprovedMovesPassAndUpdateRecord() public {
        FamiliarVault vault = _createVault(hookedKey, 2);
        bytes memory data = _data(FamiliarHookData.Action.Move, true, 500 ether, 1 ether);
        vm.prank(address(manager));
        hook.beforeAddLiquidity(address(vault), hookedKey, _params(6000, 6600), data);
        (int24 lower, int24 upper, uint64 lastMoveAt,) = hook.records(address(vault));
        assertEq(lower, 6000);
        assertEq(upper, 6600);
        assertEq(lastMoveAt, block.timestamp);
    }

    function test_VaultsMustSendMoveData() public {
        FamiliarVault vault = _createVault(hookedKey, 2);
        vm.startPrank(address(manager));
        vm.expectRevert();
        hook.beforeAddLiquidity(address(vault), hookedKey, _params(-600, 600), "");
        vm.expectRevert();
        hook.beforeRemoveLiquidity(address(vault), hookedKey, _params(-600, 600), "");
        vm.stopPrank();
    }

    function test_UnknownRangeIsRejected() public {
        // A vault that never added liquidity has no record: an agent move from it cannot be judged, so it fails.
        vm.prank(owner);
        FamiliarVault vault = factory.createVault(hookedKey, LOWER, UPPER, agent, 2, 0, 0);
        _setTier(vault, 3);
        vm.prank(address(manager));
        vm.expectRevert(FamiliarLimits.UnknownRange.selector);
        hook.beforeAddLiquidity(
            address(vault), hookedKey, _params(-600, 600), _data(FamiliarHookData.Action.Move, false, 0, 1)
        );
    }

    function _params(int24 lower, int24 upper) internal pure returns (ModifyLiquidityParams memory) {
        return ModifyLiquidityParams({tickLower: lower, tickUpper: upper, liquidityDelta: 1, salt: 0});
    }

    function _data(FamiliarHookData.Action action, bool approved, uint256 swapValue, uint256 vaultValue)
        internal
        pure
        returns (bytes memory)
    {
        return FamiliarHookData.encode(
            FamiliarHookData.Data({action: action, approved: approved, swapValue: swapValue, vaultValue: vaultValue})
        );
    }
}

/// @notice Factory: anyone creates a vault for themselves; the hook limits exactly the factory's vaults.
contract FamiliarVaultFactoryTest is FamiliarFixture {
    function test_CreateVaultForCaller() public {
        vm.recordLogs();
        vm.prank(stranger);
        FamiliarVault vault = factory.createVault(hookedKey, LOWER, UPPER, agent, 1, 0, 0);
        assertEq(vault.owner(), stranger);
        assertEq(vault.agent(), agent);
        assertEq(vault.scorer(), scorer);
        assertEq(vault.factory(), address(factory));
        assertEq(vault.tier(), 0);
        assertEq(vault.tierCeiling(), 1);
        assertTrue(factory.isVault(address(vault)));
        assertFalse(factory.isVault(stranger));
        address[] memory list = factory.vaultsOf(stranger);
        assertEq(list.length, 1);
        assertEq(list[0], address(vault));
        uint32[3] memory c = vault.cooldowns();
        assertEq(c[0], COOLDOWN1);
        assertEq(c[1], COOLDOWN2);
        assertEq(c[2], COOLDOWN3);
        PoolKey memory key = vault.poolKey();
        assertEq(address(key.hooks), address(hook));
    }

    function test_CreateVaultWithDepositFundsPosition() public {
        FamiliarVault vault = _createVault(hookedKey, 2);
        assertGt(vault.liquidity(), 0);
        (uint256 amount0, uint256 amount1, uint256 value) = vault.totalValue();
        assertApproxEqAbs(amount0, DEPOSIT, 2);
        assertApproxEqAbs(amount1, DEPOSIT, 2);
        assertApproxEqAbs(value, 2 * DEPOSIT, 4);
        (int24 lower, int24 upper,, bool hasRange) = hook.records(address(vault));
        assertTrue(hasRange);
        assertEq(lower, LOWER);
        assertEq(upper, UPPER);
    }

    function test_CreationDepositIsLogged() public {
        token0.mint(owner, DEPOSIT);
        token1.mint(owner, DEPOSIT);
        vm.startPrank(owner);
        token0.approve(address(factory), DEPOSIT);
        token1.approve(address(factory), DEPOSIT);
        address expected = vm.computeCreateAddress(address(factory), vm.getNonce(address(factory)));
        vm.expectEmit(expected);
        emit FamiliarVault.Deposited(DEPOSIT, DEPOSIT);
        FamiliarVault vault = factory.createVault(hookedKey, LOWER, UPPER, agent, 2, DEPOSIT, DEPOSIT);
        vm.stopPrank();
        assertEq(address(vault), expected);
    }

    /// One token only: nothing fits a range around the price, so it waits idle until the owner places it with a swap.
    function test_SingleTokenDepositIsPlacedByOwnerMove() public {
        token1.mint(owner, DEPOSIT);
        vm.startPrank(owner);
        token1.approve(address(factory), DEPOSIT);
        FamiliarVault vault = factory.createVault(hookedKey, LOWER, UPPER, agent, 3, 0, DEPOSIT);
        vm.stopPrank();
        assertEq(vault.liquidity(), 0);
        assertEq(token1.balanceOf(address(vault)), DEPOSIT);
        (,,, bool hasRange) = hook.records(address(vault));
        assertFalse(hasRange);
        assertFalse(vault.hasRange());

        // The agent cannot make the first placement alone: the hook has no range to judge it against.
        _setTier(vault, 3);
        vm.expectRevert(
            _hookRevert(
                IHooks.beforeAddLiquidity.selector, abi.encodeWithSelector(FamiliarLimits.UnknownRange.selector)
            )
        );
        vm.prank(agent);
        vault.rebalance(_req(LOWER, UPPER, _swap(DEPOSIT / 2, false, 0)));

        vm.prank(owner);
        vault.rebalance(_req(LOWER, UPPER, _swap(DEPOSIT / 2, false, 0)));
        assertGt(vault.liquidity(), 0);
        (,,, hasRange) = hook.records(address(vault));
        assertTrue(hasRange);
        assertTrue(vault.hasRange());
    }

    function test_OwnerDepositsMore() public {
        FamiliarVault vault = _createVault(hookedKey, 2);
        uint128 before = vault.liquidity();
        token0.mint(owner, DEPOSIT);
        token1.mint(owner, DEPOSIT);
        vm.startPrank(owner);
        token0.approve(address(vault), DEPOSIT);
        token1.approve(address(vault), DEPOSIT);
        vault.deposit(DEPOSIT, DEPOSIT);
        vm.stopPrank();
        assertApproxEqRel(vault.liquidity(), 2 * uint256(before), 1e12);
    }

    function test_RejectsBadVaults() public {
        vm.expectRevert(abi.encodeWithSelector(V4PoolAdapter.InvalidRange.selector, int24(-605), int24(600)));
        factory.createVault(hookedKey, -605, 600, agent, 1, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(V4PoolAdapter.InvalidRange.selector, int24(600), int24(600)));
        factory.createVault(hookedKey, 600, 600, agent, 1, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(FamiliarLimits.InvalidTier.selector, 4));
        factory.createVault(hookedKey, LOWER, UPPER, agent, 4, 0, 0);

        PoolKey memory native = hookedKey;
        native.currency0 = Currency.wrap(address(0));
        vm.expectRevert(V4PoolAdapter.NativeCurrencyNotSupported.selector);
        factory.createVault(native, LOWER, UPPER, agent, 1, 0, 0);
    }

    /// Vaults go only on pools with no hook or with a FamiliarHook bound to this factory: no other hook (for example
    /// one with return-delta permissions) can touch a vault's funds.
    function test_RejectsForeignHooks() public {
        PoolKey memory key =
            _key(IHooks(address(uint160(0x5555) << 144 | Hooks.AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA_FLAG)));
        vm.expectRevert(abi.encodeWithSelector(FamiliarVaultFactory.UnsupportedHook.selector, address(key.hooks)));
        factory.createVault(key, LOWER, UPPER, agent, 1, 0, 0);

        // Neither is a hook with the right bits that claims this factory: only the one the factory deployed counts
        // (a look-alike could, for example, make its pool's fee dynamic and raise it).
        address lookAlike = address(FAMILIAR_HOOK_FLAGS | (uint160(0x6666) << 144));
        deployCodeTo("FamiliarHook.sol:FamiliarHook", abi.encode(manager, factory), lookAlike);
        assertEq(address(FamiliarHook(lookAlike).factory()), address(factory));
        key = _key(IHooks(lookAlike));
        vm.expectRevert(abi.encodeWithSelector(FamiliarVaultFactory.UnsupportedHook.selector, lookAlike));
        factory.createVault(key, LOWER, UPPER, agent, 1, 0, 0);

        // Our hook and no hook are accepted.
        factory.createVault(hookedKey, LOWER, UPPER, agent, 1, 0, 0);
        factory.createVault(plainKey, LOWER, UPPER, agent, 1, 0, 0);
    }

    /// A dynamic-fee key, with our hook or none, names a pool v4 can never initialize; the factory refuses it instead
    /// of registering an empty vault.
    function test_RejectsDynamicFeeKeys() public {
        PoolKey[2] memory keys = [hookedKey, plainKey];
        for (uint256 i; i < keys.length; ++i) {
            PoolKey memory key = keys[i];
            key.fee = LPFeeLibrary.DYNAMIC_FEE_FLAG;
            vm.expectRevert(); // Hooks.HookAddressNotValid or the hook's DynamicFeeNotAllowed, wrapped
            manager.initialize(key, PRICE_ONE);
            vm.expectRevert(FamiliarVaultFactory.DynamicFeeNotAllowed.selector);
            factory.createVault(key, LOWER, UPPER, agent, 1, 0, 0);
            assertEq(factory.vaultOf(address(this), key.toId()), address(0));
        }
    }

    /// The factory deploys its hook once; a salt without the right address bits fails in the hook's constructor.
    function test_HookIsDeployedOnceByFactory() public {
        assertEq(factory.hook(), address(hook));
        assertEq(address(hook.factory()), address(factory));
        vm.expectRevert(abi.encodeWithSelector(FamiliarVaultFactory.HookAlreadyDeployed.selector, address(hook)));
        factory.deployHook(bytes32(uint256(1)));

        FamiliarVaultFactory fresh = new FamiliarVaultFactory(manager, scorer, [COOLDOWN1, COOLDOWN2, COOLDOWN3]);
        bytes32 good = _mineHookSalt(fresh);
        vm.expectRevert(); // Hooks.HookAddressNotValid from BaseHook, wrapped by CREATE2
        fresh.deployHook(bytes32(uint256(good) + 1));
        assertEq(fresh.hook(), address(0));
        // Until it has a hook, the factory takes hookless pools only.
        vm.expectRevert(abi.encodeWithSelector(FamiliarVaultFactory.UnsupportedHook.selector, address(hook)));
        fresh.createVault(hookedKey, LOWER, UPPER, agent, 1, 0, 0);
        fresh.createVault(plainKey, LOWER, UPPER, agent, 1, 0, 0);

        address deployed = fresh.deployHook(good);
        assertEq(fresh.hook(), deployed);
        assertEq(uint160(deployed) & Hooks.ALL_HOOK_MASK, FAMILIAR_HOOK_FLAGS);
    }

    function test_OneVaultPerOwnerAndPool() public {
        FamiliarVault first = factory.createVault(hookedKey, LOWER, UPPER, agent, 1, 0, 0);
        assertEq(factory.vaultOf(address(this), hookedKey.toId()), address(first));
        vm.expectRevert(abi.encodeWithSelector(FamiliarVaultFactory.VaultExists.selector, address(first)));
        factory.createVault(hookedKey, -1200, 1200, agent, 2, 0, 0);

        // Another pool, or another owner on the same pool, is fine.
        factory.createVault(plainKey, LOWER, UPPER, agent, 1, 0, 0);
        vm.prank(stranger);
        FamiliarVault theirs = factory.createVault(hookedKey, LOWER, UPPER, agent, 1, 0, 0);
        assertEq(factory.vaultOf(stranger, hookedKey.toId()), address(theirs));
    }

    function test_VaultRejectsForeignUnlockCallback() public {
        FamiliarVault vault = _createVault(hookedKey, 2);
        vm.expectRevert(V4PoolAdapter.NotPoolManager.selector);
        vm.prank(stranger);
        vault.unlockCallback("");
    }

    function test_PoolManagerIsShared() public view {
        assertEq(address(factory.poolManager()), address(manager));
        assertEq(address(hook.factory()), address(factory));
        assertEq(address(hook.poolManager()), address(manager));
        IPoolManager m = factory.poolManager();
        assertEq(address(m), address(manager));
    }
}
