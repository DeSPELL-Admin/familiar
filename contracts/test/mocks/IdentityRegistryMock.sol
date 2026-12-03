// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Test stand-in for the ERC-8004 v2.0.0 Identity registry, for local chains that have none: the same
/// `register(string)`, `Registered` event, ids from 0 and ERC-721 `balanceOf` / `ownerOf`. The server's executor
/// (DES-826) registers agent wallets against it in its anvil test.
contract IdentityRegistryMock {
    event Registered(uint256 indexed agentId, string agentURI, address indexed owner);

    uint256 public nextId;
    mapping(uint256 agentId => address owner) public ownerOf;
    mapping(address owner => uint256 count) public balanceOf;
    mapping(uint256 agentId => string uri) public tokenURI;

    function register(string calldata agentURI) external returns (uint256 agentId) {
        agentId = nextId++;
        ownerOf[agentId] = msg.sender;
        balanceOf[msg.sender]++;
        tokenURI[agentId] = agentURI;
        emit Registered(agentId, agentURI, msg.sender);
    }
}
