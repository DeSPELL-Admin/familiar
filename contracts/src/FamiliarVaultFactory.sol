// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";

import {FamiliarVault} from "./FamiliarVault.sol";
import {FamiliarVaultDeployer} from "./FamiliarVaultDeployer.sol";
import {FamiliarHook} from "./FamiliarHook.sol";
import {IFamiliarVaultFactory} from "./interfaces/IFamiliarVaultFactory.sol";

/// @title FamiliarVaultFactory
/// @notice Creates one FamiliarVault per user and pool. Anyone can create a vault for themselves; the caller becomes its
/// owner. FamiliarHook limits exactly the vaults listed here. The factory deploys its one FamiliarHook itself, and
/// vaults go only on pools with no hook or with that hook, so no other hook can touch a vault's funds or fee. No admin
/// functions: the scorer and the cooldowns are fixed at deployment.
contract FamiliarVaultFactory is IFamiliarVaultFactory {
    using SafeERC20 for IERC20;
    using LPFeeLibrary for uint24;

    /// @notice The pool's hook is neither absent nor this factory's FamiliarHook.
    error UnsupportedHook(address hooks);
    /// @notice The key has a dynamic fee: no such pool can exist with no hook or with FamiliarHook.
    error DynamicFeeNotAllowed();
    /// @notice `deployHook` already ran.
    error HookAlreadyDeployed(address hook);
    /// @notice The caller already has `vault` on this pool; deposit into it instead.
    error VaultExists(address vault);

    event HookDeployed(address hook);
    event VaultCreated(
        address indexed vault, address indexed owner, address indexed agent, PoolId poolId, uint8 tierCeiling
    );

    IPoolManager public immutable poolManager;
    /// @notice The one scorer address every vault accepts tier updates from.
    address public immutable scorer;
    uint32 internal immutable cooldown1;
    uint32 internal immutable cooldown2;
    uint32 internal immutable cooldown3;

    /// @notice The FamiliarHook this factory deployed (zero until `deployHook`).
    address public hook;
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

    /// @notice Deploys this factory's FamiliarHook with CREATE2, once. Anyone may call it: whatever the salt, the result
    /// is a FamiliarHook bound to this factory, and its constructor reverts unless the address carries exactly the hook's
    /// permission bits. Mine the salt with deployer = this factory, FamiliarHook's creation code, and constructor
    /// arguments abi.encode(poolManager, this factory).
    function deployHook(bytes32 salt) external returns (address deployed) {
        if (hook != address(0)) revert HookAlreadyDeployed(hook);
        deployed = address(new FamiliarHook{salt: salt}(poolManager, this));
        hook = deployed;
        emit HookDeployed(deployed);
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
        // v4 lets only a hook make a pool's fee dynamic, and FamiliarHook refuses dynamic-fee pools, so every pool
        // accepted here has a fixed fee. A dynamic-fee key names a pool that can never be initialized: refuse it
        // rather than register an empty vault for it.
        address hooks = address(key.hooks);
        if (hooks != address(0) && hooks != hook) revert UnsupportedHook(hooks);
        if (key.fee.isDynamicFee()) revert DynamicFeeNotAllowed();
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
