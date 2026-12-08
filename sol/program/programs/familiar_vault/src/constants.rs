use anchor_lang::prelude::*;

/// Vault PDA: `["vault", owner, whirlpool]`. One vault per owner and pool.
pub const VAULT_SEED: &[u8] = b"vault";
/// System-owned PDA that briefly holds native SOL on its way into or out of the stake pool: `["sol", vault]`.
pub const SOL_SEED: &[u8] = b"sol";
/// Short-lived wSOL token account used to unwrap part of the vault's wSOL: `["stage", vault]`.
pub const STAGE_SEED: &[u8] = b"stage";

/// The only programs the vault calls besides SPL Token, the System program and the ATA program.
pub const WHIRLPOOL_PROGRAM_ID: Pubkey = pubkey!("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
pub const STAKE_POOL_PROGRAM_ID: Pubkey = pubkey!("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy");
pub const NATIVE_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");
pub const STAKE_PROGRAM_ID: Pubkey = pubkey!("Stake11111111111111111111111111111111111111");

pub const BPS: u64 = 10_000;
pub const MAX_TIER: u8 = 3;

/// Share of the vault's value a job may use alone, by tier 0..3, in basis points.
/// LP: the swap that rebalances the vault into a new range. Rebalance: a swap that fixes the token ratio.
/// Hedge is paper only: its tier is recorded here but the program sends no hedge order.
/// LST: SOL staked into (or taken out of) the stake pool.
pub const LP_SHARE_BPS: [u16; 4] = [0, 1_000, 2_500, 5_000];
pub const REBALANCE_SHARE_BPS: [u16; 4] = [0, 1_000, 2_500, 5_000];
pub const HEDGE_SHARE_BPS: [u16; 4] = [0, 2_500, 5_000, 7_500];
pub const LST_SHARE_BPS: [u16; 4] = [0, 500, 1_000, 2_000];

/// How far the agent may shift the range per move, as a multiple of the range width, by LP tier 0..3.
pub const LP_SHIFT_MULTIPLE: [u8; 4] = [0, 1, 2, 4];

/// Upper bounds on the owner's settings.
pub const MAX_COOLDOWN_SECS: u32 = 7 * 24 * 60 * 60;
pub const MAX_REFERENCE_AGE_SECS: u32 = 60 * 60;
pub const MAX_REFERENCE_DEVIATION_BPS: u16 = 5_000;
/// A reference timestamp may run ahead of the cluster clock by this much (clock skew), no more.
pub const MAX_REFERENCE_CLOCK_SKEW_SECS: i64 = 60;

/// Size of an SPL token account.
pub const TOKEN_ACCOUNT_LEN: u64 = 165;
