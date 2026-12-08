#!/usr/bin/env bash
# Starts a local Solana test validator with the Orca Whirlpool and SPL Stake Pool programs cloned from devnet.
# Ports default to this package's slot and can be overridden so several worktrees can run side by side:
#   SOL_RPC_PORT (8921, websocket = +1), SOL_FAUCET_PORT (9921), SOL_GOSSIP_PORT (8021), SOL_DYNAMIC_PORTS (8200-8230).
# Pass --reset to start from an empty ledger (wipes the local deployment record kept in the ledger folder).
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
ledger="${SOL_LEDGER:-$here/test-ledger}"
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"

# Programs cloned from devnet (same addresses as on devnet and mainnet).
WHIRLPOOL_PROGRAM=whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc
SPL_STAKE_POOL_PROGRAM=SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy
# Orca's devnet WhirlpoolsConfig and its tick-spacing-64 fee tier, so pools are made exactly as on devnet.
# (initialize_config is admin-only on the Orca program, so we cannot make our own config.)
ORCA_DEVNET_CONFIG=FcrweFY1G9HJAHG5inkGB6pKg1HZ6x9UC2WioAfWrGkR
ORCA_DEVNET_FEE_TIER_64=nhg1SS1hNFnJKZrJ9FBf3L6SxTjwEnkehN7dmAbg25t

# Any argument may be --reset (pnpm passes a leading "--" through). No empty-array expansion: macOS bash 3.2
# treats "${a[@]}" of an empty array as unbound under set -u.
args=(--ledger "$ledger")
for arg in "$@"; do
  if [[ "$arg" == "--reset" ]]; then args+=(--reset); fi
done

exec solana-test-validator "${args[@]}" \
  --rpc-port "${SOL_RPC_PORT:-8921}" \
  --faucet-port "${SOL_FAUCET_PORT:-9921}" \
  --gossip-port "${SOL_GOSSIP_PORT:-8021}" \
  --dynamic-port-range "${SOL_DYNAMIC_PORTS:-8200-8230}" \
  --url "${SOL_CLONE_URL:-https://api.devnet.solana.com}" \
  --clone-upgradeable-program "$WHIRLPOOL_PROGRAM" \
  --clone-upgradeable-program "$SPL_STAKE_POOL_PROGRAM" \
  --clone "$ORCA_DEVNET_CONFIG" \
  --clone "$ORCA_DEVNET_FEE_TIER_64" \
  --quiet
