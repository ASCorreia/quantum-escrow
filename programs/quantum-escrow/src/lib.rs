pub mod constants;
pub mod error;
pub mod instructions;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("DQgScpGe1dsyCVpRAvmYzNnDQBXTF4iD7P2zCKHGdtD5");

#[program]
pub mod quantum_escrow {
    use super::*;

    /// The maker deposits `deposit` of token A and asks `receive` of token B
    /// from one named taker.
    pub fn make(ctx: Context<Make>, seed: u64, deposit: u64, receive: u64) -> Result<()> {
        crate::instructions::make::handle_make(ctx, seed, deposit, receive)
    }

    /// The named taker signs, pays token B to the maker and receives the
    /// deposited token A.
    pub fn take(ctx: Context<Take>) -> Result<()> {
        crate::instructions::take::handle_take(ctx)
    }

    /// The maker cancels an escrow that has not been taken and gets the
    /// deposit back.
    pub fn refund(ctx: Context<Refund>) -> Result<()> {
        crate::instructions::refund::handle_refund(ctx)
    }
}
