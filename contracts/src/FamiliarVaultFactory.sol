// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";

import {FamiliarVault} from "./FamiliarVault.sol";
import {FamiliarVaultDeployer} from "./FamiliarVaultDeployer.sol";
import {FAMILIAR_HOOK_FLAGS} from "./FamiliarHook.sol";
import {IFamiliarHook} from "./interfaces/IFamiliarHook.sol";
import {IFamiliarVaultFactory} from "./interfaces/IFamiliarVaultFactory.sol";

/// @title FamiliarVaultFactory
/// @notice Creates one FamiliarVault per user and pool. Anyone can create a vault for themselves; the caller becomes its
/// owner. FamiliarHook limits exactly the vaults listed here. Vaults go only on pools with no hook or with a
/// FamiliarHook bound to this factory, so no other hook can touch a vault's funds. No admin functions: the scorer and
/// the cooldowns are fixed at deployment.
contract FamiliarVaultFactory is IFamiliarVaultFactory {
    using SafeERC20 for IERC20;

    /// @notice The pool's hook is neither absent nor a FamiliarHook bound to this factory.
    error UnsupportedHook(address hooks);
    /// @notice The caller already has `vault` on this pool; deposit into it instead.
    error VaultExists(address vault);

    event VaultCreated(
        address indexed vault, address indexed owner, address indexed agent, PoolId poolId, uint8 tierCeiling
    );

    IPoolManager public immutable poolManager;
    /// @notice The one scorer address every vault accepts tier updates from.
    address public immutable scorer;
    uint32 internal immutable cooldown1;
    uint32 internal immutable cooldown2;
    uint32 internal immutable cooldown3;

    /// @inheritdoc IFamiliarVaultFactory
    mapping(address account => bool) public isVault;
    mapping(address owner => address[]) private _vaultsOf;
    /// @notice The vault of `owner` on pool `poolId`, or zero. One per owner and pool.
    mapping(address owner => mapping(PoolId poolId => address)) public vaultOf;

    /// @param cooldowns_ Tier 1, 2 and 3 cooldowns in seconds (plan defaults: 1800, 900, 300).
    constructor(IPoolManager manager, address scorer_, uint32[3] memory cooldowns_) {
        poolManager = manager;
        scorer = scorer_;
        (cooldown1, cooldown2, cooldown3) = (cooldowns_[0], cooldowns_[1], cooldowns_[2]);
    }

    /// @notice Creates a vault owned by the caller on `key`, with its position range and tier ceiling (preset).
    /// When amounts are given, pulls them from the caller (approve this factory first) and adds them to the range.
    function createVault(
        PoolKey calldata key,
        int24 tickLower,
        int24 tickUpper,
        address agent,
        uint8 tierCeiling,
        uint256 amount0,
        uint256 amount1
    ) external returns (FamiliarVault vault) {
        address hooks = address(key.hooks);
        if (
            hooks != address(0)
                && (uint160(hooks) & Hooks.ALL_HOOK_MASK != FAMILIAR_HOOK_FLAGS
                    || IFamiliarHook(hooks).factory() != address(this))
        ) revert UnsupportedHook(hooks);
        PoolId id = key.toId();
        address existing = vaultOf[msg.sender][id];
        if (existing != address(0)) revert VaultExists(existing);
        vault = FamiliarVaultDeployer.deploy(
            poolManager, key, tickLower, tickUpper, msg.sender, agent, scorer, tierCeiling, cooldowns()
        );
        isVault[address(vault)] = true;
        _vaultsOf[msg.sender].push(address(vault));
        vaultOf[msg.sender][id] = address(vault);
        emit VaultCreated(address(vault), msg.sender, agent, id, tierCeiling);

        if (amount0 != 0 || amount1 != 0) {
            if (amount0 != 0) IERC20(vault.token0()).safeTransferFrom(msg.sender, address(vault), amount0);
            if (amount1 != 0) IERC20(vault.token1()).safeTransferFrom(msg.sender, address(vault), amount1);
            vault.addIdle();
        }
    }

    /// @inheritdoc IFamiliarVaultFactory
    function cooldowns() public view returns (uint32[3] memory) {
        return [cooldown1, cooldown2, cooldown3];
    }

    /// @notice Vaults created by `owner`, oldest first.
    function vaultsOf(address owner) external view returns (address[] memory) {
        return _vaultsOf[owner];
    }
}
