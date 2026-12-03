// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {BaseHook} from "@uniswap/v4-periphery/src/utils/BaseHook.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

import {FamiliarLimits} from "./libraries/FamiliarLimits.sol";
import {FamiliarHookData} from "./libraries/FamiliarHookData.sol";
import {IFamiliarVault} from "./interfaces/IFamiliarVault.sol";
import {IFamiliarVaultFactory} from "./interfaces/IFamiliarVaultFactory.sol";

// Hook permission bits FamiliarHook needs; deploy scripts mine its CREATE2 address to carry exactly these.
uint160 constant FAMILIAR_HOOK_FLAGS =
    Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_REMOVE_LIQUIDITY_FLAG;

/// @title FamiliarHook
/// @notice Enforces each Familiar vault's tier limits on-chain, inside the pool. When a vault's agent moves the range
/// alone, the hook re-runs the same FamiliarLimits check the vault uses, against its own record of the vault's last
/// range and move time, and reverts the move if it does not fit. Moves the owner sent or signed pass.
///
/// Other liquidity providers (for example the demo's background liquidity) are not limited: only a vault's own
/// position is at stake, and only the vault can touch it.
///
/// The pool fee is fixed: pools with a dynamic fee cannot use this hook. There are no admin functions; nobody, us
/// included, can change the fee, the limits or the cooldowns after deployment.
contract FamiliarHook is BaseHook {
    using LPFeeLibrary for uint24;

    /// @notice Hook permission bits; the hook address must be mined to carry exactly these.
    uint160 public constant FLAGS = FAMILIAR_HOOK_FLAGS;

    error DynamicFeeNotAllowed();
    /// @notice A Familiar vault moved the range before it ever added liquidity through this hook.
    error UnknownRange();

    event VaultRangeRecorded(address indexed vault, int24 tickLower, int24 tickUpper, bool moved, bool approved);

    struct VaultRecord {
        int24 tickLower;
        int24 tickUpper;
        uint64 lastMoveAt;
        bool hasRange;
    }

    /// @notice The factory whose vaults this hook limits.
    IFamiliarVaultFactory public immutable factory;
    uint32 internal immutable cooldown1;
    uint32 internal immutable cooldown2;
    uint32 internal immutable cooldown3;

    /// @notice The hook's own record of each vault's range and last move, kept apart from the vault's storage.
    mapping(address vault => VaultRecord) public records;

    constructor(IPoolManager manager, IFamiliarVaultFactory factory_) BaseHook(manager) {
        factory = factory_;
        uint32[3] memory c = factory_.cooldowns();
        (cooldown1, cooldown2, cooldown3) = (c[0], c[1], c[2]);
    }

    function getHookPermissions() public pure override returns (Hooks.Permissions memory) {
        return Hooks.Permissions({
            beforeInitialize: true,
            afterInitialize: false,
            beforeAddLiquidity: true,
            afterAddLiquidity: false,
            beforeRemoveLiquidity: true,
            afterRemoveLiquidity: false,
            beforeSwap: false,
            afterSwap: false,
            beforeDonate: false,
            afterDonate: false,
            beforeSwapReturnDelta: false,
            afterSwapReturnDelta: false,
            afterAddLiquidityReturnDelta: false,
            afterRemoveLiquidityReturnDelta: false
        });
    }

    /// @notice The tier limits the hook applies to `vault` right now.
    function limitOf(address vault) public view returns (FamiliarLimits.Limit memory) {
        return FamiliarLimits.limitOf(IFamiliarVault(vault).tier(), [cooldown1, cooldown2, cooldown3]);
    }

    function _beforeInitialize(address, PoolKey calldata key, uint160) internal pure override returns (bytes4) {
        if (key.fee.isDynamicFee()) revert DynamicFeeNotAllowed();
        return this.beforeInitialize.selector;
    }

    /// @dev First leg of a move: the agent may not start a move during the cooldown or at tier 0.
    function _beforeRemoveLiquidity(
        address sender,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        bytes calldata data
    ) internal view override returns (bytes4) {
        if (factory.isVault(sender)) {
            FamiliarHookData.Data memory d = FamiliarHookData.decode(data);
            if (d.action == FamiliarHookData.Action.Move && !d.approved) {
                FamiliarLimits.enforce(
                    FamiliarLimits.checkTiming(limitOf(sender), records[sender].lastMoveAt, uint64(block.timestamp))
                );
            }
        }
        return this.beforeRemoveLiquidity.selector;
    }

    /// @dev Last leg of a move: the full check against the hook's own record of the old range and last move.
    function _beforeAddLiquidity(
        address sender,
        PoolKey calldata,
        ModifyLiquidityParams calldata params,
        bytes calldata data
    ) internal override returns (bytes4) {
        if (factory.isVault(sender)) {
            FamiliarHookData.Data memory d = FamiliarHookData.decode(data);
            VaultRecord storage r = records[sender];
            bool moved = d.action == FamiliarHookData.Action.Move;
            if (moved) {
                if (!d.approved) {
                    if (!r.hasRange) revert UnknownRange();
                    FamiliarLimits.enforce(
                        FamiliarLimits.check(
                            limitOf(sender),
                            FamiliarLimits.Move({
                                fromLower: r.tickLower,
                                fromUpper: r.tickUpper,
                                toLower: params.tickLower,
                                toUpper: params.tickUpper,
                                swapValue: d.swapValue,
                                vaultValue: d.vaultValue,
                                lastMoveAt: r.lastMoveAt,
                                at: uint64(block.timestamp)
                            })
                        )
                    );
                }
                r.lastMoveAt = uint64(block.timestamp);
            }
            (r.tickLower, r.tickUpper, r.hasRange) = (params.tickLower, params.tickUpper, true);
            emit VaultRangeRecorded(sender, params.tickLower, params.tickUpper, moved, d.approved);
        }
        return this.beforeAddLiquidity.selector;
    }
}
