// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {PoolManager} from "@uniswap/v4-core/src/PoolManager.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {CustomRevert} from "@uniswap/v4-core/src/libraries/CustomRevert.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";

import {FamiliarHook, FAMILIAR_HOOK_FLAGS} from "../../src/FamiliarHook.sol";
import {FamiliarVault} from "../../src/FamiliarVault.sol";
import {FamiliarVaultFactory} from "../../src/FamiliarVaultFactory.sol";
import {PoolAdapter} from "../../src/adapters/PoolAdapter.sol";
import {TestToken} from "./TestToken.sol";

/// @notice A PoolManager with two pools of the same test tokens: one with FamiliarHook, one without a hook.
/// Both start at price 1 with wide background liquidity, as the demo replayer provides on testnet.
abstract contract FamiliarFixture is Test {
    uint24 internal constant FEE = 3000;
    int24 internal constant SPACING = 10;
    uint160 internal constant PRICE_ONE = 79228162514264337593543950336; // 2^96
    uint32 internal constant COOLDOWN1 = 30 minutes;
    uint32 internal constant COOLDOWN2 = 15 minutes;
    uint32 internal constant COOLDOWN3 = 5 minutes;
    /// Vault range used by most tests: 1200 ticks wide (about +-6% around price 1).
    int24 internal constant LOWER = -600;
    int24 internal constant UPPER = 600;
    uint256 internal constant DEPOSIT = 100 ether;

    IPoolManager internal manager;
    TestToken internal token0;
    TestToken internal token1;
    FamiliarVaultFactory internal factory;
    FamiliarHook internal hook;
    PoolKey internal hookedKey;
    PoolKey internal plainKey;
    PoolModifyLiquidityTest internal lpRouter;
    PoolSwapTest internal swapRouter;

    uint256 internal ownerKey = 0xA11CE;
    address internal owner;
    address internal agent = makeAddr("agent");
    address internal scorer = makeAddr("scorer");
    address internal stranger = makeAddr("stranger");

    function setUp() public virtual {
        owner = vm.addr(ownerKey);
        manager = new PoolManager(address(this));
        TestToken a = new TestToken("TKA");
        TestToken b = new TestToken("TKB");
        (token0, token1) = address(a) < address(b) ? (a, b) : (b, a);

        factory = new FamiliarVaultFactory(manager, scorer, [COOLDOWN1, COOLDOWN2, COOLDOWN3]);
        // Hook permissions live in the low address bits: the factory deploys its hook with a salt mined for them.
        hook = FamiliarHook(factory.deployHook(_mineHookSalt(factory)));

        lpRouter = new PoolModifyLiquidityTest(manager);
        swapRouter = new PoolSwapTest(manager);

        hookedKey = _key(IHooks(address(hook)));
        plainKey = _key(IHooks(address(0)));
        manager.initialize(hookedKey, PRICE_ONE);
        manager.initialize(plainKey, PRICE_ONE);

        token0.mint(address(this), 1e30);
        token1.mint(address(this), 1e30);
        token0.approve(address(lpRouter), type(uint256).max);
        token1.approve(address(lpRouter), type(uint256).max);
        token0.approve(address(swapRouter), type(uint256).max);
        token1.approve(address(swapRouter), type(uint256).max);
        _addBackground(hookedKey);
        _addBackground(plainKey);
    }

    /// The first CREATE2 salt that puts `f`'s FamiliarHook at an address carrying exactly FAMILIAR_HOOK_FLAGS (what the
    /// deploy scripts do with v4-periphery's HookMiner).
    function _mineHookSalt(FamiliarVaultFactory f) internal view returns (bytes32 salt) {
        bytes32 initCodeHash = keccak256(abi.encodePacked(type(FamiliarHook).creationCode, abi.encode(manager, f)));
        for (uint256 i;; ++i) {
            salt = bytes32(i);
            address at = vm.computeCreate2Address(salt, initCodeHash, address(f));
            if (uint160(at) & Hooks.ALL_HOOK_MASK == FAMILIAR_HOOK_FLAGS && at.code.length == 0) return salt;
        }
    }

    function _key(IHooks hooks) internal view returns (PoolKey memory) {
        return PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: FEE,
            tickSpacing: SPACING,
            hooks: hooks
        });
    }

    /// Background liquidity from a plain LP (the demo replayer's role), over a range much wider than the vault's.
    function _addBackground(PoolKey memory key) internal {
        lpRouter.modifyLiquidity(
            key, ModifyLiquidityParams({tickLower: -6000, tickUpper: 6000, liquidityDelta: 10_000 ether, salt: 0}), ""
        );
    }

    /// Creates a vault owned by `owner` with a 100 + 100 token deposit in [LOWER, UPPER].
    function _createVault(PoolKey memory key, uint8 ceiling) internal returns (FamiliarVault vault) {
        token0.mint(owner, DEPOSIT);
        token1.mint(owner, DEPOSIT);
        vm.startPrank(owner);
        token0.approve(address(factory), DEPOSIT);
        token1.approve(address(factory), DEPOSIT);
        vault = factory.createVault(key, LOWER, UPPER, agent, ceiling, DEPOSIT, DEPOSIT);
        vm.stopPrank();
    }

    function _setTier(FamiliarVault vault, uint8 tier) internal {
        vm.prank(owner);
        vault.setTier(tier);
    }

    function _swap(uint256 amountIn, bool zeroForOne, uint256 minOut)
        internal
        pure
        returns (PoolAdapter.SwapIntent memory)
    {
        return PoolAdapter.SwapIntent({zeroForOne: zeroForOne, amountIn: amountIn, minAmountOut: minOut});
    }

    function _noSwap() internal pure returns (PoolAdapter.SwapIntent memory) {
        return _swap(0, false, 0);
    }

    /// Market trade from outside the vault, as the replayer makes on testnet.
    function _marketSwap(PoolKey memory key, bool zeroForOne, uint256 amountIn) internal {
        swapRouter.swap(
            key,
            SwapParams({
                zeroForOne: zeroForOne,
                // forge-lint: disable-next-line(unsafe-typecast) test amounts are small.
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    /// Revert data v4 produces when a hook call reverts with `reason`.
    function _hookRevert(bytes4 hookFunction, bytes memory reason) internal view returns (bytes memory) {
        return abi.encodeWithSelector(
            CustomRevert.WrappedError.selector,
            address(hook),
            hookFunction,
            reason,
            abi.encodeWithSelector(Hooks.HookCallFailed.selector)
        );
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    /// A move request with an open price window (any pool price accepted).
    function _req(int24 lower, int24 upper, PoolAdapter.SwapIntent memory swap)
        internal
        pure
        returns (FamiliarVault.MoveRequest memory)
    {
        return FamiliarVault.MoveRequest({
            tickLower: lower,
            tickUpper: upper,
            swap: swap,
            minSqrtPriceX96: TickMath.MIN_SQRT_PRICE,
            maxSqrtPriceX96: TickMath.MAX_SQRT_PRICE
        });
    }

    function _signMove(FamiliarVault vault, FamiliarVault.MoveRequest memory m, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        return _sign(ownerKey, vault.rebalanceDigest(m, vault.nonce(), deadline));
    }
}
