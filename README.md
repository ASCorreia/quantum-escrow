# quantum-escrow

A token-for-token Anchor escrow in which every party signs with a **post-quantum ML-DSA-44
key**, running on Solana's experimental **edgenet** cluster.

A maker deposits token A and asks for an amount of token B from one named taker. Only that
taker can complete the swap, and the taker must sign. Only the maker can cancel. The maker,
the taker, the fee payers, the mint authorities and the owners of the token accounts are all
ML-DSA-44 keys (FIPS 204). Ed25519 keys work too, and the program does not need to know which
kind it is dealing with.

| | |
|---|---|
| Cluster | `https://edgenet.solana.com` |
| Program ID | `DQgScpGe1dsyCVpRAvmYzNnDQBXTF4iD7P2zCKHGdtD5` |
| Framework | Anchor 1.2.1, `anchor-spl` |
| Tokens | SPL Token (the program also accepts Token-2022 mints; the tests do not cover them) |
| Transactions | v2, typed signers ([SIMD-0759](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0759-typed-transaction-signers.md)) |

> Runs on edgenet, a test cluster with no real funds. The program is unaudited: do not deploy it
> elsewhere as is.

## How it works

```mermaid
sequenceDiagram
    participant M as Maker (ML-DSA-44)
    participant V as Vault (token A, owned by the escrow PDA)
    participant T as Taker (named, ML-DSA-44)

    M->>V: make(seed, deposit, receive) - deposits token A
    Note over V: escrow records maker, taker, both mints and the price
    alt taker completes the swap
        T->>M: take() - pays `receive` of token B
        V-->>T: all of token A
        V-->>M: rent of the vault and the escrow
    else maker cancels
        M->>V: refund()
        V-->>M: token A and both rents
    end
```

### Instructions

| Instruction | Who must sign | What it does |
|---|---|---|
| `make(seed, deposit, receive)` | maker | Creates the escrow account and its vault, records the named taker, both mints and the price, and moves `deposit` of token A from the maker into the vault. |
| `take()` | taker | Moves `receive` of token B from the taker to the maker, releases the vault's token A to the taker, then closes the vault and the escrow and returns their rent to the maker. Creates the taker's token A account and the maker's token B account if they do not exist; the taker pays for them. |
| `refund()` | maker | Returns the vault's token A to the maker and closes the vault and the escrow. |

### Accounts

| Account | Address | Holds |
|---|---|---|
| Escrow | PDA of `["escrow", maker, seed (u64, little-endian)]` | The terms of the swap. The `seed` lets one maker hold many escrows. |
| Vault | Associated token account of the escrow PDA for token A | The deposit. Only the program can move it, by signing as the escrow PDA. |

| Escrow field | Type | Meaning |
|---|---|---|
| `seed` | `u64` | Chosen by the maker |
| `maker` | `Pubkey` | The authority: deposits token A, the only one who can refund |
| `taker` | `Pubkey` | The only address allowed to take; must sign `take` |
| `mint_a` | `Pubkey` | Mint of the deposited token |
| `mint_b` | `Pubkey` | Mint of the token the maker wants |
| `receive` | `u64` | Amount of token B the taker must pay |
| `bump` | `u8` | PDA bump |

### Errors

| Code | Name | When |
|---|---|---|
| 6000 | `ZeroAmount` | `make` with a deposit or a price of 0 |
| 6001 | `NotMaker` | The maker account does not match the escrow |
| 6002 | `NotTaker` | The signer of `take` is not the named taker |
| 6003 | `WrongMint` | A mint does not match the one recorded in the escrow |

## Where the post-quantum part lives

There is no ML-DSA code in the program. That is the point of SIMD-0759.

- An ML-DSA-44 public key is 1,312 bytes, so it cannot be an account address. The address is a
  32-byte hash of the key, derived like a System Program PDA from the seeds `"typed-signer"`,
  `0x01`, `sha256(public key)` and a bump. It is always off the Ed25519 curve, so no Ed25519 key
  can ever sign for it.
- A v2 transaction carries the public key and the 2,420-byte signature next to the message. The
  validator checks that the key hashes to the address and that the signature is valid, then
  marks the address as a signer.
- The program uses Anchor's `Signer<'info>` and `has_one`, and the SPL Token program checks the
  same signer flag when a token account's owner moves tokens. Neither knows which kind of key
  signed.

### What is signed with ML-DSA-44

| Role | Key |
|---|---|
| Maker: escrow authority, deposits, refunds, pays fees and rent | ML-DSA-44 |
| Taker: signs `take`, pays token B, pays fees and rent | ML-DSA-44 |
| Owner of every token account that moves tokens | ML-DSA-44 |
| Mint authority of token A and token B | ML-DSA-44 |
| Creator of the mints | ML-DSA-44 |
| Vault authority | The escrow PDA: no key at all, the program signs for it |
| Program deployer and upgrade authority | Ed25519. The Solana and Anchor command-line tools used here sign with Ed25519 keypair files. |

A mint is normally a fresh Ed25519 keypair that co-signs its own creation. The tests avoid
that: the mint's address is derived from its creator and a text seed (`createAccountWithSeed`),
so the creator's ML-DSA-44 signature is the only one needed.

Because an ML-DSA-44 address is off-curve, like a PDA, its associated token accounts have to
be derived without the usual "owner must be on the curve" check. `ataAddress` in the client
does that.

### Transaction sizes

One ML-DSA-44 signature is 3,734 bytes (public key included), against 65 for Ed25519.

| Transaction in the tests | Signers | Size |
|---|---|---|
| Create a mint, three token accounts and the supply | 1 ML-DSA-44 | 4,323 to 4,355 bytes |
| `make` | 1 ML-DSA-44 | 4,182 bytes |
| `take` | 1 ML-DSA-44 | 4,224 bytes |
| `refund` | 1 ML-DSA-44 | 4,026 bytes |
| `make` + `take` together | 2 ML-DSA-44 | 8,036 bytes |

- Every transaction here is larger than 4,096 bytes except `refund`.
- Edgenet's RPC refuses transactions over 8,192 bytes, which is also the default cap of the
  web3.js experimental build. Two ML-DSA-44 signatures take 7,468 of those bytes, so the
  atomic `make` + `take` fits with 156 bytes to spare.

## Quick start

Requirements: Rust 1.98.1 (installed automatically from `rust-toolchain.toml`), the Solana CLI
4.x, Anchor CLI 1.2.1 and Node.js 24 or newer (it runs the TypeScript
files directly, with no compile step). `npm install` pulls the experimental build of
`@solana/web3.js`, which provides `TransactionV2` and `MlDsa44Keypair`.

```bash
npm install
anchor test         # build, deploy to edgenet, then run every test
```

`anchor test` runs, in order: `anchor build`, `anchor deploy` to edgenet, a TypeScript
type-check and the live tests in `programs/quantum-escrow/tests/escrow.test.ts`.

| Command | What it runs |
|---|---|
| `anchor test` | Everything above |
| `anchor test --skip-deploy` | The same without redeploying |
| `npm test` | Only the live edgenet tests (needs a previous `anchor build` for the IDL) |
| `npm run typecheck` | Type-checks the client and the tests |

`anchor deploy` needs `deployer-keypair.json`, an Ed25519 keypair. Create one with
`solana-keygen new -o deployer-keypair.json`. The tests airdrop test SOL to the keys that need
it, create the ML-DSA-44 maker and taker seeds on first run, and create fresh mints on every
run.

### Deploying

```bash
solana -u https://edgenet.solana.com airdrop 2 $(solana-keygen pubkey deployer-keypair.json)
solana -u https://edgenet.solana.com airdrop 2 $(solana-keygen pubkey deployer-keypair.json)
anchor deploy
```

`Anchor.toml` points at edgenet and at `deployer-keypair.json`. A first deploy locks about
1.6 SOL of airdropped funds as rent for the 219 KB program; later upgrades cost only fees.

The program's address comes from `target/deploy/quantum_escrow-keypair.json`, which is not in
git. If that file is missing, `anchor build` creates a new one: run `anchor keys sync`, rebuild,
and deploy to the new address. After an edgenet reset the program is gone and has to be
deployed again.

### Using the client

`client/quantum-escrow.ts` builds the escrow instructions from the IDL, has the few SPL Token
instructions needed to set up tokens, and sends legacy or v2 transactions. `sendV2` estimates
the compute and loaded-data limits by simulation, signs, sends and confirms.

```ts
import {MlDsa44Keypair} from '@solana/web3.js';
import {makeInstruction, takeInstruction, sendV2} from './client/quantum-escrow.ts';

// Both need SOL, the maker needs token A and the taker needs token B.
const maker = await MlDsa44Keypair.generate();
const taker = await MlDsa44Keypair.generate();
const terms = {maker: maker.signerAddress, taker: taker.signerAddress, mintA, mintB, seed: 1n};

// The maker deposits 100 of token A and asks 50 of token B (6 decimals).
await sendV2([await makeInstruction({...terms, deposit: 100_000_000n, receive: 50_000_000n})], [maker]);

// The taker completes the swap. The first signer pays the fee. Several signers of either
// kind can sign one transaction: sendV2(instructions, [payer, other]).
await sendV2([await takeInstruction(terms)], [taker]);
```

An `MlDsa44Keypair` is recreated from its 32-byte seed with `MlDsa44Keypair.fromSeed(seed)`.
Whoever has the seed controls the account.

## Tests

18 tests in `programs/quantum-escrow/tests/escrow.test.ts`, passing on 26 December 2026. They
use Node's built-in test runner, not Mocha. Every transaction that lands is a v2 transaction
signed only with ML-DSA-44 keys.

| Scenario | Result |
|---|---|
| ML-DSA-44 keys create two mints, the token accounts and the supply | mints and balances exist |
| Maker opens an escrow for the named taker | vault holds the deposit |
| `take` naming the taker without the taker's signature | rejected |
| `take` by a different ML-DSA-44 key that holds SOL and token B | rejected, `NotTaker` |
| `take` by an Ed25519 key that holds SOL and token B | rejected, `NotTaker` |
| `take` paying with a third token | rejected, `WrongMint` |
| `take` by the named taker | taker gets token A, maker gets token B and both rents, vault and escrow closed |
| `take` a second time | rejected |
| `take` by the maker | rejected |
| `refund` by the taker | rejected |
| `refund` without the maker's signature, or by an Ed25519 key | rejected |
| `refund` by the maker | maker gets the deposit back, vault and escrow closed |
| `take` after a refund | rejected |
| Maker and taker sign `make` + `take` in one transaction | works, 8,036 bytes |
| `make` with a deposit or a price of 0 | rejected, `ZeroAmount` |

Rejections are caught by simulation before sending (the RPC's preflight for legacy
transactions, the resource-limit estimate for v2), so those transactions never reach a block.

There are no local tests. Every test sends real transactions to edgenet, because v2
transactions and ML-DSA-44 signers only exist on a cluster that runs SIMD-0759.

## Project layout

```text
programs/quantum-escrow/src/
  lib.rs                 program entry points
  state.rs               Escrow account
  instructions/          make.rs, take.rs, refund.rs
  error.rs, constants.rs
programs/quantum-escrow/tests/escrow.test.ts   live edgenet tests (TypeScript)
client/quantum-escrow.ts                       instruction builders and send helpers
```

## Notes and limitations

- **Experimental web3.js.** `package.json` pins an exact snapshot,
  `@solana/web3.js@4.0.0-experimental-20261223183733`. See the
  [experimental build notes](https://github.com/solana-foundation/solana-web3.js/blob/experimental/pq/docs/experimental.md).
- **No Anchor TypeScript client.** It cannot build v2 transactions yet, so the client encodes
  instructions by hand from the IDL.
- **Order of checks in `take`.** Anchor creates the missing token accounts before it compares
  the signer with the named taker, so a wrong taker with no SOL fails at the account creation
  instead of with `NotTaker`. The transaction is undone either way.
- **No expiry.** An escrow stays open until the taker takes it or the maker refunds it.
- **Secrets.** `deployer-keypair.json` and the `*-seed.json` files are unencrypted test-cluster
  keys and are ignored by git. Do not reuse them anywhere that matters.
