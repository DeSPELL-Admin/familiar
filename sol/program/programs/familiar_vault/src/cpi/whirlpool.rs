//! Orca Whirlpool: account readers and the CPIs the vault makes. Instructions are built by hand from Orca's
//! account order and Anchor discriminators (sha256("global:<name>")[..8]), so no Orca crate pins our Anchor version.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;

use crate::error::FamiliarError;

pub const OPEN_POSITION: [u8; 8] = [135, 128, 47, 77, 15, 152, 240, 49];
pub const INCREASE_LIQUIDITY: [u8; 8] = [46, 156, 243, 118, 13, 205, 251, 178];
pub const DECREASE_LIQUIDITY: [u8; 8] = [160, 38, 208, 111, 104, 91, 44, 1];
pub const COLLECT_FEES: [u8; 8] = [164, 152, 207, 99, 30, 186, 19, 182];
pub const CLOSE_POSITION: [u8; 8] = [123, 134, 81, 0, 49, 68, 98, 98];
pub const SWAP: [u8; 8] = [248, 198, 158, 145, 225, 117, 135, 200];

pub const WHIRLPOOL_DISCRIMINATOR: [u8; 8] = [63, 149, 209, 12, 225, 128, 99, 9];
pub const POSITION_DISCRIMINATOR: [u8; 8] = [170, 188, 143, 228, 122, 64, 247, 208];

/// The fields of a Whirlpool account the vault reads.
pub struct PoolState {
    pub tick_spacing: u16,
    pub sqrt_price: u128,
    pub tick_current_index: i32,
    pub token_mint_a: Pubkey,
    pub token_vault_a: Pubkey,
    pub token_mint_b: Pubkey,
    pub token_vault_b: Pubkey,
}

/// The fields of a Position account the vault reads.
pub struct PositionState {
    pub whirlpool: Pubkey,
    pub position_mint: Pubkey,
    pub liquidity: u128,
    pub tick_lower_index: i32,
    pub tick_upper_index: i32,
}

fn pubkey_at(data: &[u8], offset: usize) -> Pubkey {
    let mut bytes = [0u8; 32];
    bytes.copy_from_slice(&data[offset..offset + 32]);
    Pubkey::new_from_array(bytes)
}

fn u128_at(data: &[u8], offset: usize) -> u128 {
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&data[offset..offset + 16]);
    u128::from_le_bytes(bytes)
}

fn i32_at(data: &[u8], offset: usize) -> i32 {
    let mut bytes = [0u8; 4];
    bytes.copy_from_slice(&data[offset..offset + 4]);
    i32::from_le_bytes(bytes)
}

fn u16_at(data: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([data[offset], data[offset + 1]])
}

/// Reads a Whirlpool owned by `program` (layout: programs/whirlpool/src/state/whirlpool.rs).
pub fn read_pool(info: &AccountInfo, program: &Pubkey) -> Result<PoolState> {
    if info.owner != program {
        return err!(FamiliarError::WrongPool);
    }
    let data = info.try_borrow_data()?;
    if data.len() < 245 || data[..8] != WHIRLPOOL_DISCRIMINATOR {
        return err!(FamiliarError::WrongPool);
    }
    Ok(PoolState {
        tick_spacing: u16_at(&data, 41),
        sqrt_price: u128_at(&data, 65),
        tick_current_index: i32_at(&data, 81),
        token_mint_a: pubkey_at(&data, 101),
        token_vault_a: pubkey_at(&data, 133),
        token_mint_b: pubkey_at(&data, 181),
        token_vault_b: pubkey_at(&data, 213),
    })
}

/// Reads a Position owned by `program` (layout: programs/whirlpool/src/state/position.rs).
pub fn read_position(info: &AccountInfo, program: &Pubkey) -> Result<PositionState> {
    if info.owner != program {
        return err!(FamiliarError::WrongPosition);
    }
    let data = info.try_borrow_data()?;
    if data.len() < 96 || data[..8] != POSITION_DISCRIMINATOR {
        return err!(FamiliarError::WrongPosition);
    }
    Ok(PositionState {
        whirlpool: pubkey_at(&data, 8),
        position_mint: pubkey_at(&data, 40),
        liquidity: u128_at(&data, 72),
        tick_lower_index: i32_at(&data, 88),
        tick_upper_index: i32_at(&data, 92),
    })
}

/// Address of the Position account for `position_mint`.
pub fn position_address(position_mint: &Pubkey, program: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[b"position", position_mint.as_ref()], program)
}

fn data(discriminator: [u8; 8], args: &[&[u8]]) -> Vec<u8> {
    let mut out = discriminator.to_vec();
    for a in args {
        out.extend_from_slice(a);
    }
    out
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

pub struct OpenPositionAccounts<'a, 'info> {
    pub program: &'a AccountInfo<'info>,
    pub funder: &'a AccountInfo<'info>,
    pub owner: &'a AccountInfo<'info>,
    pub position: &'a AccountInfo<'info>,
    pub position_mint: &'a AccountInfo<'info>,
    pub position_token_account: &'a AccountInfo<'info>,
    pub whirlpool: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
    pub system_program: &'a AccountInfo<'info>,
    pub rent: &'a AccountInfo<'info>,
    pub associated_token_program: &'a AccountInfo<'info>,
}

/// `open_position(bumps { position_bump }, tick_lower_index, tick_upper_index)`. The funder and the new position
/// mint sign the outer transaction; `owner` (the vault) receives the position NFT.
pub fn open_position(
    a: OpenPositionAccounts,
    position_bump: u8,
    tick_lower: i32,
    tick_upper: i32,
) -> Result<()> {
    let metas = vec![
        AccountMeta::new(*a.funder.key, true),
        AccountMeta::new_readonly(*a.owner.key, false),
        AccountMeta::new(*a.position.key, false),
        AccountMeta::new(*a.position_mint.key, true),
        AccountMeta::new(*a.position_token_account.key, false),
        AccountMeta::new_readonly(*a.whirlpool.key, false),
        AccountMeta::new_readonly(*a.token_program.key, false),
        AccountMeta::new_readonly(*a.system_program.key, false),
        AccountMeta::new_readonly(*a.rent.key, false),
        AccountMeta::new_readonly(*a.associated_token_program.key, false),
    ];
    let data = data(
        OPEN_POSITION,
        &[
            &[position_bump],
            &tick_lower.to_le_bytes(),
            &tick_upper.to_le_bytes(),
        ],
    );
    let infos = [
        a.funder.clone(),
        a.owner.clone(),
        a.position.clone(),
        a.position_mint.clone(),
        a.position_token_account.clone(),
        a.whirlpool.clone(),
        a.token_program.clone(),
        a.system_program.clone(),
        a.rent.clone(),
        a.associated_token_program.clone(),
    ];
    call(a.program, metas, data, &infos, &[])
}

pub struct ModifyLiquidityAccounts<'a, 'info> {
    pub program: &'a AccountInfo<'info>,
    pub whirlpool: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
    pub position_authority: &'a AccountInfo<'info>,
    pub position: &'a AccountInfo<'info>,
    pub position_token_account: &'a AccountInfo<'info>,
    pub token_owner_account_a: &'a AccountInfo<'info>,
    pub token_owner_account_b: &'a AccountInfo<'info>,
    pub token_vault_a: &'a AccountInfo<'info>,
    pub token_vault_b: &'a AccountInfo<'info>,
    pub tick_array_lower: &'a AccountInfo<'info>,
    pub tick_array_upper: &'a AccountInfo<'info>,
}

fn modify_liquidity(
    discriminator: [u8; 8],
    a: ModifyLiquidityAccounts,
    liquidity: u128,
    token_a: u64,
    token_b: u64,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    let metas = vec![
        AccountMeta::new(*a.whirlpool.key, false),
        AccountMeta::new_readonly(*a.token_program.key, false),
        AccountMeta::new_readonly(*a.position_authority.key, true),
        AccountMeta::new(*a.position.key, false),
        AccountMeta::new_readonly(*a.position_token_account.key, false),
        AccountMeta::new(*a.token_owner_account_a.key, false),
        AccountMeta::new(*a.token_owner_account_b.key, false),
        AccountMeta::new(*a.token_vault_a.key, false),
        AccountMeta::new(*a.token_vault_b.key, false),
        AccountMeta::new(*a.tick_array_lower.key, false),
        AccountMeta::new(*a.tick_array_upper.key, false),
    ];
    let data = data(
        discriminator,
        &[
            &liquidity.to_le_bytes(),
            &token_a.to_le_bytes(),
            &token_b.to_le_bytes(),
        ],
    );
    let infos = [
        a.whirlpool.clone(),
        a.token_program.clone(),
        a.position_authority.clone(),
        a.position.clone(),
        a.position_token_account.clone(),
        a.token_owner_account_a.clone(),
        a.token_owner_account_b.clone(),
        a.token_vault_a.clone(),
        a.token_vault_b.clone(),
        a.tick_array_lower.clone(),
        a.tick_array_upper.clone(),
    ];
    call(a.program, metas, data, &infos, signer_seeds)
}

/// `increase_liquidity(liquidity_amount, token_max_a, token_max_b)`, signed by the vault.
pub fn increase_liquidity(
    a: ModifyLiquidityAccounts,
    liquidity: u128,
    token_max_a: u64,
    token_max_b: u64,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    modify_liquidity(
        INCREASE_LIQUIDITY,
        a,
        liquidity,
        token_max_a,
        token_max_b,
        signer_seeds,
    )
}

/// `decrease_liquidity(liquidity_amount, token_min_a, token_min_b)`, signed by the vault.
pub fn decrease_liquidity(
    a: ModifyLiquidityAccounts,
    liquidity: u128,
    token_min_a: u64,
    token_min_b: u64,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    modify_liquidity(
        DECREASE_LIQUIDITY,
        a,
        liquidity,
        token_min_a,
        token_min_b,
        signer_seeds,
    )
}

pub struct CollectFeesAccounts<'a, 'info> {
    pub program: &'a AccountInfo<'info>,
    pub whirlpool: &'a AccountInfo<'info>,
    pub position_authority: &'a AccountInfo<'info>,
    pub position: &'a AccountInfo<'info>,
    pub position_token_account: &'a AccountInfo<'info>,
    pub token_owner_account_a: &'a AccountInfo<'info>,
    pub token_vault_a: &'a AccountInfo<'info>,
    pub token_owner_account_b: &'a AccountInfo<'info>,
    pub token_vault_b: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
}

/// `collect_fees()`, signed by the vault; fees go to the vault's token accounts.
pub fn collect_fees(a: CollectFeesAccounts, signer_seeds: &[&[&[u8]]]) -> Result<()> {
    let metas = vec![
        AccountMeta::new_readonly(*a.whirlpool.key, false),
        AccountMeta::new_readonly(*a.position_authority.key, true),
        AccountMeta::new(*a.position.key, false),
        AccountMeta::new_readonly(*a.position_token_account.key, false),
        AccountMeta::new(*a.token_owner_account_a.key, false),
        AccountMeta::new(*a.token_vault_a.key, false),
        AccountMeta::new(*a.token_owner_account_b.key, false),
        AccountMeta::new(*a.token_vault_b.key, false),
        AccountMeta::new_readonly(*a.token_program.key, false),
    ];
    let infos = [
        a.whirlpool.clone(),
        a.position_authority.clone(),
        a.position.clone(),
        a.position_token_account.clone(),
        a.token_owner_account_a.clone(),
        a.token_vault_a.clone(),
        a.token_owner_account_b.clone(),
        a.token_vault_b.clone(),
        a.token_program.clone(),
    ];
    call(
        a.program,
        metas,
        data(COLLECT_FEES, &[]),
        &infos,
        signer_seeds,
    )
}

pub struct ClosePositionAccounts<'a, 'info> {
    pub program: &'a AccountInfo<'info>,
    pub position_authority: &'a AccountInfo<'info>,
    pub receiver: &'a AccountInfo<'info>,
    pub position: &'a AccountInfo<'info>,
    pub position_mint: &'a AccountInfo<'info>,
    pub position_token_account: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
}

/// `close_position()`, signed by the vault: burns the NFT and returns the rent to `receiver`.
pub fn close_position(a: ClosePositionAccounts, signer_seeds: &[&[&[u8]]]) -> Result<()> {
    let metas = vec![
        AccountMeta::new_readonly(*a.position_authority.key, true),
        AccountMeta::new(*a.receiver.key, false),
        AccountMeta::new(*a.position.key, false),
        AccountMeta::new(*a.position_mint.key, false),
        AccountMeta::new(*a.position_token_account.key, false),
        AccountMeta::new_readonly(*a.token_program.key, false),
    ];
    let infos = [
        a.position_authority.clone(),
        a.receiver.clone(),
        a.position.clone(),
        a.position_mint.clone(),
        a.position_token_account.clone(),
        a.token_program.clone(),
    ];
    call(
        a.program,
        metas,
        data(CLOSE_POSITION, &[]),
        &infos,
        signer_seeds,
    )
}

pub struct SwapAccounts<'a, 'info> {
    pub program: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
    pub token_authority: &'a AccountInfo<'info>,
    pub whirlpool: &'a AccountInfo<'info>,
    pub token_owner_account_a: &'a AccountInfo<'info>,
    pub token_vault_a: &'a AccountInfo<'info>,
    pub token_owner_account_b: &'a AccountInfo<'info>,
    pub token_vault_b: &'a AccountInfo<'info>,
    pub tick_array_0: &'a AccountInfo<'info>,
    pub tick_array_1: &'a AccountInfo<'info>,
    pub tick_array_2: &'a AccountInfo<'info>,
    pub oracle: &'a AccountInfo<'info>,
}

/// `swap(amount, other_amount_threshold, sqrt_price_limit, amount_specified_is_input, a_to_b)`, signed by the vault.
pub fn swap(
    a: SwapAccounts,
    amount: u64,
    other_amount_threshold: u64,
    sqrt_price_limit: u128,
    a_to_b: bool,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    let metas = vec![
        AccountMeta::new_readonly(*a.token_program.key, false),
        AccountMeta::new_readonly(*a.token_authority.key, true),
        AccountMeta::new(*a.whirlpool.key, false),
        AccountMeta::new(*a.token_owner_account_a.key, false),
        AccountMeta::new(*a.token_vault_a.key, false),
        AccountMeta::new(*a.token_owner_account_b.key, false),
        AccountMeta::new(*a.token_vault_b.key, false),
        AccountMeta::new(*a.tick_array_0.key, false),
        AccountMeta::new(*a.tick_array_1.key, false),
        AccountMeta::new(*a.tick_array_2.key, false),
        // Writable so pools with an adaptive fee can update it; Orca ignores it otherwise.
        AccountMeta::new(*a.oracle.key, false),
    ];
    let data = data(
        SWAP,
        &[
            &amount.to_le_bytes(),
            &other_amount_threshold.to_le_bytes(),
            &sqrt_price_limit.to_le_bytes(),
            &[1u8], // amount_specified_is_input: the vault always swaps an exact input
            &[u8::from(a_to_b)],
        ],
    );
    let infos = [
        a.token_program.clone(),
        a.token_authority.clone(),
        a.whirlpool.clone(),
        a.token_owner_account_a.clone(),
        a.token_vault_a.clone(),
        a.token_owner_account_b.clone(),
        a.token_vault_b.clone(),
        a.tick_array_0.clone(),
        a.tick_array_1.clone(),
        a.tick_array_2.clone(),
        a.oracle.clone(),
    ];
    call(a.program, metas, data, &infos, signer_seeds)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    fn disc(prefix: &str, name: &str) -> [u8; 8] {
        let hash = Sha256::digest(format!("{prefix}:{name}").as_bytes());
        hash[..8].try_into().unwrap()
    }

    #[test]
    fn discriminators_match_anchor_names() {
        assert_eq!(OPEN_POSITION, disc("global", "open_position"));
        assert_eq!(INCREASE_LIQUIDITY, disc("global", "increase_liquidity"));
        assert_eq!(DECREASE_LIQUIDITY, disc("global", "decrease_liquidity"));
        assert_eq!(COLLECT_FEES, disc("global", "collect_fees"));
        assert_eq!(CLOSE_POSITION, disc("global", "close_position"));
        assert_eq!(SWAP, disc("global", "swap"));
        assert_eq!(WHIRLPOOL_DISCRIMINATOR, disc("account", "Whirlpool"));
        assert_eq!(POSITION_DISCRIMINATOR, disc("account", "Position"));
    }
}
