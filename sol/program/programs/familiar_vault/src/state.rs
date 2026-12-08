use anchor_lang::prelude::*;

use crate::constants::*;
use crate::error::FamiliarError;

/// The vault's jobs. Each has its own tier, cap and cooldown.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum Job {
    /// Moving the LP range (and the swap that rebalances into it).
    Lp,
    /// Swapping to bring the token ratio back to target.
    Rebalance,
    /// Paper hedge of the LP's SOL delta. Recorded only; the program sends no hedge order.
    Hedge,
    /// Staking idle SOL into the stake pool (JitoSOL-style LST) and taking it out again.
    Lst,
}

impl Job {
    pub const ALL: [Job; 4] = [Job::Lp, Job::Rebalance, Job::Hedge, Job::Lst];

    pub fn index(self) -> usize {
        match self {
            Job::Lp => 0,
            Job::Rebalance => 1,
            Job::Hedge => 2,
            Job::Lst => 3,
        }
    }

    /// Share of the vault's value the job may use alone at `tier`, in basis points.
    pub fn share_bps(self, tier: u8) -> u16 {
        let t = usize::from(tier.min(MAX_TIER));
        match self {
            Job::Lp => LP_SHARE_BPS[t],
            Job::Rebalance => REBALANCE_SHARE_BPS[t],
            Job::Hedge => HEDGE_SHARE_BPS[t],
            Job::Lst => LST_SHARE_BPS[t],
        }
    }
}

/// Who signed an action.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum Actor {
    Owner,
    Agent,
}

#[derive(
    AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug, PartialEq, Eq, InitSpace,
)]
pub struct JobState {
    /// Current tier, 0 to 3. Every job starts at 0: nothing alone until the record or the owner raises it.
    pub tier: u8,
    /// Highest tier the agent may raise the job to. The owner may set the tier above it.
    pub cap: u8,
    /// Cooldown in seconds after the job's last action, at tiers 1, 2 and 3.
    pub cooldowns: [u32; 3],
    /// Unix time of the job's last action (0: none yet).
    pub last_action_at: i64,
}

impl JobState {
    pub fn cooldown(&self) -> u32 {
        match self.tier {
            0 => 0,
            t => self.cooldowns[usize::from(t.min(MAX_TIER)) - 1],
        }
    }

    /// Earliest time the agent may act alone again (0: now).
    pub fn ready_at(&self) -> i64 {
        if self.last_action_at == 0 {
            0
        } else {
            self.last_action_at
                .saturating_add(i64::from(self.cooldown()))
        }
    }
}

/// A reference price the executor read off-chain (CoinGecko), in the pool's own unit: the square root of
/// token B per token A in raw units, Q64.64, like `Whirlpool.sqrt_price`. There is no oracle; the program checks
/// that the reference is recent and that the pool price agrees with it.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Reference {
    pub sqrt_price_x64: u128,
    /// Unix time the price was observed (CoinGecko `last_updated_at`).
    pub observed_at: i64,
}

#[account]
#[derive(InitSpace, Debug)]
pub struct Vault {
    pub owner: Pubkey,
    /// The agent's key: it pays fees and signs actions within the limits. It can never withdraw.
    pub agent: Pubkey,
    pub whirlpool: Pubkey,
    pub mint_a: Pubkey,
    pub mint_b: Pubkey,
    pub decimals_a: u8,
    pub decimals_b: u8,
    /// The vault's associated token accounts for token A and token B. Agent actions use only these.
    pub token_a: Pubkey,
    pub token_b: Pubkey,
    /// Programs the vault calls: `[Orca Whirlpool, SPL Stake Pool]`.
    pub allowed_programs: [Pubkey; 2],
    /// Stake pool for idle SOL, its pool token (the LST) and the vault's LST account (default: none).
    pub stake_pool: Pubkey,
    pub lst_mint: Pubkey,
    pub lst_account: Pubkey,
    /// Per job: `[Lp, Rebalance, Hedge, Lst]`.
    pub jobs: [JobState; 4],
    pub max_reference_age_secs: u32,
    pub max_reference_deviation_bps: u16,
    /// When set, the agent can do nothing but lower tiers and caps.
    pub paused: bool,
    /// The Orca position the vault holds and the mint of its NFT (default: none).
    pub position: Pubkey,
    pub position_mint: Pubkey,
    /// Who paid the position's rent; it gets the rent back when the position closes.
    pub position_funder: Pubkey,
    /// Last range the vault placed liquidity in. The agent keeps its width and shifts it within the tier.
    pub has_range: bool,
    pub tick_lower: i32,
    pub tick_upper: i32,
    /// An LP swap ran since the position was closed; the next one waits for a new position.
    pub lp_swap_used: bool,
    pub bump: u8,
    pub sol_bump: u8,
    /// Value (token B raw units) the agent's last close took out of the pool. The agent's next open may put that back
    /// plus its LP tier share. Any open clears it, and so does the owner closing, withdrawing, or changing the agent,
    /// a tier, a cap, the limits or the pause.
    pub move_budget: u128,
    pub reserved: [u8; 48],
}

impl Vault {
    pub fn job(&self, job: Job) -> &JobState {
        &self.jobs[job.index()]
    }

    pub fn job_mut(&mut self, job: Job) -> &mut JobState {
        &mut self.jobs[job.index()]
    }

    /// The owner stepped in: the agent's next open no longer puts back what its last close took out.
    pub fn end_agent_move(&mut self) {
        self.move_budget = 0;
    }

    pub fn has_position(&self) -> bool {
        self.position != Pubkey::default()
    }

    pub fn has_stake_pool(&self) -> bool {
        self.stake_pool != Pubkey::default()
    }

    pub fn whirlpool_program(&self) -> Pubkey {
        self.allowed_programs[0]
    }

    pub fn stake_pool_program(&self) -> Pubkey {
        self.allowed_programs[1]
    }

    /// Which side of the pool is SOL: `Some(true)` for token A, `Some(false)` for token B.
    pub fn sol_is_a(&self) -> Option<bool> {
        if self.mint_a == NATIVE_MINT {
            Some(true)
        } else if self.mint_b == NATIVE_MINT {
            Some(false)
        } else {
            None
        }
    }

    pub fn actor(&self, signer: &Pubkey) -> Result<Actor> {
        if *signer == self.owner {
            Ok(Actor::Owner)
        } else if *signer == self.agent && self.agent != Pubkey::default() {
            Ok(Actor::Agent)
        } else {
            err!(FamiliarError::Unauthorized)
        }
    }

    /// The signer as an actor who may act now: the owner, or the agent while not paused.
    pub fn active_actor(&self, signer: &Pubkey) -> Result<Actor> {
        let actor = self.actor(signer)?;
        if actor == Actor::Agent && self.paused {
            return err!(FamiliarError::AgentPaused);
        }
        Ok(actor)
    }
}

#[event]
pub struct VaultCreated {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub agent: Pubkey,
    pub whirlpool: Pubkey,
}

#[event]
pub struct StakePoolSet {
    pub vault: Pubkey,
    pub stake_pool: Pubkey,
    pub lst_mint: Pubkey,
}

#[event]
pub struct Deposited {
    pub vault: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
}

#[event]
pub struct Withdrawn {
    pub vault: Pubkey,
    pub to: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    /// Stray lamports swept from the vault's SOL account to the owner.
    pub lamports: u64,
}

#[event]
pub struct TierChanged {
    pub vault: Pubkey,
    pub job: Job,
    pub from: u8,
    pub to: u8,
    pub by: Actor,
}

#[event]
pub struct CapChanged {
    pub vault: Pubkey,
    pub job: Job,
    pub from: u8,
    pub to: u8,
    pub by: Actor,
}

#[event]
pub struct AgentChanged {
    pub vault: Pubkey,
    pub from: Pubkey,
    pub to: Pubkey,
}

#[event]
pub struct PausedChanged {
    pub vault: Pubkey,
    pub paused: bool,
    pub by: Actor,
}

#[event]
pub struct LimitsChanged {
    pub vault: Pubkey,
    pub cooldowns: [[u32; 3]; 4],
    pub max_reference_age_secs: u32,
    pub max_reference_deviation_bps: u16,
}

#[event]
pub struct PositionOpened {
    pub vault: Pubkey,
    pub position_mint: Pubkey,
    pub tick_lower: i32,
    pub tick_upper: i32,
    pub liquidity: u128,
    /// Tokens the vault put in.
    pub amount_a: u64,
    pub amount_b: u64,
    pub by: Actor,
}

#[event]
pub struct LiquidityAdded {
    pub vault: Pubkey,
    pub position_mint: Pubkey,
    pub liquidity: u128,
    /// Tokens the vault put in.
    pub amount_a: u64,
    pub amount_b: u64,
    pub by: Actor,
}

#[event]
pub struct PositionClosed {
    pub vault: Pubkey,
    pub position_mint: Pubkey,
    pub amount_a: u64,
    pub amount_b: u64,
    pub by: Actor,
}

#[event]
pub struct Swapped {
    pub vault: Pubkey,
    pub job: Job,
    pub a_to_b: bool,
    pub amount_in: u64,
    pub amount_out: u64,
    /// Value of the input in token B raw units and the vault's value, at the pool price (agent only, else 0).
    pub value_in: u128,
    pub vault_value: u128,
    pub by: Actor,
}

#[event]
pub struct Staked {
    pub vault: Pubkey,
    pub lamports: u64,
    pub pool_tokens: u64,
    pub by: Actor,
}

#[event]
pub struct Unstaked {
    pub vault: Pubkey,
    pub pool_tokens: u64,
    pub lamports: u64,
    pub by: Actor,
}
