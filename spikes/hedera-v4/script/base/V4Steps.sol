// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {VmSafe} from "forge-std/Vm.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {SpikeBase} from "./SpikeBase.sol";
import {SpikeHook} from "../../src/SpikeHook.sol";
import {TransientProbe} from "../../src/TransientProbe.sol";

/// @notice The spike's deploy steps. Scripts call them inside a broadcast; the local test calls them directly.
/// Every step is safe to re-run: deployed contracts are reused and an initialized pool is not initialized again.
abstract contract V4Steps is SpikeBase {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    // --- step 0: probe -------------------------------------------------------------------------------------------
    uint160 internal constant PROBE_FLAGS = uint160(Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG);
    uint256 internal constant PROBE_VALUE = 818;

    // --- step 1: v4-core ----------------------------------------------------------------------------------------
    bytes32 internal constant POOL_MANAGER_SALT = keccak256("familiar.v4.PoolManager");
    bytes32 internal constant MODIFY_LIQUIDITY_ROUTER_SALT = keccak256("familiar.v4.PoolModifyLiquidityTest");
    bytes32 internal constant SWAP_ROUTER_SALT = keccak256("familiar.v4.PoolSwapTest");

    // --- step 2: pool -------------------------------------------------------------------------------------------
    /// Pool: tHBAR/tUSD (both 18 decimals), fee 0.30%, tick spacing 10 (fine enough for a +-1% demo vault range).
    uint24 internal constant FEE = 3000;
    int24 internal constant TICK_SPACING = 10;
    /// @dev Tick of the tHBAR price in tUSD: -29529 ~= 0.0522 USD, the 2026-12-04 HBAR rate.
    int24 internal constant DEFAULT_INIT_TICK = -29529;
    /// @dev ln(0.5) / ln(1.0001) and ln(1.5) / ln(1.0001), rounded to the tick spacing: background range -50%..+50%.
    int24 internal constant WIDE_BELOW = 6930;
    int24 internal constant WIDE_ABOVE = 4050;
    int256 internal constant BACKGROUND_LIQUIDITY = 1e23;
    uint256 internal constant MINT_AMOUNT = 1e27;
    int256 internal constant SMOKE_SWAP_IN = 1e18;
    uint160 internal constant HOOK_FLAGS = uint160(Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG);
    bytes32 internal constant TOKEN_HBAR_SALT = keccak256("familiar.spike.tHBAR");
    bytes32 internal constant TOKEN_USD_SALT = keccak256("familiar.spike.tUSD");

    struct Core {
        IPoolManager manager;
        PoolModifyLiquidityTest liquidityRouter;
        PoolSwapTest swapRouter;
    }

    struct Pool {
        address tHBAR;
        address tUSD;
        address hook;
        PoolKey key;
        PoolId id;
        int24 tickLower;
        int24 tickUpper;
        uint160 sqrtPriceAfterSwap;
    }

    /// @dev Step 0. CREATE2 at an address mined for hook flag bits, then TSTORE/TLOAD in one transaction.
    function _probe() internal returns (address probe, uint256 readBack) {
        bytes memory initCode = type(TransientProbe).creationCode;
        (bytes32 salt, address predicted) = _mineHookSalt(PROBE_FLAGS, initCode);
        probe = _create2(salt, initCode);
        readBack = TransientProbe(probe).probe(PROBE_VALUE);
        require(probe == predicted, "V4Steps: probe address differs from prediction");
        require(uint160(probe) & Hooks.ALL_HOOK_MASK == PROBE_FLAGS, "V4Steps: probe flag bits differ");
        require(readBack == PROBE_VALUE, "V4Steps: TLOAD did not return the TSTORE value");
    }

    /// @dev Step 1. Official PoolManager artifact (unmodified) + the v4-core test routers.
    function _deployV4(address owner) internal returns (Core memory core) {
        bytes memory managerInit = abi.encodePacked(vm.getCode(POOL_MANAGER_ARTIFACT), abi.encode(owner));
        core.manager = IPoolManager(_create2(POOL_MANAGER_SALT, managerInit));
        core.liquidityRouter = PoolModifyLiquidityTest(
            payable(_create2(
                    MODIFY_LIQUIDITY_ROUTER_SALT,
                    abi.encodePacked(type(PoolModifyLiquidityTest).creationCode, abi.encode(core.manager))
                ))
        );
        core.swapRouter = PoolSwapTest(
            payable(_create2(
                    SWAP_ROUTER_SALT, abi.encodePacked(type(PoolSwapTest).creationCode, abi.encode(core.manager))
                ))
        );
    }

    /// @dev Step 2. Test tokens, CREATE2-mined hook, pool, wide background liquidity, one smoke swap.
    /// `holder` is the account that pays: the broadcasting deployer in scripts, the calling contract in tests.
    function _createPool(Core memory core, address holder, int24 initTick) internal returns (Pool memory p) {
        p.tHBAR = _create2(
            TOKEN_HBAR_SALT,
            abi.encodePacked(type(MockERC20).creationCode, abi.encode("Familiar Test HBAR", "tHBAR", 18))
        );
        p.tUSD = _create2(
            TOKEN_USD_SALT, abi.encodePacked(type(MockERC20).creationCode, abi.encode("Familiar Test USD", "tUSD", 18))
        );

        bytes memory hookInit = abi.encodePacked(type(SpikeHook).creationCode, abi.encode(core.manager));
        (bytes32 hookSalt,) = _mineHookSalt(HOOK_FLAGS, hookInit);
        p.hook = _create2(hookSalt, hookInit);

        bool hbarIsToken0 = p.tHBAR < p.tUSD;
        // initTick prices tHBAR in tUSD. If tUSD sorts first the pool price is the inverse, so the tick flips sign.
        p.key = PoolKey({
            currency0: Currency.wrap(hbarIsToken0 ? p.tHBAR : p.tUSD),
            currency1: Currency.wrap(hbarIsToken0 ? p.tUSD : p.tHBAR),
            fee: FEE,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(p.hook)
        });
        p.id = p.key.toId();

        (uint160 sqrtPriceNow,,,) = core.manager.getSlot0(p.id);
        if (sqrtPriceNow == 0) {
            core.manager.initialize(p.key, TickMath.getSqrtPriceAtTick(hbarIsToken0 ? initTick : -initTick));
        }
        bool hasLiquidity = core.manager.getLiquidity(p.id) != 0;
        string memory recorded = _recordedJson();
        if (hasLiquidity && _recordedPoolIs(recorded, p.id)) {
            // A re-run keeps the range the background liquidity was actually added over.
            p.tickLower = int24(vm.parseJsonInt(recorded, ".backgroundTickLower"));
            p.tickUpper = int24(vm.parseJsonInt(recorded, ".backgroundTickUpper"));
        } else {
            (, int24 currentTick,,) = core.manager.getSlot0(p.id);
            p.tickLower = _floorToSpacing(currentTick - (hbarIsToken0 ? WIDE_BELOW : WIDE_ABOVE));
            p.tickUpper = _floorToSpacing(currentTick + (hbarIsToken0 ? WIDE_ABOVE : WIDE_BELOW));
        }

        _fund(MockERC20(p.tHBAR), holder, core);
        _fund(MockERC20(p.tUSD), holder, core);

        if (!hasLiquidity) {
            core.liquidityRouter
                .modifyLiquidity(
                    p.key,
                    ModifyLiquidityParams({
                        tickLower: p.tickLower, tickUpper: p.tickUpper, liquidityDelta: BACKGROUND_LIQUIDITY, salt: 0
                    }),
                    ""
                );
        }

        // Smoke swap: sell 1 tHBAR. Runs the hook's beforeSwap/afterSwap and PoolManager's transient deltas.
        core.swapRouter
            .swap(
                p.key,
                SwapParams({
                    zeroForOne: hbarIsToken0,
                    amountSpecified: -SMOKE_SWAP_IN,
                    sqrtPriceLimitX96: hbarIsToken0 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
                }),
                PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
                ""
            );
        (p.sqrtPriceAfterSwap,,,) = core.manager.getSlot0(p.id);
    }

    function _fund(MockERC20 token, address holder, Core memory core) internal {
        if (token.balanceOf(holder) < MINT_AMOUNT / 2) token.mint(holder, MINT_AMOUNT);
        if (token.allowance(holder, address(core.liquidityRouter)) < MINT_AMOUNT / 2) {
            token.approve(address(core.liquidityRouter), type(uint256).max);
        }
        if (token.allowance(holder, address(core.swapRouter)) < MINT_AMOUNT / 2) {
            token.approve(address(core.swapRouter), type(uint256).max);
        }
    }

    function _floorToSpacing(int24 tick) internal pure returns (int24) {
        int24 compressed = tick / TICK_SPACING;
        if (tick < 0 && tick % TICK_SPACING != 0) compressed--;
        return compressed * TICK_SPACING;
    }

    function _readCore() internal view returns (Core memory core) {
        string memory json = vm.readFile(_deploymentsPath());
        core.manager = IPoolManager(vm.parseJsonAddress(json, ".poolManager"));
        core.liquidityRouter = PoolModifyLiquidityTest(payable(vm.parseJsonAddress(json, ".modifyLiquidityRouter")));
        core.swapRouter = PoolSwapTest(payable(vm.parseJsonAddress(json, ".swapRouter")));
    }

    /// @dev deployments/<chainId>.json: the config file later steps and the server read addresses from.
    /// A dry run (no --broadcast) leaves the file alone. A step that deploys no probe or no pool keeps the ones an
    /// earlier run recorded, so running DeployV4 or CreatePool alone does not drop them.
    function _writeDeployments(address owner, address probe, Core memory core, Pool memory p) internal {
        if (vm.isContext(VmSafe.ForgeContext.ScriptDryRun)) return;
        string memory recorded = _recordedJson();
        if (probe == address(0) && _hasKey(recorded, ".transientProbe")) {
            probe = vm.parseJsonAddress(recorded, ".transientProbe");
        }
        if (p.hook == address(0) && _hasKey(recorded, ".poolId")) p = _recordedPool(recorded);

        string memory obj = "deployment";
        vm.serializeUint(obj, "chainId", block.chainid);
        vm.serializeAddress(obj, "owner", owner);
        if (probe != address(0)) vm.serializeAddress(obj, "transientProbe", probe);
        vm.serializeAddress(obj, "poolManager", address(core.manager));
        vm.serializeAddress(obj, "modifyLiquidityRouter", address(core.liquidityRouter));
        string memory json = vm.serializeAddress(obj, "swapRouter", address(core.swapRouter));
        if (p.hook != address(0)) {
            vm.serializeAddress(obj, "tHBAR", p.tHBAR);
            vm.serializeAddress(obj, "tUSD", p.tUSD);
            vm.serializeAddress(obj, "hook", p.hook);
            vm.serializeUint(obj, "fee", FEE);
            vm.serializeInt(obj, "tickSpacing", TICK_SPACING);
            vm.serializeInt(obj, "backgroundTickLower", p.tickLower);
            vm.serializeInt(obj, "backgroundTickUpper", p.tickUpper);
            json = vm.serializeBytes32(obj, "poolId", PoolId.unwrap(p.id));
        }
        vm.writeJson(json, _deploymentsPath());
    }

    /// @dev The current deployments file, or "" when there is none yet.
    function _recordedJson() internal view returns (string memory) {
        string memory path = _deploymentsPath();
        return vm.isFile(path) ? vm.readFile(path) : "";
    }

    function _hasKey(string memory json, string memory key) internal view returns (bool) {
        return bytes(json).length != 0 && vm.keyExistsJson(json, key);
    }

    function _recordedPoolIs(string memory json, PoolId id) internal view returns (bool) {
        return _hasKey(json, ".poolId") && _hasKey(json, ".backgroundTickLower")
            && vm.parseJsonBytes32(json, ".poolId") == PoolId.unwrap(id);
    }

    function _recordedPool(string memory json) internal pure returns (Pool memory p) {
        p.tHBAR = vm.parseJsonAddress(json, ".tHBAR");
        p.tUSD = vm.parseJsonAddress(json, ".tUSD");
        p.hook = vm.parseJsonAddress(json, ".hook");
        p.id = PoolId.wrap(vm.parseJsonBytes32(json, ".poolId"));
        p.tickLower = int24(vm.parseJsonInt(json, ".backgroundTickLower"));
        p.tickUpper = int24(vm.parseJsonInt(json, ".backgroundTickUpper"));
    }
}
