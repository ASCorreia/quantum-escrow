// Live test of the quantum-escrow program on the edgenet cluster.
// Run with: anchor test, or npm test after `anchor build` (which generates the IDL).
// Node runs this TypeScript file directly; there is no compile step.
//
// Every role is an ML-DSA-44 key: the maker, the taker, the fee payers, the mint
// authorities and the accounts that create the mints. One Ed25519 key appears, only as an
// impostor that the program must refuse.
//
// The impostors hold SOL, real token accounts and real token B, so in the rejection tests it is
// the program's own check that refuses them, not a missing account.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {before, describe, it} from 'node:test';
import {Keypair, MlDsa44Keypair, type PublicKey, SystemProgram} from '@solana/web3.js';
import {
  PROGRAM_ID, TOKEN_PROGRAM_ID, ataAddress, balanceOf, connection, createAtaInstruction, createMintInstructions,
  ensureFunded, errorCode, escrowAddress, fetchEscrow, makeInstruction, mintToInstruction, refundInstruction,
  sendLegacy, sendV2, takeInstruction, tokenBalance,
} from '../../../client/quantum-escrow.ts';

const DECIMALS = 6;
const SUPPLY = 1_000_000_000n; // 1,000 tokens minted to each party
const DEPOSIT = 100_000_000n; // maker escrows 100 of token A
const RECEIVE = 50_000_000n; // and wants 50 of token B

// Key and seed files live at the repository root.
const file = (name: string) => new URL(`../../../${name}`, import.meta.url);
const newSeed = (): bigint => randomBytes(8).readBigUInt64LE();
// Program error codes as reported by the RPC (hex), by a landed transaction (JSON) or by
// the v2 resource-limit estimator ("#code"). Any of the given codes matches.
const errorPattern = (...codes: number[]) =>
  new RegExp(codes.map(code => `custom program error: 0x${code.toString(16)}\\b|"Custom":${code}\\b|#${code}\\b`).join('|'));
const programError = (name: string) => errorPattern(errorCode[name]);
// Anchor's own errors.
const ACCOUNT_NOT_SIGNER = errorPattern(3010);
const ACCOUNT_NOT_INITIALIZED = errorPattern(3012);
const SEEDS_MISMATCH = 2006;
const DUPLICATE_ACCOUNT = 2040;

/** Loads an ML-DSA-44 keypair from a seed file, creating the file on first use. */
async function loadMlDsa(name: string): Promise<MlDsa44Keypair> {
  const seedFile = file(name);
  if (existsSync(seedFile)) return MlDsa44Keypair.fromSeed(Uint8Array.from(JSON.parse(readFileSync(seedFile, 'utf8'))));
  const keypair = await MlDsa44Keypair.generate();
  writeFileSync(seedFile, JSON.stringify([...keypair.seed]), {mode: 0o600});
  return keypair;
}

describe('quantum-escrow on edgenet', () => {
  let maker: MlDsa44Keypair; // the escrow authority; creates and holds token A
  let taker: MlDsa44Keypair; // the named taker; creates and holds token B
  let stranger: MlDsa44Keypair; // unrelated ML-DSA-44 key; holds token B and a little SOL
  let impostor: Keypair; // Ed25519 key (the deployer); holds token B, only ever refused
  let mintA: PublicKey;
  let mintB: PublicKey;
  let makerA: PublicKey; // maker's token A account
  let makerB: PublicKey;
  let takerA: PublicKey;
  let takerB: PublicKey;

  /** The maker opens an escrow and returns its seed, address and vault. */
  async function make(takerAddress: PublicKey = taker.signerAddress) {
    const seed = newSeed();
    const instruction = await makeInstruction({
      maker: maker.signerAddress, taker: takerAddress, mintA, mintB, seed, deposit: DEPOSIT, receive: RECEIVE,
    });
    const sent = await sendV2([instruction], [maker]);
    const escrow = await escrowAddress(maker.signerAddress, seed);
    return {seed, escrow, vault: await ataAddress(escrow, mintA), ...sent};
  }

  const take = (seed: bigint, takerAddress: PublicKey = taker.signerAddress, takerSigns = true) =>
    takeInstruction({taker: takerAddress, maker: maker.signerAddress, mintA, mintB, seed, takerSigns});

  /**
   * One ML-DSA-44 key creates a mint, mints the supply to itself, and opens a token
   * account for each impostor (funded when `fundOthers` is set). One signature for all of it.
   */
  async function createToken(owner: MlDsa44Keypair, label: string, fundOthers: boolean): Promise<{mint: PublicKey; size: number}> {
    const address = owner.signerAddress;
    const {mint, instructions} = await createMintInstructions({
      payer: address, authority: address, decimals: DECIMALS, seed: `${label}-${randomBytes(6).toString('hex')}`,
    });
    // Enough SOL for the stranger to pay for token accounts, so that is not what stops it.
    instructions.push(SystemProgram.transfer({fromPubkey: address, toPubkey: stranger.signerAddress, lamports: 5_000_000n}));
    for (const holder of [address, stranger.signerAddress, impostor.publicKey]) {
      instructions.push(await createAtaInstruction({payer: address, owner: holder, mint}));
      if (holder.equals(address) || fundOthers) {
        instructions.push(mintToInstruction({mint, destination: await ataAddress(holder, mint), authority: address, amount: SUPPLY}));
      }
    }
    const {size} = await sendV2(instructions, [owner]);
    return {mint, size};
  }

  before(async () => {
    impostor = await Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(file('deployer-keypair.json'), 'utf8'))));
    maker = await loadMlDsa('maker-seed.json');
    taker = await loadMlDsa('taker-seed.json');
    stranger = await MlDsa44Keypair.generate();
    await ensureFunded(impostor.publicKey, 0.1);
    await ensureFunded(maker.signerAddress, 0.5);
    await ensureFunded(taker.signerAddress, 0.5);
  });

  it('is deployed and executable', async () => {
    const program = await connection.getAccountInfo(PROGRAM_ID);
    assert.ok(program, 'program account not found');
    assert.equal(program.executable, true);
  });

  it('setup: ML-DSA-44 keys create both mints, their token accounts and the supply', async t => {
    const a = await createToken(maker, 'a', false);
    const b = await createToken(taker, 'b', true);
    mintA = a.mint;
    mintB = b.mint;
    t.diagnostic(`token A ${mintA.toBase58()} (${a.size} bytes), token B ${mintB.toBase58()} (${b.size} bytes)`);

    makerA = await ataAddress(maker.signerAddress, mintA);
    makerB = await ataAddress(maker.signerAddress, mintB);
    takerA = await ataAddress(taker.signerAddress, mintA);
    takerB = await ataAddress(taker.signerAddress, mintB);

    for (const mint of [mintA, mintB]) {
      const account = await connection.getAccountInfo(mint);
      assert.equal(account?.owner.toBase58(), TOKEN_PROGRAM_ID.toBase58(), 'mint is owned by the token program');
    }
    assert.equal(await tokenBalance(makerA), SUPPLY);
    assert.equal(await tokenBalance(takerB), SUPPLY);
    assert.equal(await tokenBalance(await ataAddress(stranger.signerAddress, mintB)), SUPPLY, 'the stranger holds token B');
    assert.equal(await tokenBalance(await ataAddress(impostor.publicKey, mintB)), SUPPLY, 'the Ed25519 impostor holds token B');
    assert.equal(await tokenBalance(makerB), null, 'maker has no token B account yet');
    assert.equal(await tokenBalance(takerA), null, 'taker has no token A account yet');
  });

  describe('make and take', () => {
    let seed: bigint;
    let escrow: PublicKey;
    let vault: PublicKey;

    it('make: the maker deposits token A for a named taker', async t => {
      const made = await make();
      ({seed, escrow, vault} = made);
      t.diagnostic(`v2 transaction ${made.id} (${made.size} bytes)`);

      assert.deepEqual(await fetchEscrow(escrow), {
        seed,
        maker: maker.signerAddress.toBase58(),
        taker: taker.signerAddress.toBase58(),
        mintA: mintA.toBase58(),
        mintB: mintB.toBase58(),
        receive: RECEIVE,
        bump: (await fetchEscrow(escrow))!.bump,
      });
      assert.equal(await tokenBalance(vault), DEPOSIT, 'vault holds the deposit');
      assert.equal(await tokenBalance(makerA), SUPPLY - DEPOSIT);
    });

    it('take: rejected when the named taker does not sign', async () => {
      await assert.rejects(sendV2([await take(seed, taker.signerAddress, false)], [maker]), ACCOUNT_NOT_SIGNER);
    });

    it('take: rejected for a different ML-DSA-44 key', async () => {
      await assert.rejects(sendV2([await take(seed, stranger.signerAddress)], [maker, stranger]), programError('NotTaker'));
    });

    it('take: rejected for an Ed25519 key', async () => {
      await assert.rejects(sendLegacy([await take(seed, impostor.publicKey)], [impostor]), programError('NotTaker'));
    });

    it('take: rejected when the taker pays with a different token', async () => {
      const {mint: mintC} = await createToken(taker, 'c', false);
      const instruction = await takeInstruction({taker: taker.signerAddress, maker: maker.signerAddress, mintA, mintB: mintC, seed});
      await assert.rejects(sendV2([instruction], [taker]), programError('WrongMint'));
    });

    it('take: the taker signs, pays token B and receives token A', async t => {
      const makerSolBefore = await balanceOf(maker.signerAddress);
      const escrowRent = await balanceOf(escrow);
      const vaultRent = await balanceOf(vault);

      const taken = await sendV2([await take(seed)], [taker]);
      t.diagnostic(`v2 transaction ${taken.id} (${taken.size} bytes)`);

      assert.equal(await tokenBalance(takerA), DEPOSIT, 'taker received token A');
      assert.equal(await tokenBalance(takerB), SUPPLY - RECEIVE, 'taker paid token B');
      assert.equal(await tokenBalance(makerB), RECEIVE, 'maker received token B');
      assert.equal(await tokenBalance(vault), null, 'vault is closed');
      assert.equal(await fetchEscrow(escrow), null, 'escrow is closed');
      assert.equal(await balanceOf(maker.signerAddress), makerSolBefore + escrowRent + vaultRent, 'maker gets both rents back');
    });

    it('take: cannot be taken twice', async () => {
      await assert.rejects(sendV2([await take(seed)], [taker]), ACCOUNT_NOT_INITIALIZED);
    });
  });

  describe('refund', () => {
    let seed: bigint;
    let escrow: PublicKey;
    let vault: PublicKey;

    // These run after the first take, so the maker holds token B and the taker holds token A.
    it('take: rejected for the maker itself', async () => {
      ({seed, escrow, vault} = await make());
      // As taker and maker at once, the maker would pay itself: Anchor refuses the repeated
      // token account before the program's own taker check is reached.
      await assert.rejects(sendV2([await take(seed, maker.signerAddress)], [maker]), errorPattern(DUPLICATE_ACCOUNT, errorCode.NotTaker));
    });

    it('refund: rejected for the taker', async () => {
      // The taker names itself as maker: the escrow no longer matches.
      const instruction = await refundInstruction({maker: taker.signerAddress, mintA, escrow});
      await assert.rejects(sendV2([instruction], [taker]), errorPattern(SEEDS_MISMATCH, errorCode.NotMaker));
    });

    it('refund: rejected without the maker signature', async () => {
      const instruction = await refundInstruction({maker: maker.signerAddress, mintA, seed, makerSigns: false});
      await assert.rejects(sendV2([instruction], [taker]), ACCOUNT_NOT_SIGNER);
    });

    it('refund: rejected for an Ed25519 key', async () => {
      const instruction = await refundInstruction({maker: impostor.publicKey, mintA, escrow});
      await assert.rejects(sendLegacy([instruction], [impostor]), errorPattern(SEEDS_MISMATCH, errorCode.NotMaker));
    });

    it('refund: the maker gets the deposit back', async t => {
      const before = await tokenBalance(makerA);
      const refunded = await sendV2([await refundInstruction({maker: maker.signerAddress, mintA, seed})], [maker]);
      t.diagnostic(`v2 transaction ${refunded.id} (${refunded.size} bytes)`);

      assert.equal(await tokenBalance(makerA), before! + DEPOSIT);
      assert.equal(await tokenBalance(vault), null, 'vault is closed');
      assert.equal(await fetchEscrow(escrow), null, 'escrow is closed');
    });

    it('take: rejected after a refund', async () => {
      await assert.rejects(sendV2([await take(seed)], [taker]), ACCOUNT_NOT_INITIALIZED);
    });
  });

  describe('two ML-DSA-44 signers in one transaction', () => {
    it('maker and taker make and take atomically', async t => {
      const seed = newSeed();
      const before = {
        makerA: (await tokenBalance(makerA))!, makerB: (await tokenBalance(makerB))!,
        takerA: (await tokenBalance(takerA))!, takerB: (await tokenBalance(takerB))!,
      };
      const done = await sendV2(
        [
          await makeInstruction({maker: maker.signerAddress, taker: taker.signerAddress, mintA, mintB, seed, deposit: DEPOSIT, receive: RECEIVE}),
          await take(seed),
        ],
        [maker, taker],
      );
      t.diagnostic(`v2 transaction ${done.id} (${done.size} bytes, two ML-DSA-44 signers)`);

      assert.ok(done.size > 4096 && done.size <= 8192, `expected between 4,096 and 8,192 bytes, got ${done.size}`);
      assert.equal(await tokenBalance(makerA), before.makerA - DEPOSIT);
      assert.equal(await tokenBalance(takerA), before.takerA + DEPOSIT);
      assert.equal(await tokenBalance(takerB), before.takerB - RECEIVE);
      assert.equal(await tokenBalance(makerB), before.makerB + RECEIVE);
      assert.equal(await fetchEscrow(await escrowAddress(maker.signerAddress, seed)), null);
    });
  });

  describe('make: invalid amounts', () => {
    for (const [name, deposit, receive] of [['deposit', 0n, RECEIVE], ['receive', DEPOSIT, 0n]] as const) {
      it(`rejects a zero ${name}`, async () => {
        const instruction = await makeInstruction({
          maker: maker.signerAddress, taker: taker.signerAddress, mintA, mintB, seed: newSeed(), deposit, receive,
        });
        await assert.rejects(sendV2([instruction], [maker]), programError('ZeroAmount'));
      });
    }
  });
});
