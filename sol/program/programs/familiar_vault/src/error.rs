use anchor_lang::prelude::*;

/// The first five names are shown in the app as they are ("familiar_vault · OverTierLimit"); keep them and their order.
#[error_code]
pub enum FamiliarError {
    #[msg("Over the tier limit for this job; the owner must sign")]
    OverTierLimit,
    #[msg("The job's cooldown has not ended")]
    CooldownActive,
    #[msg("The vault only calls Orca Whirlpool and SPL Stake Pool")]
    ProgramNotAllowed,
    #[msg("The reference price is too old (or missing); the owner must sign")]
    StaleReference,
    #[msg("Changing the range width needs the owner")]
    WidthNeedsOwner,
    #[msg("The pool price is too far from the reference price")]
    ReferenceMismatch,
    #[msg("Signer is neither the vault owner nor its agent")]
    Unauthorized,
    #[msg("Only the vault owner can do this")]
    OwnerOnly,
    #[msg("The owner paused the agent")]
    AgentPaused,
    #[msg("Tiers run from 0 to 3")]
    InvalidTier,
    #[msg("The agent raises a tier one step at a time, up to the owner's cap")]
    TierRaiseNotAllowed,
    #[msg("Only the owner raises a cap")]
    CapRaiseNeedsOwner,
    #[msg("This job cannot do that")]
    InvalidJob,
    #[msg("Setting out of range")]
    InvalidSettings,
    #[msg("The vault already holds a position; close it first")]
    PositionAlreadyOpen,
    #[msg("The vault holds no position")]
    NoOpenPosition,
    #[msg("Not the vault's position")]
    WrongPosition,
    #[msg("Not the vault's pool")]
    WrongPool,
    #[msg("Not the vault's token account")]
    WrongTokenAccount,
    #[msg("The pool has no SOL side")]
    NotSolPool,
    #[msg("The vault has no stake pool")]
    StakePoolNotSet,
    #[msg("Received less than the minimum")]
    SlippageExceeded,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("An LP swap runs once per range move, between closing the old position and opening the new one")]
    LpSwapOutsideMove,
}
