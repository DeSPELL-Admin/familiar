//! Idle SOL into the stake pool and back (`Job::Lst`).
//!
//! The vault keeps SOL as wSOL in its token account; the stake pool takes and pays native lamports from a system
//! account. So `stake` unwraps through a short-lived token account into the vault's SOL account (a data-less PDA)
//! and deposits from there; `unstake` withdraws into that SOL account and wraps the lamports back. The SOL account
//! is empty again at the end of both.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{self, Token, TokenAccount};

use crate::constants::*;
use crate::cpi::stake_pool::{self, StakePoolState};
use crate::cpi::whirlpool::{self, PoolState};
use crate::error::FamiliarError;
use crate::limits;
use crate::state::*;
use crate::valuation::{self, Valuation};

pub const STAKE_HISTORY_ID: Pubkey = pubkey!("SysvarStakeHistory1111111111111111111111111");
pub const CLOCK_ID: Pubkey = pubkey!("SysvarC1ock11111111111111111111111111111111");

/// Agent checks shared by stake and unstake: reference, LST tier and cooldown, and `lamports` within the LST share.
#[allow(clippy::too_many_arguments)]
fn check_agent(
    vault: &Vault,
    pool: &PoolState,
    lst_pool: &StakePoolState,
    reference: Option<Reference>,
    now: i64,
    lamports: u64,
    idle: (u64, u64),
    lst_amount: u64,
    position: Option<&AccountInfo>,
) -> Result<()> {
    limits::check_reference(
        reference,
        now,
        vault.max_reference_age_secs,
        pool.sqrt_price,
        vault.max_reference_deviation_bps,
    )?;
    let state = vault.job(Job::Lst);
    limits::check_tier_and_cooldown(state, now)?;
    let vault_value = valuation::vault_value(
        vault,
        pool,
        Valuation {
            idle_a: idle.0,
            idle_b: idle.1,
            position,
            lst: Some((lst_amount, lst_pool)),
        },
    )?;
    let value = valuation::sol_value(vault, pool, lamports)?;
    limits::check_share(Job::Lst, state.tier, value, vault_value)
}

// ------------------------------------------------------------------------------------------------ stake

#[derive(Accounts)]
pub struct Stake<'info> {
    /// The owner or the agent. Lends the temporary account's rent and gets it back in the same instruction.
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.whirlpool.as_ref()],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: the vault's pool, read for the price.
    #[account(address = vault.whirlpool @ FamiliarError::WrongPool)]
    pub whirlpool: UncheckedAccount<'info>,
    #[account(mut, address = vault.token_a @ FamiliarError::WrongTokenAccount)]
    pub vault_token_a: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = vault.token_b @ FamiliarError::WrongTokenAccount)]
    pub vault_token_b: Box<Account<'info, TokenAccount>>,
    /// CHECK: temporary wSOL account at `["stage", vault]`, created and closed here.
    #[account(mut, seeds = [STAGE_SEED, vault.key().as_ref()], bump)]
    pub stage: UncheckedAccount<'info>,
    #[account(mut, seeds = [SOL_SEED, vault.key().as_ref()], bump = vault.sol_bump)]
    pub sol_vault: SystemAccount<'info>,
    /// CHECK: the native mint.
    #[account(address = NATIVE_MINT)]
    pub native_mint: UncheckedAccount<'info>,
    /// CHECK: the vault's stake pool.
    #[account(mut, address = vault.stake_pool @ FamiliarError::StakePoolNotSet)]
    pub stake_pool: UncheckedAccount<'info>,
    /// CHECK: the stake pool's withdraw authority; the stake pool program checks it.
    pub stake_pool_withdraw_authority: UncheckedAccount<'info>,
    /// CHECK: the stake pool's reserve; the stake pool program checks it.
    #[account(mut)]
    pub reserve_stake: UncheckedAccount<'info>,
    /// CHECK: the stake pool's fee account; the stake pool program checks it.
    #[account(mut)]
    pub manager_fee_account: UncheckedAccount<'info>,
    /// CHECK: the LST mint.
    #[account(mut, address = vault.lst_mint @ FamiliarError::StakePoolNotSet)]
    pub pool_mint: UncheckedAccount<'info>,
    /// The vault's LST account; it also takes the referral fee.
    #[account(mut, address = vault.lst_account @ FamiliarError::StakePoolNotSet)]
    pub vault_lst: Box<Account<'info, TokenAccount>>,
    /// CHECK: must be the allowlisted SPL Stake Pool program.
    #[account(constraint = stake_pool_program.key() == vault.stake_pool_program() @ FamiliarError::ProgramNotAllowed)]
    pub stake_pool_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    /// CHECK: optional, for valuing the vault: the vault's position.
    pub position: Option<UncheckedAccount<'info>>,
}

pub fn handle_stake(
    mut ctx: Context<Stake>,
    lamports: u64,
    min_pool_tokens: u64,
    reference: Option<Reference>,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    let vault = &a.vault;
    let actor = vault.active_actor(a.authority.key)?;
    require!(vault.has_stake_pool(), FamiliarError::StakePoolNotSet);
    let sol_is_a = vault.sol_is_a().ok_or(FamiliarError::NotSolPool)?;
    let pool = whirlpool::read_pool(&a.whirlpool, &vault.whirlpool_program())?;
    let lst_pool = stake_pool::read_pool(&a.stake_pool, &vault.stake_pool_program())?;

    if actor == Actor::Agent {
        let position_info = a.position.as_ref().map(|p| p.to_account_info());
        check_agent(
            vault,
            &pool,
            &lst_pool,
            reference,
            now,
            lamports,
            (a.vault_token_a.amount, a.vault_token_b.amount),
            a.vault_lst.amount,
            position_info.as_ref(),
        )?;
    }

    let vault_key = vault.key();
    let (owner, pool_key, bump, sol_bump) =
        (vault.owner, vault.whirlpool, vault.bump, vault.sol_bump);
    let bump_bytes = [bump];
    let vault_seeds: [&[u8]; 4] = [VAULT_SEED, owner.as_ref(), pool_key.as_ref(), &bump_bytes];
    let stage_bump = [ctx.bumps.stage];
    let stage_seeds: [&[u8]; 3] = [STAGE_SEED, vault_key.as_ref(), &stage_bump];
    let sol_bump_bytes = [sol_bump];
    let sol_seeds: [&[u8]; 3] = [SOL_SEED, vault_key.as_ref(), &sol_bump_bytes];

    let wsol = if sol_is_a {
        a.vault_token_a.to_account_info()
    } else {
        a.vault_token_b.to_account_info()
    };
    let stage = a.stage.to_account_info();
    let sol_vault = a.sol_vault.to_account_info();
    let authority = a.authority.to_account_info();
    let vault_info = a.vault.to_account_info();
    let lst_before = a.vault_lst.amount;

    // 1. A temporary wSOL account owned by the vault, its rent lent by the authority.
    let rent = Rent::get()?.minimum_balance(TOKEN_ACCOUNT_LEN as usize);
    let prefunded = stage.lamports();
    system_program::create_account_allow_prefund(
        CpiContext::new_with_signer(
            system_program::ID,
            system_program::CreateAccountAllowPrefund {
                from: authority.clone(),
                to: stage.clone(),
            },
            &[&stage_seeds],
        ),
        rent.saturating_sub(prefunded),
        TOKEN_ACCOUNT_LEN,
        &token::ID,
    )?;
    token::initialize_account3(CpiContext::new(
        token::ID,
        token::InitializeAccount3 {
            account: stage.clone(),
            mint: a.native_mint.to_account_info(),
            authority: vault_info.clone(),
        },
    ))?;
    // 2. Move the wSOL there and close it into the SOL account: `lamports` plus the rent arrive as native SOL.
    #[allow(deprecated)]
    token::transfer(
        CpiContext::new_with_signer(
            token::ID,
            token::Transfer {
                from: wsol.clone(),
                to: stage.clone(),
                authority: vault_info.clone(),
            },
            &[&vault_seeds],
        ),
        lamports,
    )?;
    let stage_lamports = stage.lamports();
    token::close_account(CpiContext::new_with_signer(
        token::ID,
        token::CloseAccount {
            account: stage.clone(),
            destination: sol_vault.clone(),
            authority: vault_info.clone(),
        },
        &[&vault_seeds],
    ))?;

    // 3. Deposit from the SOL account into the stake pool; the LST lands in the vault's LST account.
    let program = a.stake_pool_program.to_account_info();
    let lst_account = a.vault_lst.to_account_info();
    let system = a.system_program.to_account_info();
    let token_program = a.token_program.to_account_info();
    stake_pool::deposit_sol(
        stake_pool::DepositSolAccounts {
            program: &program,
            stake_pool: &a.stake_pool,
            withdraw_authority: &a.stake_pool_withdraw_authority,
            reserve_stake: &a.reserve_stake,
            lamports_from: &sol_vault,
            pool_tokens_to: &lst_account,
            manager_fee_account: &a.manager_fee_account,
            referrer_pool_tokens: &lst_account,
            pool_mint: &a.pool_mint,
            system_program: &system,
            token_program: &token_program,
        },
        lamports,
        &[&sol_seeds],
    )?;

    // 4. Pay back the rent the authority lent (what is left of the closed account beyond `lamports`).
    let refund = stage_lamports.saturating_sub(lamports);
    if refund > 0 {
        system_program::transfer(
            CpiContext::new_with_signer(
                system_program::ID,
                system_program::Transfer {
                    from: sol_vault.clone(),
                    to: authority.clone(),
                },
                &[&sol_seeds],
            ),
            refund,
        )?;
    }

    let a = &mut ctx.accounts;
    a.vault_lst.reload()?;
    let pool_tokens = a.vault_lst.amount.saturating_sub(lst_before);
    require!(
        pool_tokens >= min_pool_tokens,
        FamiliarError::SlippageExceeded
    );

    let vault = &mut a.vault;
    vault.job_mut(Job::Lst).last_action_at = now;
    emit!(Staked {
        vault: vault_key,
        lamports,
        pool_tokens,
        by: actor
    });
    Ok(())
}

// ------------------------------------------------------------------------------------------------ unstake

#[derive(Accounts)]
pub struct Unstake<'info> {
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.whirlpool.as_ref()],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: the vault's pool, read for the price.
    #[account(address = vault.whirlpool @ FamiliarError::WrongPool)]
    pub whirlpool: UncheckedAccount<'info>,
    #[account(mut, address = vault.token_a @ FamiliarError::WrongTokenAccount)]
    pub vault_token_a: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = vault.token_b @ FamiliarError::WrongTokenAccount)]
    pub vault_token_b: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [SOL_SEED, vault.key().as_ref()], bump = vault.sol_bump)]
    pub sol_vault: SystemAccount<'info>,
    /// CHECK: the vault's stake pool.
    #[account(mut, address = vault.stake_pool @ FamiliarError::StakePoolNotSet)]
    pub stake_pool: UncheckedAccount<'info>,
    /// CHECK: the stake pool's withdraw authority; the stake pool program checks it.
    pub stake_pool_withdraw_authority: UncheckedAccount<'info>,
    /// CHECK: the stake pool's reserve; the stake pool program checks it.
    #[account(mut)]
    pub reserve_stake: UncheckedAccount<'info>,
    /// CHECK: the stake pool's fee account; the stake pool program checks it.
    #[account(mut)]
    pub manager_fee_account: UncheckedAccount<'info>,
    /// CHECK: the LST mint.
    #[account(mut, address = vault.lst_mint @ FamiliarError::StakePoolNotSet)]
    pub pool_mint: UncheckedAccount<'info>,
    #[account(mut, address = vault.lst_account @ FamiliarError::StakePoolNotSet)]
    pub vault_lst: Box<Account<'info, TokenAccount>>,
    /// CHECK: the clock sysvar.
    #[account(address = CLOCK_ID)]
    pub clock: UncheckedAccount<'info>,
    /// CHECK: the stake history sysvar.
    #[account(address = STAKE_HISTORY_ID)]
    pub stake_history: UncheckedAccount<'info>,
    /// CHECK: the native stake program.
    #[account(address = STAKE_PROGRAM_ID)]
    pub stake_program: UncheckedAccount<'info>,
    /// CHECK: must be the allowlisted SPL Stake Pool program.
    #[account(constraint = stake_pool_program.key() == vault.stake_pool_program() @ FamiliarError::ProgramNotAllowed)]
    pub stake_pool_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    /// CHECK: optional, for valuing the vault: the vault's position.
    pub position: Option<UncheckedAccount<'info>>,
}

pub fn handle_unstake(
    ctx: Context<Unstake>,
    pool_tokens: u64,
    min_lamports: u64,
    reference: Option<Reference>,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    let vault = &a.vault;
    let actor = vault.active_actor(a.authority.key)?;
    require!(vault.has_stake_pool(), FamiliarError::StakePoolNotSet);
    let sol_is_a = vault.sol_is_a().ok_or(FamiliarError::NotSolPool)?;
    let pool = whirlpool::read_pool(&a.whirlpool, &vault.whirlpool_program())?;
    let lst_pool = stake_pool::read_pool(&a.stake_pool, &vault.stake_pool_program())?;

    if actor == Actor::Agent {
        let lamports = lst_pool
            .lamports_for(pool_tokens)
            .ok_or(FamiliarError::MathOverflow)?;
        let position_info = a.position.as_ref().map(|p| p.to_account_info());
        check_agent(
            vault,
            &pool,
            &lst_pool,
            reference,
            now,
            lamports,
            (a.vault_token_a.amount, a.vault_token_b.amount),
            a.vault_lst.amount,
            position_info.as_ref(),
        )?;
    }

    let vault_key = vault.key();
    let (owner, pool_key, bump, sol_bump) =
        (vault.owner, vault.whirlpool, vault.bump, vault.sol_bump);
    let bump_bytes = [bump];
    let vault_seeds: [&[u8]; 4] = [VAULT_SEED, owner.as_ref(), pool_key.as_ref(), &bump_bytes];
    let sol_bump_bytes = [sol_bump];
    let sol_seeds: [&[u8]; 3] = [SOL_SEED, vault_key.as_ref(), &sol_bump_bytes];

    let program = a.stake_pool_program.to_account_info();
    let vault_info = a.vault.to_account_info();
    let lst_account = a.vault_lst.to_account_info();
    let sol_vault = a.sol_vault.to_account_info();
    let clock = a.clock.to_account_info();
    let stake_history = a.stake_history.to_account_info();
    let stake_program = a.stake_program.to_account_info();
    let token_program = a.token_program.to_account_info();
    let wsol = if sol_is_a {
        a.vault_token_a.to_account_info()
    } else {
        a.vault_token_b.to_account_info()
    };
    let sol_before = sol_vault.lamports();

    stake_pool::withdraw_sol(
        stake_pool::WithdrawSolAccounts {
            program: &program,
            stake_pool: &a.stake_pool,
            withdraw_authority: &a.stake_pool_withdraw_authority,
            user_transfer_authority: &vault_info,
            pool_tokens_from: &lst_account,
            reserve_stake: &a.reserve_stake,
            lamports_to: &sol_vault,
            manager_fee_account: &a.manager_fee_account,
            pool_mint: &a.pool_mint,
            clock: &clock,
            stake_history: &stake_history,
            stake_program: &stake_program,
            token_program: &token_program,
        },
        pool_tokens,
        &[&vault_seeds],
    )?;

    let received = sol_vault.lamports().saturating_sub(sol_before);
    require!(received >= min_lamports, FamiliarError::SlippageExceeded);

    // Wrap what came back into the vault's wSOL account.
    if received > 0 {
        system_program::transfer(
            CpiContext::new_with_signer(
                system_program::ID,
                system_program::Transfer {
                    from: sol_vault.clone(),
                    to: wsol.clone(),
                },
                &[&sol_seeds],
            ),
            received,
        )?;
        token::sync_native(CpiContext::new(
            token::ID,
            token::SyncNative {
                account: wsol.clone(),
            },
        ))?;
    }

    let vault = &mut ctx.accounts.vault;
    vault.job_mut(Job::Lst).last_action_at = now;
    emit!(Unstaked {
        vault: vault_key,
        pool_tokens,
        lamports: received,
        by: actor
    });
    Ok(())
}
