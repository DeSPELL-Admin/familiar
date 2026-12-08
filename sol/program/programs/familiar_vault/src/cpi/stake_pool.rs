//! SPL Stake Pool: the pool reader and the two CPIs the vault makes (DepositSol, WithdrawSol). Built by hand from
//! the program's instruction docs (program/src/instruction.rs: Borsh enum, DepositSol = 14, WithdrawSol = 16).

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;

use crate::error::FamiliarError;

pub const DEPOSIT_SOL: u8 = 14;
pub const WITHDRAW_SOL: u8 = 16;
/// `AccountType::StakePool` in the pool account's first byte.
const ACCOUNT_TYPE_STAKE_POOL: u8 = 1;

/// The fields of a StakePool account the vault reads (layout: program/src/state.rs, Borsh).
pub struct StakePoolState {
    pub pool_mint: Pubkey,
    pub manager_fee_account: Pubkey,
    pub token_program_id: Pubkey,
    pub total_lamports: u64,
    pub pool_token_supply: u64,
}

impl StakePoolState {
    /// Lamports `pool_tokens` are worth at the pool's current ratio, rounded down.
    pub fn lamports_for(&self, pool_tokens: u64) -> Option<u64> {
        if self.pool_token_supply == 0 {
            return Some(pool_tokens);
        }
        crate::math::mul_div_floor(pool_tokens, self.total_lamports, self.pool_token_supply)
    }
}

fn pubkey_at(data: &[u8], offset: usize) -> Pubkey {
    let mut bytes = [0u8; 32];
    bytes.copy_from_slice(&data[offset..offset + 32]);
    Pubkey::new_from_array(bytes)
}

fn u64_at(data: &[u8], offset: usize) -> u64 {
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(&data[offset..offset + 8]);
    u64::from_le_bytes(bytes)
}

/// Reads a stake pool owned by `program`.
pub fn read_pool(info: &AccountInfo, program: &Pubkey) -> Result<StakePoolState> {
    if info.owner != program {
        return err!(FamiliarError::ProgramNotAllowed);
    }
    let data = info.try_borrow_data()?;
    if data.len() < 282 || data[0] != ACCOUNT_TYPE_STAKE_POOL {
        return err!(FamiliarError::WrongPool);
    }
    // account_type 1, manager 32, staker 32, stake_deposit_authority 32, stake_withdraw_bump_seed 1,
    // validator_list 32, reserve_stake 32, then:
    Ok(StakePoolState {
        pool_mint: pubkey_at(&data, 162),
        manager_fee_account: pubkey_at(&data, 194),
        token_program_id: pubkey_at(&data, 226),
        total_lamports: u64_at(&data, 258),
        pool_token_supply: u64_at(&data, 266),
    })
}

fn call<'info>(
    program: &AccountInfo<'info>,
    metas: Vec<AccountMeta>,
    data: Vec<u8>,
    infos: &[AccountInfo<'info>],
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    let ix = Instruction {
        program_id: *program.key,
        accounts: metas,
        data,
    };
    let mut all = infos.to_vec();
    all.push(program.clone());
    invoke_signed(&ix, &all, signer_seeds).map_err(Into::into)
}

pub struct DepositSolAccounts<'a, 'info> {
    pub program: &'a AccountInfo<'info>,
    pub stake_pool: &'a AccountInfo<'info>,
    pub withdraw_authority: &'a AccountInfo<'info>,
    pub reserve_stake: &'a AccountInfo<'info>,
    pub lamports_from: &'a AccountInfo<'info>,
    pub pool_tokens_to: &'a AccountInfo<'info>,
    pub manager_fee_account: &'a AccountInfo<'info>,
    pub referrer_pool_tokens: &'a AccountInfo<'info>,
    pub pool_mint: &'a AccountInfo<'info>,
    pub system_program: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
}

/// `DepositSol(lamports)`: `lamports_from` (the vault's SOL PDA) signs.
pub fn deposit_sol(a: DepositSolAccounts, lamports: u64, signer_seeds: &[&[&[u8]]]) -> Result<()> {
    let metas = vec![
        AccountMeta::new(*a.stake_pool.key, false),
        AccountMeta::new_readonly(*a.withdraw_authority.key, false),
        AccountMeta::new(*a.reserve_stake.key, false),
        AccountMeta::new(*a.lamports_from.key, true),
        AccountMeta::new(*a.pool_tokens_to.key, false),
        AccountMeta::new(*a.manager_fee_account.key, false),
        AccountMeta::new(*a.referrer_pool_tokens.key, false),
        AccountMeta::new(*a.pool_mint.key, false),
        AccountMeta::new_readonly(*a.system_program.key, false),
        AccountMeta::new_readonly(*a.token_program.key, false),
    ];
    let mut data = vec![DEPOSIT_SOL];
    data.extend_from_slice(&lamports.to_le_bytes());
    let infos = [
        a.stake_pool.clone(),
        a.withdraw_authority.clone(),
        a.reserve_stake.clone(),
        a.lamports_from.clone(),
        a.pool_tokens_to.clone(),
        a.manager_fee_account.clone(),
        a.referrer_pool_tokens.clone(),
        a.pool_mint.clone(),
        a.system_program.clone(),
        a.token_program.clone(),
    ];
    call(a.program, metas, data, &infos, signer_seeds)
}

pub struct WithdrawSolAccounts<'a, 'info> {
    pub program: &'a AccountInfo<'info>,
    pub stake_pool: &'a AccountInfo<'info>,
    pub withdraw_authority: &'a AccountInfo<'info>,
    pub user_transfer_authority: &'a AccountInfo<'info>,
    pub pool_tokens_from: &'a AccountInfo<'info>,
    pub reserve_stake: &'a AccountInfo<'info>,
    pub lamports_to: &'a AccountInfo<'info>,
    pub manager_fee_account: &'a AccountInfo<'info>,
    pub pool_mint: &'a AccountInfo<'info>,
    pub clock: &'a AccountInfo<'info>,
    pub stake_history: &'a AccountInfo<'info>,
    pub stake_program: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
}

/// `WithdrawSol(pool_tokens)`: the vault signs as the pool token owner; lamports go to `lamports_to`.
pub fn withdraw_sol(
    a: WithdrawSolAccounts,
    pool_tokens: u64,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    let metas = vec![
        AccountMeta::new(*a.stake_pool.key, false),
        AccountMeta::new_readonly(*a.withdraw_authority.key, false),
        AccountMeta::new_readonly(*a.user_transfer_authority.key, true),
        AccountMeta::new(*a.pool_tokens_from.key, false),
        AccountMeta::new(*a.reserve_stake.key, false),
        AccountMeta::new(*a.lamports_to.key, false),
        AccountMeta::new(*a.manager_fee_account.key, false),
        AccountMeta::new(*a.pool_mint.key, false),
        AccountMeta::new_readonly(*a.clock.key, false),
        AccountMeta::new_readonly(*a.stake_history.key, false),
        AccountMeta::new_readonly(*a.stake_program.key, false),
        AccountMeta::new_readonly(*a.token_program.key, false),
    ];
    let mut data = vec![WITHDRAW_SOL];
    data.extend_from_slice(&pool_tokens.to_le_bytes());
    let infos = [
        a.stake_pool.clone(),
        a.withdraw_authority.clone(),
        a.user_transfer_authority.clone(),
        a.pool_tokens_from.clone(),
        a.reserve_stake.clone(),
        a.lamports_to.clone(),
        a.manager_fee_account.clone(),
        a.pool_mint.clone(),
        a.clock.clone(),
        a.stake_history.clone(),
        a.stake_program.clone(),
        a.token_program.clone(),
    ];
    call(a.program, metas, data, &infos, signer_seeds)
}
