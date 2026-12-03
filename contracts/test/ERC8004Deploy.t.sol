// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {ERC8004Steps} from "../script/base/ERC8004Steps.sol";

/// @dev Exposes the script steps so the tests run exactly the path the script broadcasts.
contract ERC8004Harness is ERC8004Steps {
    function deploy(Registries memory r) external returns (Registries memory) {
        _deployERC8004(r, address(this));
        return r;
    }

    function save(Registries memory r) external {
        _saveERC8004(r);
    }

    function load() external view returns (Registries memory) {
        return _loadERC8004();
    }

    function path() external view returns (string memory) {
        return _erc8004Path();
    }
}

interface IIdentity {
    function register(string calldata agentURI) external returns (uint256 agentId);
    function ownerOf(uint256 agentId) external view returns (address);
    function getAgentWallet(uint256 agentId) external view returns (address);
    function owner() external view returns (address);
    function getVersion() external view returns (string memory);
}

interface IReputation {
    event NewFeedback(
        uint256 indexed agentId,
        address indexed clientAddress,
        uint64 feedbackIndex,
        int128 value,
        uint8 valueDecimals,
        string indexed indexedTag1,
        string tag1,
        string tag2,
        string endpoint,
        string feedbackURI,
        bytes32 feedbackHash
    );

    function giveFeedback(
        uint256 agentId,
        int128 value,
        uint8 valueDecimals,
        string calldata tag1,
        string calldata tag2,
        string calldata endpoint,
        string calldata feedbackURI,
        bytes32 feedbackHash
    ) external;
    function readFeedback(uint256 agentId, address clientAddress, uint64 feedbackIndex)
        external
        view
        returns (int128 value, uint8 valueDecimals, string memory tag1, string memory tag2, bool isRevoked);
    function getIdentityRegistry() external view returns (address);
    function owner() external view returns (address);
}

/// @dev Stands in for a live official registry: answers the two calls `_usable` makes.
contract LiveRegistryStub {
    address internal immutable IDENTITY;

    constructor(address identity) {
        IDENTITY = identity;
    }

    function getVersion() external pure returns (string memory) {
        return "2.0.0";
    }

    function getIdentityRegistry() external view returns (address) {
        return IDENTITY;
    }
}

/// @dev Stands in for the official proxies on Unichain Sepolia, still on the `MinimalUUPS` placeholder.
contract PlaceholderStub {
    function getVersion() external pure returns (string memory) {
        return "0.0.1";
    }
}

contract ERC8004DeployTest is Test {
    /// @dev Runtime code of the SAFE singleton factory (the same as the CREATE2 deployer proxy), as on Unichain Sepolia.
    bytes internal constant SAFE_FACTORY_CODE =
        hex"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";
    address internal constant SAFE_FACTORY = 0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7;
    address internal constant OFFICIAL_IDENTITY = 0x8004A818BFB912233c491871b3d84c89A494BD9e;
    address internal constant OFFICIAL_REPUTATION = 0x8004B663056A597Dffe9eCcC1965A193B7388713;
    address internal constant IDENTITY_IMPL = 0x7274e874CA62410a93Bd8bf61c69d8045E399c02;
    address internal constant REPUTATION_IMPL = 0x16e0FA7f7C56B9a767E34B192B51f921BE31dA34;

    ERC8004Harness internal steps;

    function setUp() public {
        vm.etch(SAFE_FACTORY, SAFE_FACTORY_CODE);
        steps = new ERC8004Harness();
    }

    function test_deploysReferenceRegistriesWhereOfficialOnesAreMissing() public {
        ERC8004Steps.Registries memory r;
        r = steps.deploy(r);
        assertFalse(r.official);
        // The official creation code through the factory lands at the official implementation addresses.
        assertGt(IDENTITY_IMPL.code.length, 0, "identity implementation");
        assertGt(REPUTATION_IMPL.code.length, 0, "reputation implementation");
        assertEq(
            vm.load(r.identity, 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc),
            bytes32(uint256(uint160(IDENTITY_IMPL)))
        );
        assertEq(IIdentity(r.identity).getVersion(), "2.0.0");
        assertEq(IReputation(r.reputation).getIdentityRegistry(), r.identity);
        assertEq(IIdentity(r.identity).owner(), address(steps), "the deployer owns the proxies");
        assertEq(IReputation(r.reputation).owner(), address(steps));
    }

    function test_agentWalletRegistersAndScorerLeavesFeedback() public {
        ERC8004Steps.Registries memory r;
        r = steps.deploy(r);
        address agentWallet = makeAddr("agentWallet");
        address scorer = makeAddr("scorer");
        address vault = makeAddr("vault");

        vm.prank(agentWallet);
        uint256 agentId = IIdentity(r.identity).register("data:application/json;base64,e30=");
        assertEq(agentId, 0, "ids start at 0");
        assertEq(IIdentity(r.identity).ownerOf(agentId), agentWallet);
        assertEq(IIdentity(r.identity).getAgentWallet(agentId), agentWallet);

        string memory uri = "https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11718992/messages/33";
        bytes32 snapshotHash = keccak256("snapshot");
        vm.expectEmit(true, true, true, true, r.reputation);
        emit IReputation.NewFeedback(
            agentId, scorer, 1, 8_700, 2, "Lumen", "Lumen", vm.toString(vault), "", uri, snapshotHash
        );
        vm.prank(scorer);
        IReputation(r.reputation).giveFeedback(agentId, 8_700, 2, "Lumen", vm.toString(vault), "", uri, snapshotHash);
        (int128 value, uint8 decimals, string memory tag1, string memory tag2, bool revoked) =
            IReputation(r.reputation).readFeedback(agentId, scorer, 1);
        assertEq(value, 8_700);
        assertEq(decimals, 2);
        assertEq(tag1, "Lumen");
        assertEq(tag2, vm.toString(vault));
        assertFalse(revoked);

        // The identity's owner cannot score its own agent, which is why the scorer is another wallet.
        vm.prank(agentWallet);
        vm.expectRevert(bytes("Self-feedback not allowed"));
        IReputation(r.reputation).giveFeedback(agentId, 1, 0, "Kit", "", "", "", bytes32(0));
    }

    function test_rerunKeepsTheRecordedPair() public {
        ERC8004Steps.Registries memory first;
        first = steps.deploy(first);
        steps.save(first);
        ERC8004Steps.Registries memory again = steps.load();
        assertEq(again.identity, first.identity);
        assertEq(again.reputation, first.reputation);
        assertFalse(again.official);
        again = steps.deploy(again);
        assertEq(again.identity, first.identity, "recorded pair kept");
        assertEq(again.reputation, first.reputation);
        vm.removeFile(steps.path());
    }

    function test_usesTheOfficialRegistriesWhenTheyWork() public {
        vm.etch(OFFICIAL_IDENTITY, address(new LiveRegistryStub(address(0))).code);
        vm.etch(OFFICIAL_REPUTATION, address(new LiveRegistryStub(OFFICIAL_IDENTITY)).code);
        ERC8004Steps.Registries memory r;
        r = steps.deploy(r);
        assertTrue(r.official);
        assertEq(r.identity, OFFICIAL_IDENTITY);
        assertEq(r.reputation, OFFICIAL_REPUTATION);
        assertEq(REPUTATION_IMPL.code.length, 0, "nothing deployed");
    }

    function test_officialPlaceholderIsNotUsable() public {
        // Unichain Sepolia today: the official proxies answer getVersion() with the placeholder's 0.0.1.
        vm.etch(OFFICIAL_IDENTITY, address(new PlaceholderStub()).code);
        vm.etch(OFFICIAL_REPUTATION, address(new PlaceholderStub()).code);
        ERC8004Steps.Registries memory r;
        r = steps.deploy(r);
        assertFalse(r.official);
        assertTrue(r.identity != OFFICIAL_IDENTITY && r.reputation != OFFICIAL_REPUTATION);
        assertEq(IIdentity(r.identity).getVersion(), "2.0.0");
    }
}
