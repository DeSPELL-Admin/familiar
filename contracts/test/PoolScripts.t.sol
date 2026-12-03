// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {PoolSteps} from "../script/base/PoolSteps.sol";
import {CountingHook} from "./mocks/CountingHook.sol";
import {HookFactoryMock} from "./mocks/HookFactoryMock.sol";
import {FamiliarHook, FAMILIAR_HOOK_FLAGS} from "../src/FamiliarHook.sol";
import {FamiliarVault} from "../src/FamiliarVault.sol";
import {FamiliarVaultFactory} from "../src/FamiliarVaultFactory.sol";

/// @dev Exposes the script steps so the tests run exactly the path the scripts broadcast.
contract StepsHarness is PoolSteps {
    function deployV4(Record memory r) external returns (Record memory) {
        _deployV4(r, address(this));
        return r;
    }

    function deployTokens(Record memory r) external returns (Record memory) {
        _deployTestTokens(r, TokenSpec("Familiar Test HBAR", "tHBAR"), TokenSpec("Familiar Test USD", "tUSD"));
        return r;
    }

    function deployHook(Record memory r) external returns (Record memory) {
        _deployHook(r, type(CountingHook).creationCode, uint160(Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG));
        return r;
    }

    function deployFactory(Record memory r) external returns (Record memory) {
        _deployFactory(r, type(HookFactoryMock).creationCode, [uint32(1800), 900, 300]);
        return r;
    }

    /// @dev DeployFamiliar's steps with the real DES-816 contracts.
    function deployFamiliar(Record memory r) external returns (Record memory) {
        _deployFactory(r, type(FamiliarVaultFactory).creationCode, [uint32(1800), 900, 300]);
        _deployHook(r, type(FamiliarHook).creationCode, FAMILIAR_HOOK_FLAGS);
        return r;
    }

    function createDemoVault(Record memory r, address agent, uint8 tierCeiling, uint256 baseAmount)
        external
        returns (Record memory)
    {
        _createDemoVault(r, address(this), agent, tierCeiling, baseAmount);
        return r;
    }

    function createPool(Record memory r, int24 initTick) external returns (Record memory) {
        _createPool(r, address(this), initTick);
        return r;
    }

    function smokeSwap(Record memory r) external {
        _smokeSwap(r);
    }

    function sellBase(Record memory r, int256 amountIn) external {
        _sellBase(r, amountIn);
    }

    function save(Record memory r) external {
        _save(r);
    }

    function load() external view returns (Record memory) {
        return _load();
    }

    function path() external view returns (string memory) {
        return _deploymentsPath();
    }
}

interface IOwned {
    function owner() external view returns (address);
}

contract PoolScriptsTest is Test {
    using StateLibrary for IPoolManager;

    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    /// @dev Runtime code of the CREATE2 deployer proxy, identical on Hedera testnet and Unichain Sepolia.
    bytes internal constant CREATE2_DEPLOYER_CODE =
        hex"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";
    int24 internal constant INIT_TICK = -29529;

    StepsHarness internal steps;

    function setUp() public {
        if (CREATE2_DEPLOYER.code.length == 0) vm.etch(CREATE2_DEPLOYER, CREATE2_DEPLOYER_CODE);
        steps = new StepsHarness();
    }

    function _fullPool() internal returns (PoolSteps.Record memory r) {
        r = steps.deployV4(r);
        r = steps.deployTokens(r);
        r.scorer = makeAddr("scorer");
        r = steps.deployFactory(r);
        r = steps.deployHook(r);
        r = steps.createPool(r, INIT_TICK);
    }

    function test_deployV4UsesOfficialPoolManager() public {
        PoolSteps.Record memory r;
        r = steps.deployV4(r);
        assertEq(r.poolManager.code.length, 24_009, "official PoolManager runtime size");
        assertEq(IOwned(r.poolManager).owner(), address(steps), "owner is the deployer, not the CREATE2 proxy");
        assertGt(r.modifyLiquidityRouter.code.length, 0);
        assertGt(r.swapRouter.code.length, 0);
    }

    function test_deployV4KeepsRecordedPoolManager() public {
        PoolSteps.Record memory first;
        first = steps.deployV4(first);
        // A recorded PoolManager (Uniswap's own on Unichain) is used as is; only missing routers get deployed.
        PoolSteps.Record memory r;
        r.poolManager = first.poolManager;
        r = steps.deployV4(r);
        assertEq(r.poolManager, first.poolManager);
        assertEq(r.swapRouter, first.swapRouter, "same CREATE2 address, reused");
    }

    function test_createPoolAddsBackgroundLiquidityAndSwapRunsHook() public {
        PoolSteps.Record memory r = _fullPool();
        IPoolManager manager = IPoolManager(r.poolManager);
        PoolId id = PoolId.wrap(r.poolId);

        assertGt(manager.getLiquidity(id), 0, "background liquidity");
        (, int24 tick,,) = manager.getSlot0(id);
        assertLt(r.backgroundTickLower, tick, "price inside background range");
        assertGt(r.backgroundTickUpper, tick, "price inside background range");
        assertGe(r.backgroundTickUpper - r.backgroundTickLower, 6930 + 4050 - 10, "range spans about -50%..+50%");
        assertEq(r.backgroundTickLower % 10, 0, "aligned to tick spacing");

        steps.smokeSwap(r);
        assertEq(CountingHook(r.hook).swapCount(id), 1, "hook saw the swap");
        assertEq(CountingHook(r.hook).transientMatches(id), 1, "transient value survived beforeSwap -> afterSwap");
    }

    function test_startPriceFollowsInitTickInEitherTokenOrder() public {
        PoolSteps.Record memory r = _fullPool();
        (, int24 tick,,) = IPoolManager(r.poolManager).getSlot0(PoolId.wrap(r.poolId));
        // INIT_TICK prices the base token (tHBAR) in the quote token; the pool tick flips sign if tUSD sorts first.
        int24 expected = r.baseToken < r.quoteToken ? INIT_TICK : -INIT_TICK;
        assertEq(tick, expected);
    }

    function test_createPoolIsRerunnable() public {
        PoolSteps.Record memory r = _fullPool();
        uint128 liquidity = IPoolManager(r.poolManager).getLiquidity(PoolId.wrap(r.poolId));
        PoolSteps.Record memory again = steps.createPool(r, INIT_TICK);
        assertEq(again.poolId, r.poolId);
        assertEq(IPoolManager(r.poolManager).getLiquidity(PoolId.wrap(r.poolId)), liquidity, "no second deposit");

        // No recorded range (e.g. the record was lost): the position around the unchanged price is found.
        (int24 lower, int24 upper) = (r.backgroundTickLower, r.backgroundTickUpper);
        r.backgroundTickLower = 0;
        r.backgroundTickUpper = 0;
        r = steps.createPool(r, INIT_TICK);
        assertEq(r.backgroundTickLower, lower);
        assertEq(r.backgroundTickUpper, upper);
        assertEq(IPoolManager(r.poolManager).getLiquidity(PoolId.wrap(r.poolId)), liquidity, "no second deposit");
    }

    function test_createPoolRerunAfterPriceLeftRange() public {
        PoolSteps.Record memory r = _fullPool();
        IPoolManager manager = IPoolManager(r.poolManager);
        PoolId id = PoolId.wrap(r.poolId);
        // Sell more base than the whole background range holds: the price leaves it and no liquidity is active.
        steps.sellBase(r, 1e24);
        (, int24 tick,,) = manager.getSlot0(id);
        assertTrue(tick < r.backgroundTickLower || tick >= r.backgroundTickUpper, "price left the range");
        assertEq(manager.getLiquidity(id), 0);

        PoolSteps.Record memory again = steps.createPool(r, INIT_TICK);
        assertEq(again.backgroundTickLower, r.backgroundTickLower, "recorded range kept");
        assertEq(again.backgroundTickUpper, r.backgroundTickUpper, "recorded range kept");
        assertEq(manager.getLiquidity(id), 0, "no second deposit");
    }

    function test_factoryAndHookFollowDes816Order() public {
        PoolSteps.Record memory r;
        r = steps.deployV4(r);
        r.scorer = makeAddr("scorer");
        r = steps.deployFactory(r);
        assertEq(HookFactoryMock(r.factory).poolManager(), r.poolManager);
        assertEq(HookFactoryMock(r.factory).scorer(), r.scorer);
        assertEq(HookFactoryMock(r.factory).cooldowns(2), 300);
        assertEq(steps.deployFactory(r).factory, r.factory, "same code and args: the deployed factory");

        // The factory deploys its own hook, bound to itself, at an address carrying the permission bits.
        r = steps.deployHook(r);
        assertEq(r.hook, HookFactoryMock(r.factory).hook());
        assertEq(CountingHook(r.hook).factory(), r.factory);
        assertEq(uint160(r.hook) & Hooks.ALL_HOOK_MASK, uint160(Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG));
        // deployHook runs once; a re-run reads factory.hook() instead of calling it again.
        assertEq(steps.deployHook(r).hook, r.hook);

        // A recorded factory from other code or args is not reused: the address follows what is deployed now.
        PoolSteps.Record memory stale = r;
        stale.factory = address(0xdead);
        stale.scorer = makeAddr("new scorer");
        stale = steps.deployFactory(stale);
        assertTrue(stale.factory != r.factory && stale.factory != address(0xdead));
        assertEq(HookFactoryMock(stale.factory).scorer(), stale.scorer);
        // Its hook is a new one, so the pool recorded with the old hook is dropped.
        stale = steps.deployHook(stale);
        assertTrue(stale.hook != r.hook);
        assertEq(CountingHook(stale.hook).factory(), stale.factory);
    }

    function test_deployHookNeedsFactory() public {
        PoolSteps.Record memory r;
        r = steps.deployV4(r);
        vm.expectRevert(bytes("PoolSteps: deploy the factory first"));
        steps.deployHook(r);
    }

    function test_newHookDropsRecordedPool() public {
        PoolSteps.Record memory r = _fullPool();
        PoolSteps.Record memory same = steps.deployHook(r);
        assertEq(same.poolId, r.poolId, "same hook keeps the pool");

        // The record names some other hook: the factory's hook replaces it and the recorded pool goes.
        r.hook = address(0xbeef);
        r = steps.deployHook(r);
        assertEq(r.hook, HookFactoryMock(r.factory).hook());
        assertEq(r.poolId, bytes32(0), "a different hook means a different pool");
        assertEq(r.backgroundTickLower, 0);
    }

    /// @dev DeployV4 -> DeployFamiliar -> CreatePool with the real contracts.
    function _familiarPool(int24 initTick) internal returns (PoolSteps.Record memory r) {
        r = steps.deployV4(r);
        r = steps.deployTokens(r);
        r.scorer = makeAddr("scorer");
        r = steps.deployFamiliar(r);
        r = steps.createPool(r, initTick);
    }

    /// @dev The whole order with the real contracts: DeployV4 -> DeployFamiliar -> CreatePool -> CreateVault.
    function test_familiarFlowOpensDemoVault() public {
        vm.chainId(424_243);
        PoolSteps.Record memory r = _familiarPool(INIT_TICK);
        FamiliarVaultFactory factory = FamiliarVaultFactory(r.factory);
        assertEq(factory.scorer(), r.scorer);
        assertEq(factory.hook(), r.hook, "the factory deployed the pool's hook");
        assertEq(address(FamiliarHook(r.hook).factory()), r.factory);
        assertEq(uint160(r.hook) & Hooks.ALL_HOOK_MASK, FAMILIAR_HOOK_FLAGS);

        PoolId id = PoolId.wrap(r.poolId);
        (, int24 tick,,) = IPoolManager(r.poolManager).getSlot0(id);
        assertGt(IPoolManager(r.poolManager).getLiquidity(id), 0, "router background liquidity passes the hook");

        address agent = makeAddr("agent");
        r = steps.createDemoVault(r, agent, 3, 10_000e18);
        FamiliarVault vault = FamiliarVault(r.demoVault);
        assertTrue(factory.isVault(address(vault)));
        assertEq(factory.vaultOf(address(steps), id), address(vault));
        assertEq(vault.owner(), address(steps));
        assertEq(vault.agent(), agent);
        assertEq(vault.tierCeiling(), 3);
        // About +-1%: 100 ticks each side, rounded outwards to the tick spacing.
        assertLe(vault.tickLower(), tick - 100);
        assertGt(vault.tickLower(), tick - 110);
        assertGe(vault.tickUpper(), tick + 100);
        assertLt(vault.tickUpper(), tick + 110);
        assertGt(vault.liquidity(), 0, "deposit went into the range");
        (uint256 amount0, uint256 amount1,) = vault.totalValue();
        assertGt(amount0, 0);
        assertGt(amount1, 0);

        // A re-run finds the vault instead of reverting with VaultExists.
        assertEq(steps.createDemoVault(r, agent, 3, 10_000e18).demoVault, address(vault));

        steps.save(r);
        PoolSteps.Record memory loaded = steps.load();
        vm.removeFile(steps.path());
        assertEq(loaded.factory, r.factory);
        assertEq(loaded.hook, r.hook);
        assertEq(loaded.poolId, r.poolId);
        assertEq(loaded.demoVault, address(vault));
    }

    /// @dev A price tick on the spacing gives exactly +-100 ticks; rounding outwards only widens the others.
    function test_demoVaultRangeOnSpacedTick() public {
        PoolSteps.Record memory r = _familiarPool(-29_530);
        (, int24 tick,,) = IPoolManager(r.poolManager).getSlot0(PoolId.wrap(r.poolId));
        assertEq(tick % 10, 0);
        r = steps.createDemoVault(r, makeAddr("agent"), 3, 1e18);
        assertEq(FamiliarVault(r.demoVault).tickLower(), tick - 100);
        assertEq(FamiliarVault(r.demoVault).tickUpper(), tick + 100);
    }

    function test_createDemoVaultNeedsPool() public {
        PoolSteps.Record memory r;
        r = steps.deployV4(r);
        r = steps.deployTokens(r);
        r.scorer = makeAddr("scorer");
        r = steps.deployFamiliar(r);
        vm.expectRevert(bytes("PoolSteps: create the pool first"));
        steps.createDemoVault(r, makeAddr("agent"), 3, 1e18);
    }

    function test_createPoolNeedsHook() public {
        PoolSteps.Record memory r;
        r = steps.deployV4(r);
        r = steps.deployTokens(r);
        vm.expectRevert(bytes("PoolSteps: deploy and record the hook first"));
        steps.createPool(r, INIT_TICK);
    }

    function test_saveLoadRoundTrip() public {
        vm.chainId(424_242);
        PoolSteps.Record memory r;
        r = steps.deployV4(r);
        r.scorer = makeAddr("scorer");
        r = steps.deployFactory(r);
        r = steps.deployTokens(r);
        r = steps.deployHook(r);
        r = steps.createPool(r, INIT_TICK);
        steps.save(r);
        PoolSteps.Record memory loaded = steps.load();
        vm.removeFile(steps.path());

        assertEq(loaded.owner, address(steps));
        assertEq(loaded.poolManager, r.poolManager);
        assertEq(loaded.modifyLiquidityRouter, r.modifyLiquidityRouter);
        assertEq(loaded.swapRouter, r.swapRouter);
        assertEq(loaded.baseToken, r.baseToken);
        assertEq(loaded.quoteToken, r.quoteToken);
        assertEq(loaded.scorer, r.scorer);
        assertEq(loaded.factory, r.factory);
        assertEq(loaded.hook, r.hook);
        assertEq(loaded.poolId, r.poolId);
        assertEq(loaded.backgroundTickLower, r.backgroundTickLower);
        assertEq(loaded.backgroundTickUpper, r.backgroundTickUpper);
    }
}
