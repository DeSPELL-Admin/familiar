//! The vault's Orca position: open (with liquidity), add liquidity, close. A range move is `close_position`, then an
//! optional `swap` with `Job::Lp`, then `open_position` at the new ticks, usually in one transaction.
//!
//! The position NFT always sits in the vault's associated token account, so only the vault can change the position.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Token, TokenAccount};

use crate::constants::*;
use crate::cpi::whirlpool;
use crate::error::FamiliarError;
use crate::limits;
use crate::state::*;
use crate::valuation::{self, Valuation};

// ------------------------------------------------------------------------------------------------ open_position

#[derive(Accounts)]
pub struct OpenPosition<'info> {
    /// The owner or the agent. Pays the position's rent and gets it back when the position closes.
    #[account(mut)]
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
    /// CHECK: Orca creates it at `["position", position_mint]` (checked in the handler).
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// A fresh keypair for the position NFT.
    #[account(mut)]
    pub position_mint: Signer<'info>,
    /// CHECK: the vault's associated token account for the NFT; Orca creates it and checks the address.
    #[account(mut)]
    pub position_token_account: UncheckedAccount<'info>,
    #[account(mut, address = vault.token_a @ FamiliarError::WrongTokenAccount)]
    pub vault_token_a: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = vault.token_b @ FamiliarError::WrongTokenAccount)]
    pub vault_token_b: Box<Account<'info, TokenAccount>>,
    /// CHECK: the pool's token A vault; Orca checks it against the pool.
    #[account(mut)]
    pub token_vault_a: UncheckedAccount<'info>,
    /// CHECK: the pool's token B vault; Orca checks it against the pool.
    #[account(mut)]
    pub token_vault_b: UncheckedAccount<'info>,
    /// CHECK: Orca checks the tick arrays against the pool and the ticks.
    #[account(mut)]
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: as above.
    #[account(mut)]
    pub tick_array_upper: UncheckedAccount<'info>,
    /// CHECK: must be the allowlisted Orca Whirlpool program.
    #[account(constraint = whirlpool_program.key() == vault.whirlpool_program() @ FamiliarError::ProgramNotAllowed)]
    pub whirlpool_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
    pub associated_token_program: Program<'info, AssociatedToken>,
}

#[allow(clippy::too_many_arguments)]
pub fn handle_open_position(
    mut ctx: Context<OpenPosition>,
    tick_lower: i32,
    tick_upper: i32,
    liquidity: u128,
    token_max_a: u64,
    token_max_b: u64,
    reference: Option<Reference>,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    let vault = &a.vault;
    let actor = vault.active_actor(a.authority.key)?;
    require!(!vault.has_position(), FamiliarError::PositionAlreadyOpen);
    let program_id = vault.whirlpool_program();
    let pool = whirlpool::read_pool(&a.whirlpool, &program_id)?;

    if actor == Actor::Agent {
        limits::check_reference(
            reference,
            now,
            vault.max_reference_age_secs,
            pool.sqrt_price,
            vault.max_reference_deviation_bps,
        )?;
        let lp = vault.job(Job::Lp);
        limits::check_tier_and_cooldown(lp, now)?;
        limits::check_range(
            vault.has_range,
            (vault.tick_lower, vault.tick_upper),
            (tick_lower, tick_upper),
            lp.tier,
        )?;
    }

    let (position_key, position_bump) =
        whirlpool::position_address(a.position_mint.key, &program_id);
    require_keys_eq!(a.position.key(), position_key, FamiliarError::WrongPosition);

    let (owner, pool_key, bump) = (vault.owner, vault.whirlpool, vault.bump);
    let bump_bytes = [bump];
    let vault_seeds: [&[u8]; 4] = [VAULT_SEED, owner.as_ref(), pool_key.as_ref(), &bump_bytes];

    let program = a.whirlpool_program.to_account_info();
    let funder = a.authority.to_account_info();
    let vault_info = a.vault.to_account_info();
    let token_a = a.vault_token_a.to_account_info();
    let token_b = a.vault_token_b.to_account_info();
    let token_program = a.token_program.to_account_info();
    let system_program = a.system_program.to_account_info();
    let rent = a.rent.to_account_info();
    let ata_program = a.associated_token_program.to_account_info();
    let (before_a, before_b) = (a.vault_token_a.amount, a.vault_token_b.amount);

    whirlpool::open_position(
        whirlpool::OpenPositionAccounts {
            program: &program,
            funder: &funder,
            owner: &vault_info,
            position: &a.position,
            position_mint: &a.position_mint,
            position_token_account: &a.position_token_account,
            whirlpool: &a.whirlpool,
            token_program: &token_program,
            system_program: &system_program,
            rent: &rent,
            associated_token_program: &ata_program,
        },
        position_bump,
        tick_lower,
        tick_upper,
    )?;

    if liquidity > 0 {
        whirlpool::increase_liquidity(
            whirlpool::ModifyLiquidityAccounts {
                program: &program,
                whirlpool: &a.whirlpool,
                token_program: &token_program,
                position_authority: &vault_info,
                position: &a.position,
                position_token_account: &a.position_token_account,
                token_owner_account_a: &token_a,
                token_owner_account_b: &token_b,
                token_vault_a: &a.token_vault_a,
                token_vault_b: &a.token_vault_b,
                tick_array_lower: &a.tick_array_lower,
                tick_array_upper: &a.tick_array_upper,
            },
            liquidity,
            token_max_a,
            token_max_b,
            &[&vault_seeds],
        )?;
    }

    let position = whirlpool::read_position(&a.position, &program_id)?;
    require!(
        position.tick_lower_index == tick_lower && position.tick_upper_index == tick_upper,
        FamiliarError::WrongPosition
    );

    let a = &mut ctx.accounts;
    a.vault_token_a.reload()?;
    a.vault_token_b.reload()?;
    let amount_a = before_a.saturating_sub(a.vault_token_a.amount);
    let amount_b = before_b.saturating_sub(a.vault_token_b.amount);
    if actor == Actor::Agent {
        // What goes into the pool: what the move's close took out, plus the LP share of the vault's idle value.
        let deposit = valuation::tokens_value(&pool, amount_a, amount_b, true)?;
        let idle_value = valuation::tokens_value(&pool, before_a, before_b, false)?;
        limits::check_deposit(
            a.vault.job(Job::Lp).tier,
            deposit,
            idle_value,
            a.vault.move_budget,
        )?;
    }

    let position_mint = a.position_mint.key();
    let funder_key = a.authority.key();
    let vault = &mut a.vault;
    vault.position = position_key;
    vault.position_mint = position_mint;
    vault.position_funder = funder_key;
    vault.has_range = true;
    vault.tick_lower = tick_lower;
    vault.tick_upper = tick_upper;
    vault.lp_swap_used = false;
    vault.move_budget = 0;
    // The cooldown runs from every range placement, the owner's too.
    vault.job_mut(Job::Lp).last_action_at = now;

    emit!(PositionOpened {
        vault: vault.key(),
        position_mint,
        tick_lower,
        tick_upper,
        liquidity: position.liquidity,
        amount_a,
        amount_b,
        by: actor,
    });
    Ok(())
}

// ------------------------------------------------------------------------------------------------ increase_liquidity

#[derive(Accounts)]
pub struct IncreaseLiquidity<'info> {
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
    /// CHECK: the vault's position.
    #[account(
        mut,
        constraint = vault.has_position() @ FamiliarError::NoOpenPosition,
        address = vault.position @ FamiliarError::NoOpenPosition,
    )]
    pub position: UncheckedAccount<'info>,
    /// CHECK: the vault's NFT account; Orca checks it holds the position's NFT and that the vault owns it.
    pub position_token_account: UncheckedAccount<'info>,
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
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: as above.
    #[account(mut)]
    pub tick_array_upper: UncheckedAccount<'info>,
    /// CHECK: must be the allowlisted Orca Whirlpool program.
    #[account(constraint = whirlpool_program.key() == vault.whirlpool_program() @ FamiliarError::ProgramNotAllowed)]
    pub whirlpool_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

/// Puts more of the vault's idle tokens into the same range. For the agent it is an LP action: a fresh reference, the
/// LP tier and cooldown, at most the LP tier share of the vault's value, and it starts the cooldown.
pub fn handle_increase_liquidity(
    mut ctx: Context<IncreaseLiquidity>,
    liquidity: u128,
    token_max_a: u64,
    token_max_b: u64,
    reference: Option<Reference>,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    let vault = &a.vault;
    let actor = vault.active_actor(a.authority.key)?;
    let program_id = vault.whirlpool_program();
    let pool = whirlpool::read_pool(&a.whirlpool, &program_id)?;
    let (before_a, before_b) = (a.vault_token_a.amount, a.vault_token_b.amount);
    let mut vault_value = 0;
    if actor == Actor::Agent {
        limits::check_reference(
            reference,
            now,
            vault.max_reference_age_secs,
            pool.sqrt_price,
            vault.max_reference_deviation_bps,
        )?;
        limits::check_tier_and_cooldown(vault.job(Job::Lp), now)?;
        let position_info = a.position.to_account_info();
        vault_value = valuation::vault_value(
            vault,
            &pool,
            Valuation {
                idle_a: before_a,
                idle_b: before_b,
                position: Some(&position_info),
                lst: None,
            },
        )?;
    }

    let (owner, pool_key, bump) = (vault.owner, vault.whirlpool, vault.bump);
    let bump_bytes = [bump];
    let vault_seeds: [&[u8]; 4] = [VAULT_SEED, owner.as_ref(), pool_key.as_ref(), &bump_bytes];
    let program = a.whirlpool_program.to_account_info();
    let vault_info = a.vault.to_account_info();
    let token_a = a.vault_token_a.to_account_info();
    let token_b = a.vault_token_b.to_account_info();
    let token_program = a.token_program.to_account_info();

    whirlpool::increase_liquidity(
        whirlpool::ModifyLiquidityAccounts {
            program: &program,
            whirlpool: &a.whirlpool,
            token_program: &token_program,
            position_authority: &vault_info,
            position: &a.position,
            position_token_account: &a.position_token_account,
            token_owner_account_a: &token_a,
            token_owner_account_b: &token_b,
            token_vault_a: &a.token_vault_a,
            token_vault_b: &a.token_vault_b,
            tick_array_lower: &a.tick_array_lower,
            tick_array_upper: &a.tick_array_upper,
        },
        liquidity,
        token_max_a,
        token_max_b,
        &[&vault_seeds],
    )?;

    let a = &mut ctx.accounts;
    a.vault_token_a.reload()?;
    a.vault_token_b.reload()?;
    let amount_a = before_a.saturating_sub(a.vault_token_a.amount);
    let amount_b = before_b.saturating_sub(a.vault_token_b.amount);
    let vault = &mut a.vault;
    if actor == Actor::Agent {
        let deposit = valuation::tokens_value(&pool, amount_a, amount_b, true)?;
        limits::check_deposit(vault.job(Job::Lp).tier, deposit, vault_value, 0)?;
        vault.job_mut(Job::Lp).last_action_at = now;
    }

    emit!(LiquidityAdded {
        vault: vault.key(),
        position_mint: vault.position_mint,
        liquidity,
        amount_a,
        amount_b,
        by: actor
    });
    Ok(())
}

// ------------------------------------------------------------------------------------------------ close_position

#[derive(Accounts)]
pub struct ClosePosition<'info> {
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
    /// CHECK: the vault's position.
    #[account(
        mut,
        constraint = vault.has_position() @ FamiliarError::NoOpenPosition,
        address = vault.position @ FamiliarError::NoOpenPosition,
    )]
    pub position: UncheckedAccount<'info>,
    /// CHECK: the vault's position NFT mint.
    #[account(mut, address = vault.position_mint @ FamiliarError::WrongPosition)]
    pub position_mint: UncheckedAccount<'info>,
    /// CHECK: the vault's NFT account; Orca checks it holds the NFT and that the vault owns it.
    #[account(mut)]
    pub position_token_account: UncheckedAccount<'info>,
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
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: as above.
    #[account(mut)]
    pub tick_array_upper: UncheckedAccount<'info>,
    /// CHECK: whoever paid for the position gets its rent back.
    #[account(mut, address = vault.position_funder @ FamiliarError::WrongPosition)]
    pub position_funder: UncheckedAccount<'info>,
    /// CHECK: must be the allowlisted Orca Whirlpool program.
    #[account(constraint = whirlpool_program.key() == vault.whirlpool_program() @ FamiliarError::ProgramNotAllowed)]
    pub whirlpool_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

/// Takes all liquidity and fees back into the vault and closes the position. For the agent this is the first half
/// of a move: it needs a fresh reference, LP tier 1 or more and the cooldown over, and `open_position` starts the
/// next cooldown.
pub fn handle_close_position(
    mut ctx: Context<ClosePosition>,
    token_min_a: u64,
    token_min_b: u64,
    reference: Option<Reference>,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    let vault = &a.vault;
    let actor = vault.active_actor(a.authority.key)?;
    let program_id = vault.whirlpool_program();
    let pool = whirlpool::read_pool(&a.whirlpool, &program_id)?;
    if actor == Actor::Agent {
        limits::check_reference(
            reference,
            now,
            vault.max_reference_age_secs,
            pool.sqrt_price,
            vault.max_reference_deviation_bps,
        )?;
        limits::check_tier_and_cooldown(vault.job(Job::Lp), now)?;
    }
    let position = whirlpool::read_position(&a.position, &program_id)?;

    let (owner, pool_key, bump) = (vault.owner, vault.whirlpool, vault.bump);
    let bump_bytes = [bump];
    let vault_seeds: [&[u8]; 4] = [VAULT_SEED, owner.as_ref(), pool_key.as_ref(), &bump_bytes];
    let program = a.whirlpool_program.to_account_info();
    let vault_info = a.vault.to_account_info();
    let token_a = a.vault_token_a.to_account_info();
    let token_b = a.vault_token_b.to_account_info();
    let token_program = a.token_program.to_account_info();
    let before_a = a.vault_token_a.amount;
    let before_b = a.vault_token_b.amount;

    if position.liquidity > 0 {
        whirlpool::decrease_liquidity(
            whirlpool::ModifyLiquidityAccounts {
                program: &program,
                whirlpool: &a.whirlpool,
                token_program: &token_program,
                position_authority: &vault_info,
                position: &a.position,
                position_token_account: &a.position_token_account,
                token_owner_account_a: &token_a,
                token_owner_account_b: &token_b,
                token_vault_a: &a.token_vault_a,
                token_vault_b: &a.token_vault_b,
                tick_array_lower: &a.tick_array_lower,
                tick_array_upper: &a.tick_array_upper,
            },
            position.liquidity,
            token_min_a,
            token_min_b,
            &[&vault_seeds],
        )?;
    }
    whirlpool::collect_fees(
        whirlpool::CollectFeesAccounts {
            program: &program,
            whirlpool: &a.whirlpool,
            position_authority: &vault_info,
            position: &a.position,
            position_token_account: &a.position_token_account,
            token_owner_account_a: &token_a,
            token_vault_a: &a.token_vault_a,
            token_owner_account_b: &token_b,
            token_vault_b: &a.token_vault_b,
            token_program: &token_program,
        },
        &[&vault_seeds],
    )?;
    whirlpool::close_position(
        whirlpool::ClosePositionAccounts {
            program: &program,
            position_authority: &vault_info,
            receiver: &a.position_funder,
            position: &a.position,
            position_mint: &a.position_mint,
            position_token_account: &a.position_token_account,
            token_program: &token_program,
        },
        &[&vault_seeds],
    )?;

    let a = &mut ctx.accounts;
    a.vault_token_a.reload()?;
    a.vault_token_b.reload()?;
    let amount_a = a.vault_token_a.amount.saturating_sub(before_a);
    let amount_b = a.vault_token_b.amount.saturating_sub(before_b);
    let vault = &mut a.vault;
    let position_mint = vault.position_mint;
    vault.position = Pubkey::default();
    vault.position_mint = Pubkey::default();
    vault.position_funder = Pubkey::default();
    vault.lp_swap_used = false;
    // The agent may put back what its close took out; after the owner's close, only its share.
    match actor {
        Actor::Agent => {
            vault.move_budget = valuation::tokens_value(&pool, amount_a, amount_b, false)?
        }
        Actor::Owner => vault.end_agent_move(),
    }

    emit!(PositionClosed {
        vault: vault.key(),
        position_mint,
        amount_a,
        amount_b,
        by: actor
    });
    Ok(())
}
