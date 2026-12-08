//! The checks an agent action must pass. The owner's own actions skip them.
//!
//! Order, so the error an action hits first is predictable:
//! paused (in `Vault::active_actor`) -> program allowlist (account constraints) -> reference -> tier 0 -> cooldown
//! -> range width -> range shift -> share of the vault.

use anchor_lang::prelude::*;

use crate::constants::*;
use crate::error::FamiliarError;
use crate::math;
use crate::state::{Job, JobState, Reference};

/// The reference must exist, be no older than `max_age_secs` (and not from the future beyond clock skew), and the
/// pool price must be within `max_deviation_bps` of it. Returns the reference sqrt price.
pub fn check_reference(
    reference: Option<Reference>,
    now: i64,
    max_age_secs: u32,
    pool_sqrt_price: u128,
    max_deviation_bps: u16,
) -> Result<u128> {
    let reference = reference.ok_or(FamiliarError::StaleReference)?;
    if reference.observed_at > now.saturating_add(MAX_REFERENCE_CLOCK_SKEW_SECS) {
        return err!(FamiliarError::StaleReference);
    }
    if now.saturating_sub(reference.observed_at) > i64::from(max_age_secs) {
        return err!(FamiliarError::StaleReference);
    }
    if !math::within_deviation(pool_sqrt_price, reference.sqrt_price_x64, max_deviation_bps) {
        return err!(FamiliarError::ReferenceMismatch);
    }
    Ok(reference.sqrt_price_x64)
}

/// Tier 0 means nothing alone; otherwise the job's cooldown since its last action must have passed.
pub fn check_tier_and_cooldown(state: &JobState, now: i64) -> Result<()> {
    if state.tier == 0 {
        return err!(FamiliarError::OverTierLimit);
    }
    if state.last_action_at != 0 && now < state.ready_at() {
        return err!(FamiliarError::CooldownActive);
    }
    Ok(())
}

/// The agent keeps the width of the last range and shifts it at most `LP_SHIFT_MULTIPLE[tier]` widths.
/// With no range yet, the first placement is the owner's.
pub fn check_range(has_range: bool, from: (i32, i32), to: (i32, i32), tier: u8) -> Result<()> {
    if !has_range {
        return err!(FamiliarError::WidthNeedsOwner);
    }
    let width = i64::from(from.1) - i64::from(from.0);
    let new_width = i64::from(to.1) - i64::from(to.0);
    if new_width != width {
        return err!(FamiliarError::WidthNeedsOwner);
    }
    let shift = (i64::from(to.0) - i64::from(from.0)).abs();
    let max_shift = width * i64::from(LP_SHIFT_MULTIPLE[usize::from(tier.min(MAX_TIER))]);
    if shift > max_shift {
        return err!(FamiliarError::OverTierLimit);
    }
    Ok(())
}

/// `value` (token B raw units, rounded up) may be at most the job's tier share of `vault_value` (rounded down).
pub fn check_share(job: Job, tier: u8, value: u128, vault_value: u128) -> Result<()> {
    if !math::within_share(value, vault_value, job.share_bps(tier)) {
        return err!(FamiliarError::OverTierLimit);
    }
    Ok(())
}

/// An agent deposit into the pool (`value`, rounded up) may be at most what the move's close took out (`budget`) plus
/// the LP tier share of the vault's value.
pub fn check_deposit(tier: u8, value: u128, vault_value: u128, budget: u128) -> Result<()> {
    if !math::within_share_plus(value, vault_value, Job::Lp.share_bps(tier), budget) {
        return err!(FamiliarError::OverTierLimit);
    }
    Ok(())
}

/// The agent raises a tier one step at a time up to the cap, and lowers it freely. The owner sets any tier.
/// The agent raises a job one step at a time up to the cap, and only once the job's cooldown has passed; the
/// handler then starts the new tier's cooldown. So raises cannot be chained in one transaction, and a raise cannot
/// cut a running cooldown short. Lowering is always allowed.
pub fn check_agent_tier_change(state: &JobState, new_tier: u8, now: i64) -> Result<()> {
    if new_tier > MAX_TIER {
        return err!(FamiliarError::InvalidTier);
    }
    if new_tier > state.tier {
        if new_tier != state.tier + 1 || new_tier > state.cap {
            return err!(FamiliarError::TierRaiseNotAllowed);
        }
        if now < state.ready_at() {
            return err!(FamiliarError::CooldownActive);
        }
    }
    Ok(())
}

/// The LST must not be one of the pool's own tokens: its account would then be token A or B, counted twice.
pub fn check_lst_mint(lst_mint: &Pubkey, mint_a: &Pubkey, mint_b: &Pubkey) -> Result<()> {
    if lst_mint == mint_a || lst_mint == mint_b {
        return err!(FamiliarError::WrongPool);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(tier: u8, cap: u8, last: i64) -> JobState {
        JobState {
            tier,
            cap,
            cooldowns: [1_800, 900, 300],
            last_action_at: last,
        }
    }

    fn code(result: Result<impl Sized>) -> u32 {
        match result {
            Err(anchor_lang::error::Error::AnchorError(e)) => e.error_code_number,
            Err(other) => panic!("unexpected error {other:?}"),
            Ok(_) => 0,
        }
    }

    fn n(e: FamiliarError) -> u32 {
        e as u32 + anchor_lang::error::ERROR_CODE_OFFSET
    }

    #[test]
    fn named_errors_keep_their_codes() {
        assert_eq!(n(FamiliarError::OverTierLimit), 6000);
        assert_eq!(n(FamiliarError::CooldownActive), 6001);
        assert_eq!(n(FamiliarError::ProgramNotAllowed), 6002);
        assert_eq!(n(FamiliarError::StaleReference), 6003);
        assert_eq!(n(FamiliarError::WidthNeedsOwner), 6004);
    }

    #[test]
    fn reference() {
        let q = 1u128 << 64;
        let r = |at| {
            Some(Reference {
                sqrt_price_x64: q,
                observed_at: at,
            })
        };
        assert_eq!(code(check_reference(r(1_000), 1_100, 120, q, 200)), 0);
        assert_eq!(
            code(check_reference(r(1_000), 1_121, 120, q, 200)),
            n(FamiliarError::StaleReference)
        );
        assert_eq!(
            code(check_reference(r(2_000), 1_000, 120, q, 200)),
            n(FamiliarError::StaleReference)
        );
        assert_eq!(
            code(check_reference(None, 1_000, 120, q, 200)),
            n(FamiliarError::StaleReference)
        );
        assert_eq!(
            code(check_reference(r(1_000), 1_000, 120, q * 2, 200)),
            n(FamiliarError::ReferenceMismatch)
        );
    }

    #[test]
    fn tier_and_cooldown() {
        assert_eq!(
            code(check_tier_and_cooldown(&job(0, 3, 0), 10_000)),
            n(FamiliarError::OverTierLimit)
        );
        assert_eq!(code(check_tier_and_cooldown(&job(2, 3, 0), 10_000)), 0);
        assert_eq!(
            code(check_tier_and_cooldown(&job(2, 3, 9_500), 10_000)),
            n(FamiliarError::CooldownActive)
        );
        assert_eq!(code(check_tier_and_cooldown(&job(2, 3, 9_100), 10_000)), 0);
        assert_eq!(
            code(check_tier_and_cooldown(&job(1, 3, 9_100), 10_000)),
            n(FamiliarError::CooldownActive)
        );
    }

    #[test]
    fn range() {
        assert_eq!(
            code(check_range(false, (0, 100), (0, 100), 3)),
            n(FamiliarError::WidthNeedsOwner)
        );
        assert_eq!(
            code(check_range(true, (0, 100), (0, 90), 3)),
            n(FamiliarError::WidthNeedsOwner)
        );
        assert_eq!(
            code(check_range(true, (0, 100), (10, 120), 3)),
            n(FamiliarError::WidthNeedsOwner)
        );
        assert_eq!(code(check_range(true, (0, 100), (200, 300), 2)), 0);
        assert_eq!(
            code(check_range(true, (0, 100), (-201, -101), 2)),
            n(FamiliarError::OverTierLimit)
        );
        assert_eq!(code(check_range(true, (0, 100), (100, 200), 1)), 0);
    }

    #[test]
    fn deposit() {
        // LP tier 1: 10% of 1_000 on top of a 500 budget.
        assert_eq!(code(check_deposit(1, 600, 1_000, 500)), 0);
        assert_eq!(
            code(check_deposit(1, 601, 1_000, 500)),
            n(FamiliarError::OverTierLimit)
        );
        assert_eq!(code(check_deposit(1, 100, 1_000, 0)), 0);
        assert_eq!(
            code(check_deposit(0, 1, 1_000, 0)),
            n(FamiliarError::OverTierLimit)
        );
    }

    #[test]
    fn share() {
        assert_eq!(code(check_share(Job::Rebalance, 1, 100, 1_000)), 0);
        assert_eq!(
            code(check_share(Job::Rebalance, 1, 101, 1_000)),
            n(FamiliarError::OverTierLimit)
        );
        assert_eq!(code(check_share(Job::Lst, 2, 100, 1_000)), 0);
        assert_eq!(
            code(check_share(Job::Lst, 1, 51, 1_000)),
            n(FamiliarError::OverTierLimit)
        );
    }

    #[test]
    fn agent_tier_change() {
        let now = 10_000;
        assert_eq!(code(check_agent_tier_change(&job(1, 2, 0), 2, now)), 0);
        assert_eq!(
            code(check_agent_tier_change(&job(1, 3, 0), 3, now)),
            n(FamiliarError::TierRaiseNotAllowed)
        );
        assert_eq!(
            code(check_agent_tier_change(&job(2, 2, 0), 3, now)),
            n(FamiliarError::TierRaiseNotAllowed)
        );
        assert_eq!(code(check_agent_tier_change(&job(3, 3, 0), 0, now)), 0);
        assert_eq!(
            code(check_agent_tier_change(&job(1, 3, 0), 4, now)),
            n(FamiliarError::InvalidTier)
        );
        // Tier 1 acted 5 minutes ago (30-minute cooldown): no raise until the cooldown passes, lowering is fine.
        let acted = job(1, 3, now - 300);
        assert_eq!(
            code(check_agent_tier_change(&acted, 2, now)),
            n(FamiliarError::CooldownActive)
        );
        assert_eq!(
            code(check_agent_tier_change(&acted, 2, now - 300 + 1_800)),
            0
        );
        assert_eq!(code(check_agent_tier_change(&acted, 0, now)), 0);
        // A raise just now (tier 2, 15 minutes) holds the next one.
        assert_eq!(
            code(check_agent_tier_change(&job(2, 3, now), 3, now + 899)),
            n(FamiliarError::CooldownActive)
        );
        assert_eq!(
            code(check_agent_tier_change(&job(2, 3, now), 3, now + 900)),
            0
        );
        // From tier 0 there is no cooldown to wait for.
        assert_eq!(code(check_agent_tier_change(&job(0, 1, now), 1, now)), 0);
    }

    #[test]
    fn lst_mint() {
        let (a, b, lst) = (
            Pubkey::new_unique(),
            Pubkey::new_unique(),
            Pubkey::new_unique(),
        );
        assert_eq!(code(check_lst_mint(&lst, &a, &b)), 0);
        assert_eq!(
            code(check_lst_mint(&a, &a, &b)),
            n(FamiliarError::WrongPool)
        );
        assert_eq!(
            code(check_lst_mint(&b, &a, &b)),
            n(FamiliarError::WrongPool)
        );
    }
}
