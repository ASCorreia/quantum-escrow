use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    close_account, transfer_checked, CloseAccount, Mint, TokenAccount, TokenInterface,
    TransferChecked,
};

use crate::{constants::*, error::EscrowError, state::Escrow};

#[derive(Accounts)]
pub struct Refund<'info> {
    /// Must be the maker of the escrow, and must sign.
    #[account(mut)]
    pub maker: Signer<'info>,
    #[account(mint::token_program = token_program)]
    pub mint_a: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        mut,
        close = maker,
        has_one = maker @ EscrowError::NotMaker,
        has_one = mint_a @ EscrowError::WrongMint,
        seeds = [ESCROW_SEED, maker.key().as_ref(), escrow.seed.to_le_bytes().as_ref()],
        bump = escrow.bump
    )]
    pub escrow: Box<Account<'info, Escrow>>,
    #[account(
        mut,
        associated_token::mint = mint_a,
        associated_token::authority = escrow,
        associated_token::token_program = token_program
    )]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut,
        associated_token::mint = mint_a,
        associated_token::authority = maker,
        associated_token::token_program = token_program
    )]
    pub maker_ata_a: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

/// Returns the deposit to the maker and closes the vault and the escrow.
pub fn handle_refund(ctx: Context<Refund>) -> Result<()> {
    let accounts = &ctx.accounts;
    let token_program = accounts.token_program.key();
    let seed = accounts.escrow.seed.to_le_bytes();
    let bump = [accounts.escrow.bump];
    let signer_seeds: &[&[&[u8]]] = &[&[ESCROW_SEED, accounts.maker.key.as_ref(), &seed, &bump]];

    transfer_checked(
        CpiContext::new_with_signer(
            token_program,
            TransferChecked {
                from: accounts.vault.to_account_info(),
                mint: accounts.mint_a.to_account_info(),
                to: accounts.maker_ata_a.to_account_info(),
                authority: accounts.escrow.to_account_info(),
            },
            signer_seeds,
        ),
        accounts.vault.amount,
        accounts.mint_a.decimals,
    )?;

    close_account(CpiContext::new_with_signer(
        token_program,
        CloseAccount {
            account: accounts.vault.to_account_info(),
            destination: accounts.maker.to_account_info(),
            authority: accounts.escrow.to_account_info(),
        },
        signer_seeds,
    ))
}
