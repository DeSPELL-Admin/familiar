// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC8004Bootstrap, ERC8004Proxy} from "../../src/erc8004/ERC8004Bootstrap.sol";
import {DeployBase} from "./DeployBase.sol";

interface IERC8004Versioned {
    function getVersion() external view returns (string memory);
}

interface IERC8004Upgradeable {
    function upgradeToAndCall(address newImplementation, bytes calldata data) external payable;
}

/// @notice The ERC-8004 Identity and Reputation registries Familiar uses on a chain (DES-831).
/// Where the official v2.0.0 registries work (Hedera testnet, Ethereum Sepolia) they are used as they are. Where they do
/// not (Unichain Sepolia: the official proxies there still point at the `MinimalUUPS` placeholder, and only the official
/// owner could upgrade them), the same reference implementations go behind our own proxies:
/// 1. the reference implementations through the SAFE singleton factory with the official salts and creation code, so
///    they land at the official implementation addresses (Unichain Sepolia already has the Identity one);
/// 2. two ERC1967 proxies on `ERC8004Bootstrap`, owned by the deployer (the reference `initialize` is
///    `reinitializer(2) onlyOwner`, so a proxy needs an owner first);
/// 3. `upgradeToAndCall` to the reference implementations with their `initialize`.
/// The record goes to deployments/<chainId>-erc8004.json, apart from the pool record the other scripts rewrite.
abstract contract ERC8004Steps is DeployBase {
    address internal constant SAFE_SINGLETON_FACTORY = 0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7;
    address internal constant OFFICIAL_IDENTITY = 0x8004A818BFB912233c491871b3d84c89A494BD9e;
    address internal constant OFFICIAL_REPUTATION = 0x8004B663056A597Dffe9eCcC1965A193B7388713;
    /// @dev The official v2.0.0 implementations, made by the SAFE singleton factory with these salts.
    address internal constant IDENTITY_IMPL = 0x7274e874CA62410a93Bd8bf61c69d8045E399c02;
    address internal constant REPUTATION_IMPL = 0x16e0FA7f7C56B9a767E34B192B51f921BE31dA34;
    bytes32 internal constant IDENTITY_IMPL_SALT = bytes32(uint256(5));
    bytes32 internal constant REPUTATION_IMPL_SALT = bytes32(uint256(6));
    string internal constant REGISTRY_VERSION = "2.0.0";

    struct Registries {
        address identity;
        address reputation;
        /// @dev True when these are the official registries, false when deployed by this script.
        bool official;
    }

    /// @dev Whether the pair is a working v2.0.0 Identity and Reputation registry, the Reputation one bound to it.
    function _usable(address identity, address reputation) internal view returns (bool) {
        if (identity.code.length == 0 || reputation.code.length == 0) return false;
        if (!_isVersion(identity) || !_isVersion(reputation)) return false;
        (bool ok, bytes memory ret) = reputation.staticcall(abi.encodeWithSignature("getIdentityRegistry()"));
        return ok && ret.length == 32 && abi.decode(ret, (address)) == identity;
    }

    function _isVersion(address registry) private view returns (bool) {
        try IERC8004Versioned(registry).getVersion() returns (string memory version) {
            return keccak256(bytes(version)) == keccak256(bytes(REGISTRY_VERSION));
        } catch {
            return false;
        }
    }

    /// @dev Fills `r`: the recorded pair when it still works, else the official one when it works, else a new pair
    /// owned by `deployer` (the account that sends these transactions).
    function _deployERC8004(Registries memory r, address deployer) internal {
        if (r.identity != address(0) && _usable(r.identity, r.reputation)) return;
        if (_usable(OFFICIAL_IDENTITY, OFFICIAL_REPUTATION)) {
            (r.identity, r.reputation, r.official) = (OFFICIAL_IDENTITY, OFFICIAL_REPUTATION, true);
            return;
        }
        _ensureImplementation(IDENTITY_IMPL, IDENTITY_IMPL_SALT, "IdentityRegistryUpgradeable");
        _ensureImplementation(REPUTATION_IMPL, REPUTATION_IMPL_SALT, "ReputationRegistryUpgradeable");

        ERC8004Bootstrap bootstrap = new ERC8004Bootstrap();
        address identity =
            address(new ERC8004Proxy(address(bootstrap), abi.encodeCall(ERC8004Bootstrap.initialize, (address(0)))));
        address reputation =
            address(new ERC8004Proxy(address(bootstrap), abi.encodeCall(ERC8004Bootstrap.initialize, (identity))));
        require(ERC8004Bootstrap(identity).owner() == deployer, "ERC8004Steps: proxy owner is not the deployer");

        IERC8004Upgradeable(identity).upgradeToAndCall(IDENTITY_IMPL, abi.encodeWithSignature("initialize()"));
        IERC8004Upgradeable(reputation)
            .upgradeToAndCall(REPUTATION_IMPL, abi.encodeWithSignature("initialize(address)", identity));
        require(_usable(identity, reputation), "ERC8004Steps: registries not usable after upgrade");
        (r.identity, r.reputation, r.official) = (identity, reputation, false);
    }

    /// @dev Deploys the official implementation from its creation code (script/erc8004/<name>.initcode.hex, as verified
    /// on Sourcify for Ethereum Sepolia) unless it is already on this chain.
    function _ensureImplementation(address expected, bytes32 salt, string memory name) private {
        if (expected.code.length > 0) return;
        require(SAFE_SINGLETON_FACTORY.code.length > 0, "ERC8004Steps: no SAFE singleton factory on this chain");
        string memory path = string.concat(vm.projectRoot(), "/script/erc8004/", name, ".initcode.hex");
        bytes memory initCode = vm.parseBytes(vm.readFile(path));
        address predicted = address(
            uint160(
                uint256(keccak256(abi.encodePacked(bytes1(0xff), SAFE_SINGLETON_FACTORY, salt, keccak256(initCode))))
            )
        );
        require(predicted == expected, "ERC8004Steps: creation code is not the official one");
        (bool ok,) = SAFE_SINGLETON_FACTORY.call(abi.encodePacked(salt, initCode));
        require(ok && expected.code.length > 0, "ERC8004Steps: implementation deploy failed");
    }

    function _erc8004Path() internal view returns (string memory) {
        return string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), "-erc8004.json");
    }

    function _loadERC8004() internal view returns (Registries memory r) {
        string memory path = _erc8004Path();
        if (!vm.isFile(path)) return r;
        string memory json = vm.readFile(path);
        r.identity = _recorded(json, "identity");
        r.reputation = _recorded(json, "reputation");
        r.official = vm.keyExistsJson(json, ".official") && vm.parseJsonBool(json, ".official");
    }

    function _saveERC8004(Registries memory r) internal {
        string memory key = "erc8004";
        vm.serializeUint(key, "chainId", block.chainid);
        vm.serializeAddress(key, "identity", r.identity);
        vm.serializeAddress(key, "reputation", r.reputation);
        vm.serializeString(key, "version", REGISTRY_VERSION);
        string memory json = vm.serializeBool(key, "official", r.official);
        vm.writeJson(json, _erc8004Path());
    }
}
