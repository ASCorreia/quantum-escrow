use anchor_lang::prelude::*;

#[error_code]
pub enum EscrowError {
    #[msg("Token amounts must be greater than zero")]
    ZeroAmount,
    #[msg("Only the maker of this escrow can do that")]
    NotMaker,
    #[msg("Only the taker named in this escrow can take it")]
    NotTaker,
    #[msg("This is not the mint recorded in the escrow")]
    WrongMint,
}
