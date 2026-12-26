use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token_interface::{
        close_account, transfer_checked, CloseAccount, Mint, TokenAccount, TokenInterface,
        TransferChecked,
    },
};

use crate::{constants::*, error::EscrowError, state::Escrow};

#[derive(Accounts)]
pub struct Take<'info> {
    /// Must be the taker named in the escrow, and must sign.
    #[account(mut)]
    pub taker: Signer<'info>,
    /// CHECK: checked against `escrow.maker`. Receives token B and the rent of the closed accounts.
    #[account(mut)]
    pub maker: UncheckedAccount<'info>,
    #[account(mint::token_program = token_program)]
    pub mint_a: Box<InterfaceAccount<'info, Mint>>,
    #[account(mint::token_program = token_program)]
    pub mint_b: Box<InterfaceAccount<'info, Mint>>,
    // Anchor runs the `init_if_needed` accounts below before these checks, so a wrong
    // taker with no SOL fails there first. Either way the whole transaction is undone.
    #[account(
        mut,
        close = maker,
        has_one = maker @ EscrowError::NotMaker,
        has_one = taker @ EscrowError::NotTaker,
        has_one = mint_a @ EscrowError::WrongMint,
        has_one = mint_b @ EscrowError::WrongMint,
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
    /// Where the taker receives token A.
    #[account(
        init_if_needed,
        payer = taker,
        associated_token::mint = mint_a,
        associated_token::authority = taker,
        associated_token::token_program = token_program
    )]
    pub taker_ata_a: Box<InterfaceAccount<'info, TokenAccount>>,
    /// Where the taker pays token B from.
    #[account(
        mut,
        associated_token::mint = mint_b,
        associated_token::authority = taker,
        associated_token::token_program = token_program
    )]
    pub taker_ata_b: Box<InterfaceAccount<'info, TokenAccount>>,
    /// Where the maker receives token B.
    #[account(
        init_if_needed,
        payer = taker,
        associated_token::mint = mint_b,
        associated_token::authority = maker,
        associated_token::token_program = token_program
    )]
    pub maker_ata_b: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_take(ctx: Context<Take>) -> Result<()> {
    let accounts = &ctx.accounts;
    let token_program = accounts.token_program.key();

    // Taker pays the maker in token B.
    transfer_checked(
        CpiContext::new(
            token_program,
            TransferChecked {
                from: accounts.taker_ata_b.to_account_info(),
                mint: accounts.mint_b.to_account_info(),
                to: accounts.maker_ata_b.to_account_info(),
                authority: accounts.taker.to_account_info(),
            },
        ),
        accounts.escrow.receive,
        accounts.mint_b.decimals,
    )?;

    // The escrow PDA signs to release the whole vault of token A to the taker,
    // then closes the vault. Its rent goes to the maker.
    let seed = accounts.escrow.seed.to_le_bytes();
    let bump = [accounts.escrow.bump];
    let signer_seeds: &[&[&[u8]]] = &[&[ESCROW_SEED, accounts.maker.key.as_ref(), &seed, &bump]];

    transfer_checked(
        CpiContext::new_with_signer(
            token_program,
            TransferChecked {
                from: accounts.vault.to_account_info(),
                mint: accounts.mint_a.to_account_info(),
                to: accounts.taker_ata_a.to_account_info(),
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
