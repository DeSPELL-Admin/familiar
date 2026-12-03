// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {VmSafe} from "forge-std/Vm.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {HookMiner} from "@uniswap/v4-periphery/src/utils/HookMiner.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {FixedPoint96} from "@uniswap/v4-core/src/libraries/FixedPoint96.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {Position} from "@uniswap/v4-core/src/libraries/Position.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {FamiliarVaultFactory} from "../../src/FamiliarVaultFactory.sol";
import {DeployBase} from "./DeployBase.sol";

/// @notice Deploy steps shared by DeployV4 and CreatePool, on both chains. Scripts call them inside a broadcast;
/// tests call them directly. Every step is safe to re-run: recorded contracts are reused and an initialized pool is
/// not initialized again.
/// @dev The part of FamiliarVaultFactory (DES-816) the deploy steps call, so this file builds before DES-816 lands.
interface IHookFactory {
    function hook() external view returns (address);
    function deployHook(bytes32 salt) external returns (address deployed);
}

abstract contract PoolSteps is DeployBase {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    /// @dev Official v4-core 1.0.2 build (via-IR, 44,444,444 runs, 24,009 bytes), shipped in the npm package.
    /// Used only where Uniswap has no official deployment (Hedera testnet).
    string internal constant POOL_MANAGER_ARTIFACT =
        "node_modules/@uniswap/v4-core/out/PoolManager.sol/PoolManager.json";
    bytes32 internal constant POOL_MANAGER_SALT = keccak256("familiar.v4.PoolManager");
    bytes32 internal constant MODIFY_LIQUIDITY_ROUTER_SALT = keccak256("familiar.v4.PoolModifyLiquidityTest");
    bytes32 internal constant SWAP_ROUTER_SALT = keccak256("familiar.v4.PoolSwapTest");
    bytes32 internal constant BASE_TOKEN_SALT = keccak256("familiar.token.base");
    bytes32 internal constant QUOTE_TOKEN_SALT = keccak256("familiar.token.quote");
    bytes32 internal constant FACTORY_SALT = keccak256("familiar.FamiliarVaultFactory");
    uint256 internal constant HEDERA_TESTNET = 296;

    /// @dev Pool shape (DES-818): fee 0.30%; tick spacing 10 so a +-1% vault range lines up on 10-tick steps.
    uint24 internal constant FEE = 3000;
    int24 internal constant TICK_SPACING = 10;
    /// @dev ln(0.5) / ln(1.0001) and ln(1.5) / ln(1.0001), rounded to the tick spacing: background range -50%..+50%.
    int24 internal constant WIDE_BELOW = 6930;
    int24 internal constant WIDE_ABOVE = 4050;
    /// @dev Demo vault range: 100 ticks each side of the price (1.0001^100 ~= 1.01), rounded outwards to the spacing.
    int24 internal constant DEMO_HALF_WIDTH = 100;
    int256 internal constant BACKGROUND_LIQUIDITY = 1e23;
    uint256 internal constant MINT_AMOUNT = 1e27;
    int256 internal constant SMOKE_SWAP_IN = 1e18;

    /// @notice Everything recorded in deployments/<chainId>.json. Zero means "not deployed yet".
    struct Record {
        address owner;
        address poolManager;
        address modifyLiquidityRouter;
        address swapRouter;
        address baseToken;
        address quoteToken;
        /// @dev Scorer account every vault accepts tier updates from (DES-828), fixed in the factory.
        address scorer;
        address factory;
        address hook;
        bytes32 poolId;
        int24 backgroundTickLower;
        int24 backgroundTickUpper;
        /// @dev The deployer's demo vault on the pool (one per owner and pool).
        address demoVault;
    }

    struct DemoDeposit {
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0;
        uint256 amount1;
    }

    struct TokenSpec {
        string name;
        string symbol;
    }

    function _load() internal view returns (Record memory r) {
        string memory json = _deployments();
        r.owner = _recorded(json, "owner");
        r.poolManager = _recordedContract(json, "poolManager");
        r.modifyLiquidityRouter = _recordedContract(json, "modifyLiquidityRouter");
        r.swapRouter = _recordedContract(json, "swapRouter");
        r.baseToken = _recordedContract(json, "baseToken");
        r.quoteToken = _recordedContract(json, "quoteToken");
        r.scorer = _recorded(json, "scorer");
        r.factory = _recordedContract(json, "factory");
        r.hook = _recordedContract(json, "hook");
        if (bytes(json).length > 0 && vm.keyExistsJson(json, ".poolId")) {
            r.poolId = vm.parseJsonBytes32(json, ".poolId");
            r.backgroundTickLower = int24(vm.parseJsonInt(json, ".backgroundTickLower"));
            r.backgroundTickUpper = int24(vm.parseJsonInt(json, ".backgroundTickUpper"));
            r.demoVault = _recordedContract(json, "demoVault");
        }
    }

    /// @dev Writes deployments/<chainId>.json, except in a dry run (`forge script` without --broadcast): simulated
    /// addresses are not on chain and must not replace the record. With --broadcast forge runs the script before it
    /// sends anything, so after a failed broadcast the file can name contracts that are not on chain; `_load` drops
    /// those (no code) and the next run deploys them.
    function _save(Record memory r) internal {
        if (vm.isContext(VmSafe.ForgeContext.ScriptDryRun)) return;
        string memory obj = "deployment";
        string memory json = vm.serializeUint(obj, "chainId", block.chainid);
        json = _serialize(obj, "owner", r.owner, json);
        json = _serialize(obj, "poolManager", r.poolManager, json);
        json = _serialize(obj, "modifyLiquidityRouter", r.modifyLiquidityRouter, json);
        json = _serialize(obj, "swapRouter", r.swapRouter, json);
        json = _serialize(obj, "baseToken", r.baseToken, json);
        json = _serialize(obj, "quoteToken", r.quoteToken, json);
        json = _serialize(obj, "scorer", r.scorer, json);
        json = _serialize(obj, "factory", r.factory, json);
        json = _serialize(obj, "hook", r.hook, json);
        if (r.poolId != bytes32(0)) {
            vm.serializeUint(obj, "fee", FEE);
            vm.serializeInt(obj, "tickSpacing", TICK_SPACING);
            vm.serializeInt(obj, "backgroundTickLower", r.backgroundTickLower);
            vm.serializeInt(obj, "backgroundTickUpper", r.backgroundTickUpper);
            if (r.demoVault != address(0)) vm.serializeAddress(obj, "demoVault", r.demoVault);
            json = vm.serializeBytes32(obj, "poolId", r.poolId);
        }
        vm.writeJson(json, _deploymentsPath());
    }

    function _serialize(string memory obj, string memory key, address value, string memory json)
        private
        returns (string memory)
    {
        return value == address(0) ? json : vm.serializeAddress(obj, key, value);
    }

    /// @dev PoolManager (official artifact, unless one is already recorded, e.g. Uniswap's own on Unichain) and the
    /// v4-core test routers used to add liquidity and swap from scripts.
    function _deployV4(Record memory r, address owner) internal {
        if (r.owner == address(0)) r.owner = owner;
        if (r.poolManager == address(0)) {
            bytes memory init = abi.encodePacked(vm.getCode(POOL_MANAGER_ARTIFACT), abi.encode(owner));
            r.poolManager = _create2(POOL_MANAGER_SALT, init);
        }
        if (r.modifyLiquidityRouter == address(0)) {
            r.modifyLiquidityRouter = _create2(
                MODIFY_LIQUIDITY_ROUTER_SALT,
                abi.encodePacked(type(PoolModifyLiquidityTest).creationCode, abi.encode(r.poolManager))
            );
        }
        if (r.swapRouter == address(0)) {
            r.swapRouter = _create2(
                SWAP_ROUTER_SALT, abi.encodePacked(type(PoolSwapTest).creationCode, abi.encode(r.poolManager))
            );
        }
    }

    /// @dev 18-decimal test tokens (testnet pools have no real volume; the price replayer moves them).
    function _deployTestTokens(Record memory r, TokenSpec memory base, TokenSpec memory quote) internal {
        if (r.baseToken == address(0)) {
            r.baseToken = _create2(
                BASE_TOKEN_SALT, abi.encodePacked(type(MockERC20).creationCode, abi.encode(base.name, base.symbol, 18))
            );
        }
        if (r.quoteToken == address(0)) {
            r.quoteToken = _create2(
                QUOTE_TOKEN_SALT,
                abi.encodePacked(type(MockERC20).creationCode, abi.encode(quote.name, quote.symbol, 18))
            );
        }
    }

    /// @dev FamiliarVaultFactory(poolManager, scorer, cooldowns) at a fixed CREATE2 salt (DES-816 deploy order:
    /// factory -> hook -> pool -> createVault). The creation code is passed in so this file builds before DES-816.
    /// The address always follows the current code and constructor args (a recorded factory from older code is not
    /// reused); a re-run with the same code finds the deployed one. Forge links FamiliarVaultDeployer into the
    /// creation code and deploys that library first, through the same CREATE2 deployer.
    function _deployFactory(Record memory r, bytes memory factoryCreationCode, uint32[3] memory cooldowns) internal {
        require(r.poolManager != address(0) && r.scorer != address(0), "PoolSteps: need poolManager and scorer");
        r.factory = _create2(
            FACTORY_SALT, abi.encodePacked(factoryCreationCode, abi.encode(r.poolManager, r.scorer, cooldowns))
        );
    }

    /// @dev The factory's own hook (DES-816): the factory deploys it with CREATE2 in `deployHook(salt)`, once, and
    /// accepts vaults only on hookless pools or that hook, so a hook deployed any other way cannot hold vaults. The salt
    /// is mined with HookMiner for deployer = factory and constructor args (poolManager, factory). For FamiliarHook:
    /// type(FamiliarHook).creationCode and FAMILIAR_HOOK_FLAGS. A re-run reads factory.hook(). A new hook means a new
    /// pool, so the recorded pool is dropped until CreatePool runs again.
    function _deployHook(Record memory r, bytes memory hookCreationCode, uint160 flags) internal {
        require(r.factory != address(0), "PoolSteps: deploy the factory first");
        IHookFactory factory = IHookFactory(r.factory);
        address hook = factory.hook();
        if (hook == address(0)) {
            (address predicted, bytes32 salt) =
                HookMiner.find(r.factory, flags, hookCreationCode, abi.encode(r.poolManager, r.factory));
            hook = factory.deployHook(salt);
            require(hook == predicted, "PoolSteps: hook address mismatch");
        }
        require(uint160(hook) & Hooks.ALL_HOOK_MASK == flags & Hooks.ALL_HOOK_MASK, "PoolSteps: hook flag bits");
        if (hook != r.hook) {
            r.poolId = bytes32(0);
            r.backgroundTickLower = 0;
            r.backgroundTickUpper = 0;
            r.demoVault = address(0);
        }
        r.hook = hook;
    }

    function _poolKey(Record memory r) internal pure returns (PoolKey memory key, bool baseIsToken0) {
        baseIsToken0 = r.baseToken < r.quoteToken;
        key = PoolKey({
            currency0: Currency.wrap(baseIsToken0 ? r.baseToken : r.quoteToken),
            currency1: Currency.wrap(baseIsToken0 ? r.quoteToken : r.baseToken),
            fee: FEE,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(r.hook)
        });
    }

    /// @dev Initializes the pool at `initTick` (the base token price in quote tokens, as a tick) and adds the
    /// background liquidity over -50%..+50%. `holder` pays: the broadcasting deployer in scripts, the caller in tests.
    /// A re-run finds the background position by its recorded ticks, wherever the price has moved since, and adds
    /// nothing; without recorded ticks it looks at the range around the current price.
    function _createPool(Record memory r, address holder, int24 initTick) internal returns (PoolKey memory key) {
        require(r.hook != address(0), "PoolSteps: deploy and record the hook first");
        bool baseIsToken0;
        (key, baseIsToken0) = _poolKey(r);
        if (PoolId.unwrap(key.toId()) != r.poolId) {
            // The recorded range and demo vault belong to another pool.
            r.backgroundTickLower = 0;
            r.backgroundTickUpper = 0;
            r.demoVault = address(0);
        }
        r.poolId = PoolId.unwrap(key.toId());
        IPoolManager manager = IPoolManager(r.poolManager);

        (uint160 sqrtPriceNow,,,) = manager.getSlot0(key.toId());
        // If the quote token sorts first the pool price is the inverse of the base price, so the tick flips sign.
        if (sqrtPriceNow == 0) {
            manager.initialize(key, TickMath.getSqrtPriceAtTick(baseIsToken0 ? initTick : -initTick));
        }

        _fund(MockERC20(r.baseToken), holder, r);
        _fund(MockERC20(r.quoteToken), holder, r);
        if (_backgroundLiquidity(r) != 0) return key;
        (, int24 currentTick,,) = manager.getSlot0(key.toId());
        r.backgroundTickLower = _floorToSpacing(currentTick - (baseIsToken0 ? WIDE_BELOW : WIDE_ABOVE));
        r.backgroundTickUpper = _floorToSpacing(currentTick + (baseIsToken0 ? WIDE_ABOVE : WIDE_BELOW));
        if (_backgroundLiquidity(r) != 0) return key;
        PoolModifyLiquidityTest(payable(r.modifyLiquidityRouter))
            .modifyLiquidity(
                key,
                ModifyLiquidityParams({
                    tickLower: r.backgroundTickLower,
                    tickUpper: r.backgroundTickUpper,
                    liquidityDelta: BACKGROUND_LIQUIDITY,
                    salt: 0
                }),
                ""
            );
    }

    /// @dev Liquidity of the background position at the recorded ticks (owned by the liquidity router, salt 0), or 0
    /// when no range is recorded. Unlike the pool's active liquidity this does not depend on where the price is.
    function _backgroundLiquidity(Record memory r) internal view returns (uint128) {
        if (r.backgroundTickLower >= r.backgroundTickUpper) return 0;
        bytes32 positionId =
            Position.calculatePositionKey(r.modifyLiquidityRouter, r.backgroundTickLower, r.backgroundTickUpper, 0);
        return IPoolManager(r.poolManager).getPositionLiquidity(PoolId.wrap(r.poolId), positionId);
    }

    /// @dev Demo vault (DES-818): `owner` opens a FamiliarVault on our pool over about +-1% of the current price, with
    /// `agent` allowed to move it up to `tierCeiling`, and deposits `baseAmount` base tokens plus the quote tokens worth
    /// the same at the current price (minted when short: both are test tokens). A re-run finds the owner's vault.
    function _createDemoVault(Record memory r, address owner, address agent, uint8 tierCeiling, uint256 baseAmount)
        internal
    {
        (PoolKey memory key,) = _poolKey(r);
        require(r.factory != address(0) && PoolId.unwrap(key.toId()) == r.poolId, "PoolSteps: create the pool first");
        r.demoVault = FamiliarVaultFactory(r.factory).vaultOf(owner, key.toId());
        if (r.demoVault != address(0)) return;

        DemoDeposit memory d = _demoDeposit(r, owner, baseAmount);
        r.demoVault = address(
            FamiliarVaultFactory(r.factory)
                .createVault(key, d.tickLower, d.tickUpper, agent, tierCeiling, d.amount0, d.amount1)
        );
    }

    /// @dev The +-1% range around the current tick, and `baseAmount` base tokens plus the quote tokens worth the same
    /// at the current price (pool price = token1 per token0 = (sqrtPriceX96 / 2^96)^2), approved to the factory.
    function _demoDeposit(Record memory r, address owner, uint256 baseAmount) private returns (DemoDeposit memory d) {
        (PoolKey memory key, bool baseIsToken0) = _poolKey(r);
        (uint160 sqrtPriceX96, int24 tick,,) = IPoolManager(r.poolManager).getSlot0(key.toId());
        d.tickLower = _floorToSpacing(tick - DEMO_HALF_WIDTH);
        d.tickUpper = _ceilToSpacing(tick + DEMO_HALF_WIDTH);
        uint256 quoteAmount = baseIsToken0
            ? FullMath.mulDiv(
                FullMath.mulDiv(baseAmount, sqrtPriceX96, FixedPoint96.Q96), sqrtPriceX96, FixedPoint96.Q96
            )
            : FullMath.mulDiv(
                FullMath.mulDiv(baseAmount, FixedPoint96.Q96, sqrtPriceX96), FixedPoint96.Q96, sqrtPriceX96
            );
        _fundFactory(MockERC20(r.baseToken), owner, baseAmount, r.factory);
        _fundFactory(MockERC20(r.quoteToken), owner, quoteAmount, r.factory);
        (d.amount0, d.amount1) = baseIsToken0 ? (baseAmount, quoteAmount) : (quoteAmount, baseAmount);
    }

    function _fundFactory(MockERC20 token, address owner, uint256 amount, address factory) private {
        if (token.balanceOf(owner) < amount) token.mint(owner, amount);
        if (token.allowance(owner, factory) < amount) token.approve(factory, amount);
    }

    /// @dev Sells 1 base token through the pool: runs the hook's swap callbacks and PoolManager's transient deltas.
    function _smokeSwap(Record memory r) internal {
        _sellBase(r, SMOKE_SWAP_IN);
    }

    /// @dev Sells `amountIn` base tokens (exact input) with no price limit.
    function _sellBase(Record memory r, int256 amountIn) internal {
        (PoolKey memory key, bool baseIsToken0) = _poolKey(r);
        PoolSwapTest(payable(r.swapRouter))
            .swap(
                key,
                SwapParams({
                    zeroForOne: baseIsToken0,
                    amountSpecified: -amountIn,
                    sqrtPriceLimitX96: baseIsToken0 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
                }),
                PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
                ""
            );
    }

    function _fund(MockERC20 token, address holder, Record memory r) internal {
        if (token.balanceOf(holder) < MINT_AMOUNT / 2) token.mint(holder, MINT_AMOUNT);
        if (token.allowance(holder, r.modifyLiquidityRouter) < MINT_AMOUNT / 2) {
            token.approve(r.modifyLiquidityRouter, type(uint256).max);
        }
        if (token.allowance(holder, r.swapRouter) < MINT_AMOUNT / 2) token.approve(r.swapRouter, type(uint256).max);
    }

    function _floorToSpacing(int24 tick) internal pure returns (int24) {
        int24 compressed = tick / TICK_SPACING;
        if (tick < 0 && tick % TICK_SPACING != 0) compressed--;
        return compressed * TICK_SPACING;
    }

    function _ceilToSpacing(int24 tick) internal pure returns (int24) {
        return -_floorToSpacing(-tick);
    }
}
