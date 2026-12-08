//! Creating the vault, the owner's deposits and withdrawals, and the settings: agent, limits, pause, tiers and caps.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount};

use crate::constants::*;
use crate::cpi::{stake_pool, whirlpool};
use crate::error::FamiliarError;
use crate::limits;
use crate::state::*;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct VaultSettings {
    /// The agent's key (fee payer; acts within the limits, never withdraws).
    pub agent: Pubkey,
    /// Highest tier the agent may raise each job to, `[Lp, Rebalance, Hedge, Lst]`.
    pub caps: [u8; 4],
    /// Cooldown seconds at tiers 1, 2 and 3, per job.
    pub cooldowns: [[u32; 3]; 4],
    /// How old the executor's reference price may be (seconds).
    pub max_reference_age_secs: u32,
    /// How far the pool price may be from the reference price (basis points of price).
    pub max_reference_deviation_bps: u16,
}

fn check_cooldowns(cooldowns: &[[u32; 3]; 4]) -> Result<()> {
    for job in cooldowns {
        for c in job {
            require!(*c <= MAX_COOLDOWN_SECS, FamiliarError::InvalidSettings);
        }
    }
    Ok(())
}

fn check_reference_limits(max_age: u32, max_deviation: u16) -> Result<()> {
    require!(
        max_age > 0 && max_age <= MAX_REFERENCE_AGE_SECS,
        FamiliarError::InvalidSettings
    );
    require!(
        max_deviation > 0 && max_deviation <= MAX_REFERENCE_DEVIATION_BPS,
        FamiliarError::InvalidSettings
    );
    Ok(())
}

// ------------------------------------------------------------------------------------------------ create_vault

#[derive(Accounts)]
pub struct CreateVault<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: read as an Orca Whirlpool in the handler (owner program and discriminator).
    pub whirlpool: UncheckedAccount<'info>,
    pub mint_a: Box<Account<'info, Mint>>,
    pub mint_b: Box<Account<'info, Mint>>,
    #[account(
        init,
        payer = owner,
        space = 8 + Vault::INIT_SPACE,
        seeds = [VAULT_SEED, owner.key().as_ref(), whirlpool.key().as_ref()],
        bump,
    )]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [SOL_SEED, vault.key().as_ref()], bump)]
    pub sol_vault: SystemAccount<'info>,
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = mint_a,
        associated_token::authority = vault,
        associated_token::token_program = token_program,
    )]
    pub vault_token_a: Box<Account<'info, TokenAccount>>,
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = mint_b,
        associated_token::authority = vault,
        associated_token::token_program = token_program,
    )]
    pub vault_token_b: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_create_vault(ctx: Context<CreateVault>, settings: VaultSettings) -> Result<()> {
    let pool = whirlpool::read_pool(&ctx.accounts.whirlpool, &WHIRLPOOL_PROGRAM_ID)?;
    require_keys_eq!(
        ctx.accounts.mint_a.key(),
        pool.token_mint_a,
        FamiliarError::WrongPool
    );
    require_keys_eq!(
        ctx.accounts.mint_b.key(),
        pool.token_mint_b,
        FamiliarError::WrongPool
    );
    require!(
        settings.agent != ctx.accounts.owner.key(),
        FamiliarError::InvalidSettings
    );
    for cap in settings.caps {
        require!(cap <= MAX_TIER, FamiliarError::InvalidTier);
    }
    check_cooldowns(&settings.cooldowns)?;
    check_reference_limits(
        settings.max_reference_age_secs,
        settings.max_reference_deviation_bps,
    )?;

    let vault = &mut ctx.accounts.vault;
    vault.owner = ctx.accounts.owner.key();
    vault.agent = settings.agent;
    vault.whirlpool = ctx.accounts.whirlpool.key();
    vault.mint_a = pool.token_mint_a;
    vault.mint_b = pool.token_mint_b;
    vault.decimals_a = ctx.accounts.mint_a.decimals;
    vault.decimals_b = ctx.accounts.mint_b.decimals;
    vault.token_a = ctx.accounts.vault_token_a.key();
    vault.token_b = ctx.accounts.vault_token_b.key();
    vault.allowed_programs = [WHIRLPOOL_PROGRAM_ID, STAKE_POOL_PROGRAM_ID];
    vault.stake_pool = Pubkey::default();
    vault.lst_mint = Pubkey::default();
    vault.lst_account = Pubkey::default();
    for (i, job) in vault.jobs.iter_mut().enumerate() {
        *job = JobState {
            tier: 0,
            cap: settings.caps[i],
            cooldowns: settings.cooldowns[i],
            last_action_at: 0,
        };
    }
    vault.max_reference_age_secs = settings.max_reference_age_secs;
    vault.max_reference_deviation_bps = settings.max_reference_deviation_bps;
    vault.paused = false;
    vault.position = Pubkey::default();
    vault.position_mint = Pubkey::default();
    vault.position_funder = Pubkey::default();
    vault.has_range = false;
    vault.tick_lower = 0;
    vault.tick_upper = 0;
    vault.lp_swap_used = false;
    vault.bump = ctx.bumps.vault;
    vault.sol_bump = ctx.bumps.sol_vault;
    vault.move_budget = 0;
    vault.reserved = [0; 48];

    emit!(VaultCreated {
        vault: vault.key(),
        owner: vault.owner,
        agent: vault.agent,
        whirlpool: vault.whirlpool,
    });
    Ok(())
}

// ------------------------------------------------------------------------------------------------ set_stake_pool

#[derive(Accounts)]
pub struct SetStakePool<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.whirlpool.as_ref()],
        bump = vault.bump,
        has_one = owner @ FamiliarError::OwnerOnly,
    )]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: read as an SPL stake pool in the handler (owner program and account type).
    pub stake_pool: UncheckedAccount<'info>,
    pub pool_mint: Box<Account<'info, Mint>>,
    #[account(
        init_if_needed,
        payer = owner,
        associated_token::mint = pool_mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program,
    )]
    pub vault_lst: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_set_stake_pool(ctx: Context<SetStakePool>) -> Result<()> {
    let vault = &ctx.accounts.vault;
    require!(vault.sol_is_a().is_some(), FamiliarError::NotSolPool);
    let pool = stake_pool::read_pool(&ctx.accounts.stake_pool, &vault.stake_pool_program())?;
    require_keys_eq!(
        pool.pool_mint,
        ctx.accounts.pool_mint.key(),
        FamiliarError::WrongPool
    );
    require_keys_eq!(pool.token_program_id, token::ID, FamiliarError::WrongPool);
    limits::check_lst_mint(&pool.pool_mint, &vault.mint_a, &vault.mint_b)?;

    let vault = &mut ctx.accounts.vault;
    vault.stake_pool = ctx.accounts.stake_pool.key();
    vault.lst_mint = ctx.accounts.pool_mint.key();
    vault.lst_account = ctx.accounts.vault_lst.key();
    emit!(StakePoolSet {
        vault: vault.key(),
        stake_pool: vault.stake_pool,
        lst_mint: vault.lst_mint
    });
    Ok(())
}

// ------------------------------------------------------------------------------------------------ deposit

#[derive(Accounts)]
pub struct Deposit<'info> {
    pub owner: Signer<'info>,
    #[account(
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.whirlpool.as_ref()],
        bump = vault.bump,
        has_one = owner @ FamiliarError::OwnerOnly,
    )]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut)]
    pub from: Box<Account<'info, TokenAccount>>,
    /// The vault's token A, token B or LST account.
    #[account(
        mut,
        constraint = (to.key() == vault.token_a || to.key() == vault.token_b
            || (to.key() == vault.lst_account && vault.has_stake_pool())) @ FamiliarError::WrongTokenAccount,
    )]
    pub to: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
    let accounts = &ctx.accounts;
    #[allow(deprecated)]
    token::transfer(
        CpiContext::new(
            token::ID,
            token::Transfer {
                from: accounts.from.to_account_info(),
                to: accounts.to.to_account_info(),
                authority: accounts.owner.to_account_info(),
            },
        ),
        amount,
    )?;
    emit!(Deposited {
        vault: accounts.vault.key(),
        mint: accounts.to.mint,
        amount
    });
    Ok(())
}

// ------------------------------------------------------------------------------------------------ withdraw

#[derive(Accounts)]
pub struct Withdraw<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.whirlpool.as_ref()],
        bump = vault.bump,
        has_one = owner @ FamiliarError::OwnerOnly,
    )]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [SOL_SEED, vault.key().as_ref()], bump = vault.sol_bump)]
    pub sol_vault: SystemAccount<'info>,
    /// Any token account the vault owns: token A, token B, the LST or the position NFT.
    #[account(mut, constraint = from.owner == vault.key() @ FamiliarError::WrongTokenAccount)]
    pub from: Box<Account<'info, TokenAccount>>,
    /// Funds leave the vault only to an account the owner owns.
    #[account(
        mut,
        constraint = to.owner == vault.owner @ FamiliarError::OwnerOnly,
        constraint = to.mint == from.mint @ FamiliarError::WrongTokenAccount,
    )]
    pub to: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
    let vault_key = ctx.accounts.vault.key();
    let (owner, pool_key, bump, sol_bump) = {
        let v = &ctx.accounts.vault;
        (v.owner, v.whirlpool, v.bump, v.sol_bump)
    };
    let bump_bytes = [bump];
    let vault_seeds: [&[u8]; 4] = [VAULT_SEED, owner.as_ref(), pool_key.as_ref(), &bump_bytes];

    if amount > 0 {
        #[allow(deprecated)]
        token::transfer(
            CpiContext::new_with_signer(
                token::ID,
                token::Transfer {
                    from: ctx.accounts.from.to_account_info(),
                    to: ctx.accounts.to.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[&vault_seeds],
            ),
            amount,
        )?;
    }

    // Taking the position NFT out hands the position to the owner: the vault forgets it.
    let mint = ctx.accounts.from.mint;
    let vault = &mut ctx.accounts.vault;
    vault.end_agent_move();
    if vault.has_position() && mint == vault.position_mint && amount > 0 {
        vault.position = Pubkey::default();
        vault.position_mint = Pubkey::default();
        vault.position_funder = Pubkey::default();
    }

    // Lamports only pass through the SOL account inside stake and unstake; anything left there is the owner's.
    let lamports = ctx.accounts.sol_vault.lamports();
    if lamports > 0 {
        let sol_bump_bytes = [sol_bump];
        let sol_seeds: [&[u8]; 3] = [SOL_SEED, vault_key.as_ref(), &sol_bump_bytes];
        system_program::transfer(
            CpiContext::new_with_signer(
                system_program::ID,
                system_program::Transfer {
                    from: ctx.accounts.sol_vault.to_account_info(),
                    to: ctx.accounts.owner.to_account_info(),
                },
                &[&sol_seeds],
            ),
            lamports,
        )?;
    }

    emit!(Withdrawn {
        vault: vault_key,
        to: ctx.accounts.to.key(),
        mint,
        amount,
        lamports
    });
    Ok(())
}

// ------------------------------------------------------------------------------------------------ owner settings

#[derive(Accounts)]
pub struct OwnerSetting<'info> {
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.whirlpool.as_ref()],
        bump = vault.bump,
        has_one = owner @ FamiliarError::OwnerOnly,
    )]
    pub vault: Box<Account<'info, Vault>>,
}

pub fn handle_set_agent(ctx: Context<OwnerSetting>, agent: Pubkey) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require!(agent != vault.owner, FamiliarError::InvalidSettings);
    let from = vault.agent;
    vault.agent = agent;
    vault.end_agent_move();
    emit!(AgentChanged {
        vault: vault.key(),
        from,
        to: agent
    });
    Ok(())
}

pub fn handle_update_limits(
    ctx: Context<OwnerSetting>,
    cooldowns: [[u32; 3]; 4],
    max_reference_age_secs: u32,
    max_reference_deviation_bps: u16,
) -> Result<()> {
    check_cooldowns(&cooldowns)?;
    check_reference_limits(max_reference_age_secs, max_reference_deviation_bps)?;
    let vault = &mut ctx.accounts.vault;
    for (i, job) in vault.jobs.iter_mut().enumerate() {
        job.cooldowns = cooldowns[i];
    }
    vault.max_reference_age_secs = max_reference_age_secs;
    vault.max_reference_deviation_bps = max_reference_deviation_bps;
    vault.end_agent_move();
    emit!(LimitsChanged {
        vault: vault.key(),
        cooldowns,
        max_reference_age_secs,
        max_reference_deviation_bps
    });
    Ok(())
}

// ------------------------------------------------------------------------------------------------ owner or agent

#[derive(Accounts)]
pub struct AuthoritySetting<'info> {
    /// The owner or the agent.
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [VAULT_SEED, vault.owner.as_ref(), vault.whirlpool.as_ref()],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,
}

/// The owner pauses and resumes the agent; the agent can only pause itself.
pub fn handle_set_paused(ctx: Context<AuthoritySetting>, paused: bool) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    let actor = vault.actor(ctx.accounts.authority.key)?;
    match actor {
        Actor::Agent if !paused => return err!(FamiliarError::OwnerOnly),
        Actor::Agent => {}
        Actor::Owner => vault.end_agent_move(),
    }
    vault.paused = paused;
    emit!(PausedChanged {
        vault: vault.key(),
        paused,
        by: actor
    });
    Ok(())
}

/// The agent lowers any tier, and raises one a step at a time up to the cap (by its scored results, off-chain).
/// The owner sets any tier, above the cap too.
pub fn handle_set_tier(ctx: Context<AuthoritySetting>, job: Job, tier: u8) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let vault = &mut ctx.accounts.vault;
    let actor = vault.actor(ctx.accounts.authority.key)?;
    let state = *vault.job(job);
    match actor {
        Actor::Owner => {
            require!(tier <= MAX_TIER, FamiliarError::InvalidTier);
            vault.end_agent_move();
        }
        Actor::Agent => {
            if vault.paused && tier > state.tier {
                return err!(FamiliarError::AgentPaused);
            }
            limits::check_agent_tier_change(&state, tier, now)?;
        }
    }
    let slot = vault.job_mut(job);
    slot.tier = tier;
    if actor == Actor::Agent && tier > state.tier {
        // The raise starts the new tier's cooldown: the next raise or action waits for it.
        slot.last_action_at = now;
    }
    emit!(TierChanged {
        vault: vault.key(),
        job,
        from: state.tier,
        to: tier,
        by: actor
    });
    Ok(())
}

/// Only the owner raises a cap; the owner or the agent lowers it, and a lower cap pulls the tier down with it.
pub fn handle_set_cap(ctx: Context<AuthoritySetting>, job: Job, cap: u8) -> Result<()> {
    require!(cap <= MAX_TIER, FamiliarError::InvalidTier);
    let vault = &mut ctx.accounts.vault;
    let actor = vault.actor(ctx.accounts.authority.key)?;
    let state = *vault.job(job);
    match actor {
        Actor::Agent if cap > state.cap => return err!(FamiliarError::CapRaiseNeedsOwner),
        Actor::Agent => {}
        Actor::Owner => vault.end_agent_move(),
    }
    let vault_key = vault.key();
    let slot = vault.job_mut(job);
    slot.cap = cap;
    if cap < state.cap && slot.tier > cap {
        slot.tier = cap;
        emit!(TierChanged {
            vault: vault_key,
            job,
            from: state.tier,
            to: cap,
            by: actor
        });
    }
    emit!(CapChanged {
        vault: vault_key,
        job,
        from: state.cap,
        to: cap,
        by: actor
    });
    Ok(())
}
