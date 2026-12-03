// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

/// @title ERC8004Bootstrap
/// @notice The placeholder implementation our ERC-8004 registry proxies start on, so the deployer owns them and can
/// upgrade them to the reference v2.0.0 implementations.
/// @dev Same as `HardhatMinimalUUPS` in erc-8004/erc-8004-contracts (MIT, commit 38e98d3): the reference
/// `initialize` functions are `reinitializer(2) onlyOwner`, so a proxy must first be initialized (version 1) with an
/// owner by a placeholder like this one. The official `MinimalUUPS` hardcodes the official owner, so we cannot use it.
/// Used on chains where the official registries are not usable (Unichain Sepolia, DES-831).
contract ERC8004Bootstrap is OwnableUpgradeable, UUPSUpgradeable {
    /// @dev Identity registry address at slot 0, where the reference Reputation implementation keeps it.
    address private _identityRegistry;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address identityRegistry_) public initializer {
        __Ownable_init(msg.sender);
        __UUPSUpgradeable_init();
        _identityRegistry = identityRegistry_;
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}

    function getVersion() external pure returns (string memory) {
        return "0.0.1";
    }
}

/// @notice OpenZeppelin's ERC1967Proxy, re-exported so deploy scripts can create it.
contract ERC8004Proxy is ERC1967Proxy {
    constructor(address implementation, bytes memory data) ERC1967Proxy(implementation, data) {}
}
