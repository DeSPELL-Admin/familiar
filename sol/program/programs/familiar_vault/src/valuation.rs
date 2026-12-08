//! The vault's value in token B raw units at the pool price: idle tokens, the position's tokens and the staked SOL.
//! Uncollected fees are left out, and so is anything the caller does not pass in: a smaller value only makes the
//! share limits stricter. What is passed is checked to be the vault's own.

use anchor_lang::prelude::*;

use crate::cpi::stake_pool::StakePoolState;
use crate::cpi::whirlpool::{read_position, PoolState};
use crate::error::FamiliarError;
use crate::math;
use crate::state::Vault;

pub struct Valuation<'a, 'info> {
    pub idle_a: u64,
    pub idle_b: u64,
    pub position: Option<&'a AccountInfo<'info>>,
    /// The vault's LST balance and its stake pool.
    pub lst: Option<(u64, &'a StakePoolState)>,
}

pub fn vault_value(vault: &Vault, pool: &PoolState, v: Valuation) -> Result<u128> {
    let mut a = v.idle_a;
    let mut b = v.idle_b;

    if let Some(info) = v.position {
        if !vault.has_position() {
            return err!(FamiliarError::NoOpenPosition);
        }
        if *info.key != vault.position {
            return err!(FamiliarError::WrongPosition);
        }
        let position = read_position(info, &vault.whirlpool_program())?;
        if position.whirlpool != vault.whirlpool || position.position_mint != vault.position_mint {
            return err!(FamiliarError::WrongPosition);
        }
        let (pa, pb) = math::position_amounts(
            position.liquidity,
            position.tick_lower_index,
            position.tick_upper_index,
            pool.sqrt_price,
            pool.tick_current_index,
        )
        .ok_or(FamiliarError::MathOverflow)?;
        a = a.checked_add(pa).ok_or(FamiliarError::MathOverflow)?;
        b = b.checked_add(pb).ok_or(FamiliarError::MathOverflow)?;
    }

    if let Some((amount, stake_pool)) = v.lst {
        let lamports = stake_pool
            .lamports_for(amount)
            .ok_or(FamiliarError::MathOverflow)?;
        match vault.sol_is_a() {
            Some(true) => a = a.checked_add(lamports).ok_or(FamiliarError::MathOverflow)?,
            Some(false) => b = b.checked_add(lamports).ok_or(FamiliarError::MathOverflow)?,
            None => return err!(FamiliarError::NotSolPool),
        }
    }

    let a_value = math::a_in_b(a, pool.sqrt_price, false).ok_or(FamiliarError::MathOverflow)?;
    a_value
        .checked_add(u128::from(b))
        .ok_or(FamiliarError::MathOverflow.into())
}

/// Value of token amounts in token B raw units at the pool price, rounded as asked.
pub fn tokens_value(
    pool: &PoolState,
    amount_a: u64,
    amount_b: u64,
    round_up: bool,
) -> Result<u128> {
    math::a_in_b(amount_a, pool.sqrt_price, round_up)
        .and_then(|a| a.checked_add(u128::from(amount_b)))
        .ok_or(FamiliarError::MathOverflow.into())
}

/// Value of `lamports` SOL in token B raw units, rounded up (for the amount an action moves).
pub fn sol_value(vault: &Vault, pool: &PoolState, lamports: u64) -> Result<u128> {
    match vault.sol_is_a() {
        Some(true) => {
            math::a_in_b(lamports, pool.sqrt_price, true).ok_or(FamiliarError::MathOverflow.into())
        }
        Some(false) => Ok(u128::from(lamports)),
        None => err!(FamiliarError::NotSolPool),
    }
}
