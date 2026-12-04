// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {console2} from "forge-std/console2.sol";
import {SpikeBase} from "./base/SpikeBase.sol";

/// @notice HIP-583 check: send 0.1 HBAR from the deployer (an ECDSA key, like MetaMask) to a fresh EVM address
/// that has no Hedera account. Hedera should create a hollow account for it ("lazy create").
/// Hedera charges the new account's creation fee as gas, so the gas depends on the HBAR price and the gas price:
/// the relay estimated 697,280 gas on 2026-12-04 (176 tinybar/gas, HBAR ~0.0506 USD). The first try with a
/// 401,616 gas limit failed with INSUFFICIENT_GAS and created nothing. Forge simulates a plain transfer (22,312 gas),
/// so size --gas-estimate-multiplier from the relay's estimate (`cast estimate --from <deployer> --value 0.1ether
/// <address>`) plus a margin, e.g. 3600 for ~800k.
///
///   forge script script/Hip583.s.sol --rpc-url hedera_testnet --broadcast --slow --legacy --gas-estimate-multiplier 3600
///   curl https://testnet.mirrornode.hedera.com/api/v1/accounts/<printed address>
contract Hip583 is SpikeBase {
    /// @dev The JSON-RPC relay uses 18-decimal "weibars": 0.1 ether here is 0.1 HBAR.
    uint256 internal constant AMOUNT = 0.1 ether;

    function run() external returns (address fresh) {
        fresh = vm.envOr("HIP583_TO", address(uint160(uint256(keccak256("familiar-des-818-hip583-probe")))));
        require(fresh.code.length == 0, "Hip583: target is a contract");
        vm.startBroadcast(_deployerKey());
        (bool ok,) = payable(fresh).call{value: AMOUNT}("");
        vm.stopBroadcast();
        require(ok, "Hip583: transfer failed");
        console2.log("sent 0.1 HBAR to", fresh);
    }
}
