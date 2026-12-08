//! A same-pool swap between the vault's two tokens, for one of two jobs:
//! - `Job::Lp`: the swap inside a range move, once, after `close_position` and before `open_position`.
//! - `Job::Rebalance`: bringing the token ratio back to target.
//!
//! The agent's swap may use at most the job's tier share of the vault's value (input valued at the pool price, which
//! must agree with the reference), and its price limit is held inside the reference band.

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

use crate::constants::*;
use crate::cpi::{stake_pool, whirlpool};
use crate::error::FamiliarError;
use crate::limits;
use crate::math;
use crate::state::*;
use crate::valuation::{self, Valuation};

#[derive(Accounts)]
pub struct Swap<'info> {
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.whirlpool.as_ref()],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: the vault's pool.
    #[account(mut, address = vault.whirlpool @ FamiliarError::WrongPool)]
    pub whirlpool: UncheckedAccount<'info>,
    #[account(mut, address = vault.token_a @ FamiliarError::WrongTokenAccount)]
    pub vault_token_a: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = vault.token_b @ FamiliarError::WrongTokenAccount)]
    pub vault_token_b: Box<Account<'info, TokenAccount>>,
    /// CHECK: Orca checks it against the pool.
    #[account(mut)]
    pub token_vault_a: UncheckedAccount<'info>,
    /// CHECK: Orca checks it against the pool.
    #[account(mut)]
    pub token_vault_b: UncheckedAccount<'info>,
    /// CHECK: Orca checks the tick arrays.
    #[account(mut)]
    pub tick_array_0: UncheckedAccount<'info>,
    /// CHECK: as above.
    #[account(mut)]
    pub tick_array_1: UncheckedAccount<'info>,
    /// CHECK: as above.
    #[account(mut)]
    pub tick_array_2: UncheckedAccount<'info>,
    /// CHECK: the pool's oracle PDA; Orca checks it.
    #[account(mut)]
    pub oracle: UncheckedAccount<'info>,
    /// CHECK: must be the allowlisted Orca Whirlpool program.
    #[account(constraint = whirlpool_program.key() == vault.whirlpool_program() @ FamiliarError::ProgramNotAllowed)]
    pub whirlpool_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    /// CHECK: optional, for valuing the vault: the vault's position (checked in the valuation).
    pub position: Option<UncheckedAccount<'info>>,
    /// Optional, for valuing the vault: its LST account, with `stake_pool`.
    #[account(address = vault.lst_account @ FamiliarError::WrongTokenAccount)]
    pub vault_lst: Option<Box<Account<'info, TokenAccount>>>,
    /// CHECK: optional, with `vault_lst`: the vault's stake pool.
    #[account(address = vault.stake_pool @ FamiliarError::WrongPool)]
    pub stake_pool: Option<UncheckedAccount<'info>>,
}

#[allow(clippy::too_many_arguments)]
pub fn handle_swap(
    mut ctx: Context<Swap>,
    amount: u64,
    other_amount_threshold: u64,
    sqrt_price_limit: u128,
    a_to_b: bool,
    job: Job,
    reference: Option<Reference>,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    let vault = &a.vault;
    let actor = vault.active_actor(a.authority.key)?;
    require!(
        matches!(job, Job::Lp | Job::Rebalance),
        FamiliarError::InvalidJob
    );
    let program_id = vault.whirlpool_program();
    let pool = whirlpool::read_pool(&a.whirlpool, &program_id)?;

    let mut limit = sqrt_price_limit;
    let mut value_in = 0u128;
    let mut vault_value = 0u128;
    if actor == Actor::Agent {
        let reference_price = limits::check_reference(
            reference,
            now,
            vault.max_reference_age_secs,
            pool.sqrt_price,
            vault.max_reference_deviation_bps,
        )?;
        let state = vault.job(job);
        limits::check_tier_and_cooldown(state, now)?;
        if job == Job::Lp && (vault.has_position() || vault.lp_swap_used) {
            return err!(FamiliarError::LpSwapOutsideMove);
        }

        // The swap may not push the pool price out of the reference band.
        let (band_lower, band_upper) =
            math::sqrt_price_band(reference_price, vault.max_reference_deviation_bps);
        limit = if a_to_b {
            if limit == 0 {
                band_lower
            } else {
                limit.max(band_lower)
            }
        } else if limit == 0 {
            band_upper
        } else {
            limit.min(band_upper)
        };

        let lst_pool = match (&a.vault_lst, &a.stake_pool) {
            (Some(_), Some(info)) => {
                Some(stake_pool::read_pool(info, &vault.stake_pool_program())?)
            }
            _ => None,
        };
        let position_info = a.position.as_ref().map(|p| p.to_account_info());
        vault_value = valuation::vault_value(
            vault,
            &pool,
            Valuation {
                idle_a: a.vault_token_a.amount,
                idle_b: a.vault_token_b.amount,
                position: position_info.as_ref(),
                lst: match (&a.vault_lst, &lst_pool) {
                    (Some(account), Some(state)) => Some((account.amount, state)),
                    _ => None,
                },
            },
        )?;
        value_in = if a_to_b {
            math::a_in_b(amount, pool.sqrt_price, true).ok_or(FamiliarError::MathOverflow)?
        } else {
            u128::from(amount)
        };
        limits::check_share(job, state.tier, value_in, vault_value)?;
    } else if limit == 0 {
        limit = if a_to_b {
            math::MIN_SQRT_PRICE_X64
        } else {
            math::MAX_SQRT_PRICE_X64
        };
    }

    let (owner, pool_key, bump) = (vault.owner, vault.whirlpool, vault.bump);
    let bump_bytes = [bump];
    let vault_seeds: [&[u8]; 4] = [VAULT_SEED, owner.as_ref(), pool_key.as_ref(), &bump_bytes];
    let program = a.whirlpool_program.to_account_info();
    let vault_info = a.vault.to_account_info();
    let token_a = a.vault_token_a.to_account_info();
    let token_b = a.vault_token_b.to_account_info();
    let token_program = a.token_program.to_account_info();
    let (before_a, before_b) = (a.vault_token_a.amount, a.vault_token_b.amount);

    whirlpool::swap(
        whirlpool::SwapAccounts {
            program: &program,
            token_program: &token_program,
            token_authority: &vault_info,
            whirlpool: &a.whirlpool,
            token_owner_account_a: &token_a,
            token_vault_a: &a.token_vault_a,
            token_owner_account_b: &token_b,
            token_vault_b: &a.token_vault_b,
            tick_array_0: &a.tick_array_0,
            tick_array_1: &a.tick_array_1,
            tick_array_2: &a.tick_array_2,
            oracle: &a.oracle,
        },
        amount,
        other_amount_threshold,
        limit,
        a_to_b,
        &[&vault_seeds],
    )?;

    let a = &mut ctx.accounts;
    a.vault_token_a.reload()?;
    a.vault_token_b.reload()?;
    let (after_a, after_b) = (a.vault_token_a.amount, a.vault_token_b.amount);
    let (amount_in, amount_out) = if a_to_b {
        (
            before_a.saturating_sub(after_a),
            after_b.saturating_sub(before_b),
        )
    } else {
        (
            before_b.saturating_sub(after_b),
            after_a.saturating_sub(before_a),
        )
    };

    let vault = &mut a.vault;
    match job {
        // The move's cooldown starts when the new position opens.
        Job::Lp => vault.lp_swap_used = true,
        _ => vault.job_mut(job).last_action_at = now,
    }

    emit!(Swapped {
        vault: vault.key(),
        job,
        a_to_b,
        amount_in,
        amount_out,
        value_in,
        vault_value,
        by: actor,
    });
    Ok(())
}
