//! Familiar vault: an AI agent manages an Orca Whirlpool position and the vault's idle SOL within limits the owner
//! sets per job (LP range, rebalance, hedge, LST), and funds only ever leave to the owner.
//!
//! - The owner deposits, withdraws (only to accounts the owner owns) and acts without limits.
//! - The agent key pays fees and acts alone only within each job's tier: a share of the vault's value and a cooldown,
//!   with the range width fixed. Past a limit the program refuses with a named error (`OverTierLimit`,
//!   `CooldownActive`, `WidthNeedsOwner`, ...), and the owner signs instead.
//! - The vault calls only Orca Whirlpool and SPL Stake Pool (`ProgramNotAllowed`).
//! - Every agent action carries the executor's off-chain reference price (CoinGecko); a stale one is refused
//!   (`StaleReference`), and the pool price must agree with it.

pub mod constants;
pub mod cpi;
pub mod error;
pub mod instructions;
pub mod limits;
pub mod math;
pub mod state;
pub mod valuation;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("9bA449bDoGxDN1AV4H9bRXmvtoAAAStYtjwK3CdnQG8y");

#[program]
pub mod familiar_vault {
    use super::*;

    /// Owner: creates the vault for one Orca pool, with the agent's key and each job's cap and cooldowns. Every
    /// tier starts at 0.
    pub fn create_vault(ctx: Context<CreateVault>, settings: VaultSettings) -> Result<()> {
        admin::handle_create_vault(ctx, settings)
    }

    /// Owner: picks the stake pool for idle SOL (the pool must have a SOL side).
    pub fn set_stake_pool(ctx: Context<SetStakePool>) -> Result<()> {
        admin::handle_set_stake_pool(ctx)
    }

    /// Owner: moves tokens into the vault's token A, token B or LST account.
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        admin::handle_deposit(ctx, amount)
    }

    /// Owner: moves tokens out of any vault token account to an account the owner owns, and sweeps stray lamports.
    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        admin::handle_withdraw(ctx, amount)
    }

    /// Owner: replaces the agent's key.
    pub fn set_agent(ctx: Context<OwnerSetting>, agent: Pubkey) -> Result<()> {
        admin::handle_set_agent(ctx, agent)
    }

    /// Owner: cooldowns per job and tier, and the reference price's age and deviation limits.
    pub fn update_limits(
        ctx: Context<OwnerSetting>,
        cooldowns: [[u32; 3]; 4],
        max_reference_age_secs: u32,
        max_reference_deviation_bps: u16,
    ) -> Result<()> {
        admin::handle_update_limits(
            ctx,
            cooldowns,
            max_reference_age_secs,
            max_reference_deviation_bps,
        )
    }

    /// Owner pauses or resumes the agent; the agent can only pause.
    pub fn set_paused(ctx: Context<AuthoritySetting>, paused: bool) -> Result<()> {
        admin::handle_set_paused(ctx, paused)
    }

    /// Agent: lowers a tier, or raises it one step up to the cap. Owner: any tier.
    pub fn set_tier(ctx: Context<AuthoritySetting>, job: Job, tier: u8) -> Result<()> {
        admin::handle_set_tier(ctx, job, tier)
    }

    /// Owner raises or lowers a cap; the agent only lowers. A lower cap pulls the tier down.
    pub fn set_cap(ctx: Context<AuthoritySetting>, job: Job, cap: u8) -> Result<()> {
        admin::handle_set_cap(ctx, job, cap)
    }

    /// Owner or agent: opens an Orca position held by the vault and adds liquidity. The agent keeps the last
    /// range's width and shifts it within the LP tier.
    #[allow(clippy::too_many_arguments)]
    pub fn open_position(
        ctx: Context<OpenPosition>,
        tick_lower: i32,
        tick_upper: i32,
        liquidity: u128,
        token_max_a: u64,
        token_max_b: u64,
        reference: Option<Reference>,
    ) -> Result<()> {
        position::handle_open_position(
            ctx,
            tick_lower,
            tick_upper,
            liquidity,
            token_max_a,
            token_max_b,
            reference,
        )
    }

    /// Owner or agent: adds liquidity to the vault's position in the same range.
    pub fn increase_liquidity(
        ctx: Context<IncreaseLiquidity>,
        liquidity: u128,
        token_max_a: u64,
        token_max_b: u64,
        reference: Option<Reference>,
    ) -> Result<()> {
        position::handle_increase_liquidity(ctx, liquidity, token_max_a, token_max_b, reference)
    }

    /// Owner or agent: takes the position's liquidity and fees into the vault and closes it.
    pub fn close_position(
        ctx: Context<ClosePosition>,
        token_min_a: u64,
        token_min_b: u64,
        reference: Option<Reference>,
    ) -> Result<()> {
        position::handle_close_position(ctx, token_min_a, token_min_b, reference)
    }

    /// Owner or agent: swaps between the vault's two tokens in its pool (exact input), for the LP move or a
    /// rebalance.
    #[allow(clippy::too_many_arguments)]
    pub fn swap(
        ctx: Context<Swap>,
        amount: u64,
        other_amount_threshold: u64,
        sqrt_price_limit: u128,
        a_to_b: bool,
        job: Job,
        reference: Option<Reference>,
    ) -> Result<()> {
        swap::handle_swap(
            ctx,
            amount,
            other_amount_threshold,
            sqrt_price_limit,
            a_to_b,
            job,
            reference,
        )
    }

    /// Owner or agent: stakes idle wSOL into the stake pool.
    pub fn stake(
        ctx: Context<Stake>,
        lamports: u64,
        min_pool_tokens: u64,
        reference: Option<Reference>,
    ) -> Result<()> {
        stake::handle_stake(ctx, lamports, min_pool_tokens, reference)
    }

    /// Owner or agent: takes SOL back out of the stake pool into the vault's wSOL.
    pub fn unstake(
        ctx: Context<Unstake>,
        pool_tokens: u64,
        min_lamports: u64,
        reference: Option<Reference>,
    ) -> Result<()> {
        stake::handle_unstake(ctx, pool_tokens, min_lamports, reference)
    }
}
