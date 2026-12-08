//! Price and amount math for valuing the vault, in the pool's units (Q64.64 sqrt prices, raw token amounts).
//!
//! `sqrt_price_from_tick_index` and the amount deltas follow Orca Whirlpools
//! (https://github.com/orca-so/whirlpools, programs/whirlpool/src/math, Apache-2.0), so the vault values a
//! position the way the pool does.

use crate::constants::BPS;

#[allow(
    clippy::manual_div_ceil,
    clippy::assign_op_pattern,
    clippy::ptr_offset_with_cast
)]
mod wide {
    uint::construct_uint! {
        pub struct U256(4);
    }
    uint::construct_uint! {
        pub struct U512(8);
    }
}
pub use wide::{U256, U512};

pub const MIN_SQRT_PRICE_X64: u128 = 4_295_048_016;
pub const MAX_SQRT_PRICE_X64: u128 = 79_226_673_515_401_279_992_447_579_055;
pub const MIN_TICK_INDEX: i32 = -443_636;
pub const MAX_TICK_INDEX: i32 = 443_636;

const U128_MAX: u128 = u128::MAX;

fn mul_shift_96(n0: u128, n1: u128) -> u128 {
    // Both factors are below 2^128 and the product's top bits stay below 2^224, so the shifted result fits.
    ((U256::from(n0) * U256::from(n1)) >> 96).low_u128()
}

/// Square root of 1.0001^tick, Q64.64. Valid for ticks within `MIN_TICK_INDEX..=MAX_TICK_INDEX`.
pub fn sqrt_price_from_tick_index(tick: i32) -> u128 {
    if tick >= 0 {
        sqrt_price_positive_tick(tick)
    } else {
        sqrt_price_negative_tick(tick)
    }
}

fn sqrt_price_positive_tick(tick: i32) -> u128 {
    let mut ratio: u128 = if tick & 1 != 0 {
        79232123823359799118286999567
    } else {
        79228162514264337593543950336
    };
    const STEPS: [(i32, u128); 18] = [
        (2, 79236085330515764027303304731),
        (4, 79244008939048815603706035061),
        (8, 79259858533276714757314932305),
        (16, 79291567232598584799939703904),
        (32, 79355022692464371645785046466),
        (64, 79482085999252804386437311141),
        (128, 79736823300114093921829183326),
        (256, 80248749790819932309965073892),
        (512, 81282483887344747381513967011),
        (1024, 83390072131320151908154831281),
        (2048, 87770609709833776024991924138),
        (4096, 97234110755111693312479820773),
        (8192, 119332217159966728226237229890),
        (16384, 179736315981702064433883588727),
        (32768, 407748233172238350107850275304),
        (65536, 2098478828474011932436660412517),
        (131072, 55581415166113811149459800483533),
        (262144, 38992368544603139932233054999993551),
    ];
    for (bit, factor) in STEPS {
        if tick & bit != 0 {
            ratio = mul_shift_96(ratio, factor);
        }
    }
    ratio >> 32
}

fn sqrt_price_negative_tick(tick: i32) -> u128 {
    let abs_tick = tick.abs();
    let mut ratio: u128 = if abs_tick & 1 != 0 {
        18445821805675392311
    } else {
        18446744073709551616
    };
    const STEPS: [(i32, u128); 18] = [
        (2, 18444899583751176498),
        (4, 18443055278223354162),
        (8, 18439367220385604838),
        (16, 18431993317065449817),
        (32, 18417254355718160513),
        (64, 18387811781193591352),
        (128, 18329067761203520168),
        (256, 18212142134806087854),
        (512, 17980523815641551639),
        (1024, 17526086738831147013),
        (2048, 16651378430235024244),
        (4096, 15030750278693429944),
        (8192, 12247334978882834399),
        (16384, 8131365268884726200),
        (32768, 3584323654723342297),
        (65536, 696457651847595233),
        (131072, 26294789957452057),
        (262144, 37481735321082),
    ];
    for (bit, factor) in STEPS {
        if abs_tick & bit != 0 {
            // ratio <= 2^64 and factor < 2^64, so the product fits u128.
            ratio = (ratio * factor) >> 64;
        }
    }
    ratio
}

fn ordered(a: u128, b: u128) -> (u128, u128) {
    if a > b {
        (b, a)
    } else {
        (a, b)
    }
}

/// Token A for `liquidity` between two sqrt prices: L * (upper - lower) * 2^64 / (upper * lower).
pub fn amount_a_delta(
    sqrt_price_0: u128,
    sqrt_price_1: u128,
    liquidity: u128,
    round_up: bool,
) -> Option<u64> {
    let (lower, upper) = ordered(sqrt_price_0, sqrt_price_1);
    if lower == 0 {
        return None;
    }
    let product = U256::from(liquidity) * U256::from(upper - lower);
    if product.bits() > 192 {
        return None;
    }
    let numerator = product << 64;
    let denominator = U256::from(upper) * U256::from(lower);
    let (quotient, remainder) = numerator.div_mod(denominator);
    let result = if round_up && !remainder.is_zero() {
        quotient + U256::one()
    } else {
        quotient
    };
    if result > U256::from(u64::MAX) {
        return None;
    }
    Some(result.low_u64())
}

/// Token B for `liquidity` between two sqrt prices: L * (upper - lower) / 2^64.
pub fn amount_b_delta(
    sqrt_price_0: u128,
    sqrt_price_1: u128,
    liquidity: u128,
    round_up: bool,
) -> Option<u64> {
    let (lower, upper) = ordered(sqrt_price_0, sqrt_price_1);
    let product = U256::from(liquidity) * U256::from(upper - lower);
    let mut result = product >> 64;
    if round_up && !(product & U256::from(u64::MAX)).is_zero() {
        result += U256::one();
    }
    if result > U256::from(u64::MAX) {
        return None;
    }
    Some(result.low_u64())
}

/// Tokens a position holds at the pool's current price (uncollected fees excluded), rounded down.
/// Follows Orca: below the range all token A, above it all token B.
pub fn position_amounts(
    liquidity: u128,
    tick_lower: i32,
    tick_upper: i32,
    sqrt_price: u128,
    tick_current: i32,
) -> Option<(u64, u64)> {
    if liquidity == 0 {
        return Some((0, 0));
    }
    let lower = sqrt_price_from_tick_index(tick_lower);
    let upper = sqrt_price_from_tick_index(tick_upper);
    if tick_current < tick_lower {
        Some((amount_a_delta(lower, upper, liquidity, false)?, 0))
    } else if tick_current < tick_upper {
        Some((
            amount_a_delta(sqrt_price, upper, liquidity, false)?,
            amount_b_delta(lower, sqrt_price, liquidity, false)?,
        ))
    } else {
        Some((0, amount_b_delta(lower, upper, liquidity, false)?))
    }
}

/// Value of `amount_a` token A in token B raw units at `sqrt_price`: amount * sqrt^2 / 2^128, rounded as asked.
pub fn a_in_b(amount_a: u64, sqrt_price: u128, round_up: bool) -> Option<u128> {
    let sqrt = U512::from(sqrt_price);
    let product = U512::from(amount_a) * sqrt * sqrt;
    let mut value = product >> 128;
    if round_up && !(product & ((U512::one() << 128) - U512::one())).is_zero() {
        value += U512::one();
    }
    if value > U512::from(U128_MAX) {
        return None;
    }
    Some(value.low_u128())
}

/// True when the pool price is within `max_bps` of the reference price (prices, not square roots).
pub fn within_deviation(pool_sqrt_price: u128, reference_sqrt_price: u128, max_bps: u16) -> bool {
    // Outside the prices a pool can have, it cannot match (and the products below stay within U256).
    let bounds = MIN_SQRT_PRICE_X64..=MAX_SQRT_PRICE_X64;
    if !bounds.contains(&reference_sqrt_price) || !bounds.contains(&pool_sqrt_price) {
        return false;
    }
    let pool = U256::from(pool_sqrt_price) * U256::from(pool_sqrt_price) * U256::from(BPS);
    let reference = U256::from(reference_sqrt_price) * U256::from(reference_sqrt_price);
    let max = u64::from(max_bps).min(BPS);
    pool <= reference * U256::from(BPS + max) && pool >= reference * U256::from(BPS - max)
}

/// Sqrt prices `max_bps` (in price) below and above the reference, clamped to the pool's bounds.
pub fn sqrt_price_band(reference_sqrt_price: u128, max_bps: u16) -> (u128, u128) {
    let reference_sqrt_price = reference_sqrt_price.clamp(MIN_SQRT_PRICE_X64, MAX_SQRT_PRICE_X64);
    let reference = U256::from(reference_sqrt_price) * U256::from(reference_sqrt_price);
    let max = u64::from(max_bps).min(BPS);
    let lower = (reference * U256::from(BPS - max) / U256::from(BPS)).integer_sqrt();
    let upper = (reference * U256::from(BPS + max) / U256::from(BPS)).integer_sqrt();
    let clamp = |v: U256| -> u128 {
        if v > U256::from(MAX_SQRT_PRICE_X64) {
            MAX_SQRT_PRICE_X64
        } else {
            v.low_u128().max(MIN_SQRT_PRICE_X64)
        }
    };
    (clamp(lower), clamp(upper))
}

/// True when `value` is at most `share_bps` of `total`.
pub fn within_share(value: u128, total: u128, share_bps: u16) -> bool {
    within_share_plus(value, total, share_bps, 0)
}

/// `value <= extra + total * share_bps / BPS`, without rounding or overflow.
pub fn within_share_plus(value: u128, total: u128, share_bps: u16, extra: u128) -> bool {
    U256::from(value) * U256::from(BPS)
        <= U256::from(total) * U256::from(share_bps) + U256::from(extra) * U256::from(BPS)
}

/// `amount * numerator / denominator`, rounded down.
pub fn mul_div_floor(amount: u64, numerator: u64, denominator: u64) -> Option<u64> {
    if denominator == 0 {
        return None;
    }
    let value = u128::from(amount) * u128::from(numerator) / u128::from(denominator);
    u64::try_from(value).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const Q64: u128 = 1 << 64;

    #[test]
    fn tick_zero_is_one() {
        assert_eq!(sqrt_price_from_tick_index(0), Q64);
    }

    #[test]
    fn tick_bounds_match_orca() {
        assert_eq!(
            sqrt_price_from_tick_index(MAX_TICK_INDEX),
            MAX_SQRT_PRICE_X64
        );
        assert_eq!(
            sqrt_price_from_tick_index(MIN_TICK_INDEX),
            MIN_SQRT_PRICE_X64
        );
    }

    #[test]
    fn ticks_are_monotonic() {
        let mut previous = 0;
        for tick in (-30_000..30_000).step_by(997) {
            let price = sqrt_price_from_tick_index(tick);
            assert!(price > previous);
            previous = price;
        }
    }

    #[test]
    fn a_in_b_at_price_one() {
        assert_eq!(a_in_b(1_000, Q64, false), Some(1_000));
        assert_eq!(a_in_b(1_000, Q64, true), Some(1_000));
    }

    #[test]
    fn a_in_b_rounds_in_the_asked_direction() {
        // sqrt price 1.5 -> price 2.25
        let sqrt = Q64 + Q64 / 2;
        assert_eq!(a_in_b(3, sqrt, false), Some(6));
        assert_eq!(a_in_b(3, sqrt, true), Some(7));
    }

    #[test]
    fn deviation_band() {
        let reference = Q64; // price 1
        assert!(within_deviation(Q64, reference, 100));
        // sqrt(1.0099) ~ 1.004937; sqrt(1.0101) ~ 1.005037
        let inside = Q64 + Q64 / 1_000 * 4; // price ~1.008
        let outside = Q64 + Q64 / 1_000 * 6; // price ~1.012
        assert!(within_deviation(inside, reference, 100));
        assert!(!within_deviation(outside, reference, 100));
        assert!(!within_deviation(Q64, 0, 100));
        let (lower, upper) = sqrt_price_band(reference, 100);
        assert!(within_deviation(lower + 1, reference, 100));
        assert!(within_deviation(upper, reference, 100));
        assert!(lower < Q64 && upper > Q64);
        // A reference no pool can have is a mismatch, not an overflow.
        assert!(!within_deviation(Q64, u128::MAX, 100));
        assert!(!within_deviation(
            MAX_SQRT_PRICE_X64,
            MAX_SQRT_PRICE_X64 + 1,
            10_000
        ));
        assert!(within_deviation(
            MAX_SQRT_PRICE_X64,
            MAX_SQRT_PRICE_X64,
            10_000
        ));
        assert_eq!(sqrt_price_band(u128::MAX, 10_000).1, MAX_SQRT_PRICE_X64);
        assert_eq!(sqrt_price_band(1, 100).0, MIN_SQRT_PRICE_X64);
    }

    #[test]
    fn position_amounts_follow_the_range() {
        let liquidity = 1_000_000_000u128;
        let (lo, hi) = (-1_000, 1_000);
        // Below the range: all A.
        let (a, b) = position_amounts(
            liquidity,
            lo,
            hi,
            sqrt_price_from_tick_index(-2_000),
            -2_000,
        )
        .unwrap();
        assert!(a > 0 && b == 0);
        // Above: all B.
        let (a, b) =
            position_amounts(liquidity, lo, hi, sqrt_price_from_tick_index(2_000), 2_000).unwrap();
        assert!(a == 0 && b > 0);
        // In range at price 1: about even.
        let (a, b) = position_amounts(liquidity, lo, hi, Q64, 0).unwrap();
        assert!(a > 0 && b > 0);
        assert!(a.abs_diff(b) <= 1);
    }

    #[test]
    fn share() {
        assert!(within_share(1_000, 10_000, 1_000));
        assert!(!within_share(1_001, 10_000, 1_000));
        assert!(within_share(0, 0, 0));
        assert!(!within_share(1, 0, 5_000));
    }
}
