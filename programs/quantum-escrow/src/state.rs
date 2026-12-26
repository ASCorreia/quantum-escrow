use anchor_lang::prelude::*;

/// One escrow: the maker has deposited some of token A in the vault and wants
/// `receive` of token B from `taker` in exchange.
///
/// `maker` and `taker` are plain 32-byte addresses. Either can be an Ed25519
/// key or a typed signer such as ML-DSA-44 (SIMD-0759); the program cannot
/// tell and does not need to.
#[account]
#[derive(InitSpace)]
pub struct Escrow {
    /// Chosen by the maker so one maker can have many escrows.
    pub seed: u64,
    /// The authority: deposits token A and is the only one who can refund.
    pub maker: Pubkey,
    /// The only address allowed to take the escrow. It must sign `take`.
    pub taker: Pubkey,
    /// Mint of the token the maker deposited. The vault holds the amount.
    pub mint_a: Pubkey,
    /// Mint of the token the maker wants.
    pub mint_b: Pubkey,
    /// Amount of token B the taker must pay the maker.
    pub receive: u64,
    pub bump: u8,
}
