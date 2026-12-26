// Minimal client for the quantum-escrow program: instruction builders, addresses,
// account decoding, the few SPL Token instructions the tests need, and helpers to send
// legacy and v2 transactions.
//
// The Anchor TypeScript client cannot build v2 transactions yet, so instructions are
// encoded by hand from the IDL that `anchor build` generates.
//
// Needs the experimental build of web3.js (`@solana/web3.js@experimental`), which adds
// `TransactionV2` and `MlDsa44Keypair`.
import {readFileSync} from 'node:fs';
import {
  Connection,
  type Keypair,
  type MlDsa44Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionV2,
} from '@solana/web3.js';

/** Either kind of signer: an Ed25519 `Keypair` or an ML-DSA-44 keypair. */
export type AnySigner = Keypair | MlDsa44Keypair;

/** The parts of the Anchor IDL this client reads. */
interface Idl {
  address: string;
  instructions: {
    name: string;
    discriminator: number[];
    accounts: {name: string; signer?: boolean; writable?: boolean; address?: string}[];
  }[];
  errors: {name: string; code: number}[];
}

/** A decoded escrow account. */
export interface EscrowAccount {
  seed: bigint;
  maker: string;
  taker: string;
  mintA: string;
  mintB: string;
  receive: bigint;
  bump: number;
}

export const idl: Idl = JSON.parse(readFileSync(new URL('../target/idl/quantum_escrow.json', import.meta.url), 'utf8'));
export const PROGRAM_ID = new PublicKey(idl.address);
export const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const RPC_URL = process.env.RPC_URL ?? 'https://edgenet.solana.com';
export const connection = new Connection(RPC_URL, 'confirmed');

/** Anchor error codes by name, e.g. errorCode.NotTaker === 6002. */
export const errorCode: Record<string, number> = Object.fromEntries(idl.errors.map(error => [error.name, error.code]));

const u64 = (value: bigint | number): Uint8Array => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), true);
  return bytes;
};
const meta = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => ({pubkey, isSigner, isWritable});

/** Address of either kind of keypair. */
export const addressOf = (keypair: AnySigner): PublicKey =>
  'signerAddress' in keypair ? keypair.signerAddress : keypair.publicKey;

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

/** The escrow account for a maker and seed. */
export async function escrowAddress(maker: PublicKey, seed: bigint): Promise<PublicKey> {
  const [address] = await PublicKey.findProgramAddress([Buffer.from('escrow'), maker.toBytes(), u64(seed)], PROGRAM_ID);
  return address;
}

/**
 * The associated token account of `owner` for `mint`. The owner may be off-curve, which
 * every ML-DSA-44 address and every PDA is.
 */
export async function ataAddress(owner: PublicKey, mint: PublicKey): Promise<PublicKey> {
  const [address] = await PublicKey.findProgramAddress(
    [owner.toBytes(), TOKEN_PROGRAM_ID.toBytes(), mint.toBytes()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  return address;
}

// ---------------------------------------------------------------------------
// Escrow instructions
// ---------------------------------------------------------------------------

/**
 * Builds a program instruction from the IDL: accounts in the IDL's order with the IDL's
 * signer and writable flags. `unsigned` drops the signer flag from the named accounts,
 * which is only useful to test that the program refuses the call.
 */
function programInstruction(
  name: string,
  accounts: Record<string, PublicKey>,
  args: Uint8Array[] = [],
  unsigned: string[] = [],
): TransactionInstruction {
  const instruction = idl.instructions.find(ix => ix.name === name);
  if (!instruction) throw new Error(`instruction ${name} is not in the IDL`);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: instruction.accounts.map(account => {
      const pubkey = account.address ? new PublicKey(account.address) : accounts[account.name];
      if (!pubkey) throw new Error(`${name}: missing account ${account.name}`);
      return meta(pubkey, Boolean(account.signer) && !unsigned.includes(account.name), Boolean(account.writable));
    }),
    data: Buffer.concat([Uint8Array.from(instruction.discriminator), ...args]),
  });
}

/** make: the maker deposits `deposit` of token A and asks `receive` of token B from `taker`. Signer: maker. */
export async function makeInstruction(p: {
  maker: PublicKey;
  taker: PublicKey;
  mintA: PublicKey;
  mintB: PublicKey;
  seed: bigint;
  deposit: bigint;
  receive: bigint;
}): Promise<TransactionInstruction> {
  const escrow = await escrowAddress(p.maker, p.seed);
  return programInstruction(
    'make',
    {
      maker: p.maker,
      taker: p.taker,
      mint_a: p.mintA,
      mint_b: p.mintB,
      escrow,
      vault: await ataAddress(escrow, p.mintA),
      maker_ata_a: await ataAddress(p.maker, p.mintA),
      token_program: TOKEN_PROGRAM_ID,
    },
    [u64(p.seed), u64(p.deposit), u64(p.receive)],
  );
}

/** take: the named taker pays token B and receives the deposited token A. Signer: taker. */
export async function takeInstruction(p: {
  taker: PublicKey;
  maker: PublicKey;
  mintA: PublicKey;
  mintB: PublicKey;
  seed: bigint;
  /** Only for testing the rejection. */
  takerSigns?: boolean;
}): Promise<TransactionInstruction> {
  const escrow = await escrowAddress(p.maker, p.seed);
  return programInstruction(
    'take',
    {
      taker: p.taker,
      maker: p.maker,
      mint_a: p.mintA,
      mint_b: p.mintB,
      escrow,
      vault: await ataAddress(escrow, p.mintA),
      taker_ata_a: await ataAddress(p.taker, p.mintA),
      taker_ata_b: await ataAddress(p.taker, p.mintB),
      maker_ata_b: await ataAddress(p.maker, p.mintB),
      token_program: TOKEN_PROGRAM_ID,
    },
    [],
    p.takerSigns === false ? ['taker'] : [],
  );
}

/** refund: the maker cancels and gets the deposit back. Signer: maker. */
export async function refundInstruction(p: {
  maker: PublicKey;
  mintA: PublicKey;
  /** Give `seed`, or `escrow` to name the account directly. */
  seed?: bigint;
  escrow?: PublicKey;
  /** Only for testing the rejection. */
  makerSigns?: boolean;
}): Promise<TransactionInstruction> {
  if (!p.escrow && p.seed === undefined) throw new Error('refundInstruction needs a seed or an escrow address');
  const escrow = p.escrow ?? (await escrowAddress(p.maker, p.seed!));
  return programInstruction(
    'refund',
    {
      maker: p.maker,
      mint_a: p.mintA,
      escrow,
      vault: await ataAddress(escrow, p.mintA),
      maker_ata_a: await ataAddress(p.maker, p.mintA),
      token_program: TOKEN_PROGRAM_ID,
    },
    [],
    p.makerSigns === false ? ['maker'] : [],
  );
}

// ---------------------------------------------------------------------------
// SPL Token instructions (only what the tests need)
// ---------------------------------------------------------------------------

const MINT_SIZE = 82;

/**
 * Creates and initializes a mint with a single signer.
 *
 * A mint is normally a fresh Ed25519 keypair that co-signs its own creation. Here its
 * address is derived from `payer` and a text seed instead (`createAccountWithSeed`), so
 * the payer's signature is the only one needed and the payer can be an ML-DSA-44 key.
 */
export async function createMintInstructions(p: {
  payer: PublicKey;
  authority: PublicKey;
  decimals: number;
  seed: string;
}): Promise<{mint: PublicKey; instructions: TransactionInstruction[]}> {
  const mint = await PublicKey.createWithSeed(p.payer, p.seed, TOKEN_PROGRAM_ID);
  const lamports = await connection.getMinimumBalanceForRentExemption(MINT_SIZE);
  return {
    mint,
    instructions: [
      SystemProgram.createAccountWithSeed({
        fromPubkey: p.payer,
        basePubkey: p.payer,
        seed: p.seed,
        newAccountPubkey: mint,
        lamports,
        space: MINT_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      // InitializeMint2: decimals, mint authority, no freeze authority.
      new TransactionInstruction({
        programId: TOKEN_PROGRAM_ID,
        keys: [meta(mint, false, true)],
        data: Buffer.concat([Uint8Array.of(20, p.decimals), p.authority.toBytes(), Uint8Array.of(0)]),
      }),
    ],
  };
}

/** Creates `owner`'s associated token account for `mint` if it does not exist yet. Signer: payer. */
export async function createAtaInstruction(p: {
  payer: PublicKey;
  owner: PublicKey;
  mint: PublicKey;
}): Promise<TransactionInstruction> {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      meta(p.payer, true, true),
      meta(await ataAddress(p.owner, p.mint), false, true),
      meta(p.owner, false, false),
      meta(p.mint, false, false),
      meta(SystemProgram.programId, false, false),
      meta(TOKEN_PROGRAM_ID, false, false),
    ],
    data: Buffer.from([1]), // CreateIdempotent
  });
}

/** Mints `amount` to a token account. Signer: the mint authority. */
export function mintToInstruction(p: {
  mint: PublicKey;
  destination: PublicKey;
  authority: PublicKey;
  amount: bigint;
}): TransactionInstruction {
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [meta(p.mint, false, true), meta(p.destination, false, true), meta(p.authority, true, false)],
    data: Buffer.concat([Uint8Array.of(7), u64(p.amount)]),
  });
}

// ---------------------------------------------------------------------------
// Reading state
// ---------------------------------------------------------------------------

/** Reads and decodes an escrow account, or returns null if it does not exist. */
export async function fetchEscrow(address: PublicKey): Promise<EscrowAccount | null> {
  const account = await connection.getAccountInfo(address);
  if (!account) return null;
  const data = Uint8Array.from(account.data);
  const view = new DataView(data.buffer);
  const key = (offset: number) => new PublicKey(data.slice(offset, offset + 32)).toBase58();
  return {
    seed: view.getBigUint64(8, true),
    maker: key(16),
    taker: key(48),
    mintA: key(80),
    mintB: key(112),
    receive: view.getBigUint64(144, true),
    bump: data[152],
  };
}

/** Balance of a token account in base units, or null if the account does not exist. */
export async function tokenBalance(tokenAccount: PublicKey): Promise<bigint | null> {
  const account = await connection.getAccountInfo(tokenAccount);
  if (!account) return null;
  const data = Uint8Array.from(account.data);
  return new DataView(data.buffer).getBigUint64(64, true);
}

/** SOL balance in lamports. */
export const balanceOf = async (address: PublicKey): Promise<bigint> => BigInt(await connection.getBalance(address));

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export async function rpc<T = any>(method: string, params: unknown[] = []): Promise<T> {
  const response = await fetch(RPC_URL, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}),
  });
  const {result, error} = await response.json();
  if (error) throw new Error(`${method}: ${error.message} ${JSON.stringify(error.data?.err ?? '')}`);
  return result;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Sends a serialized transaction and waits until the cluster confirms it. Throws if it fails. */
export async function sendAndConfirm(wire: Uint8Array): Promise<string> {
  const id = await rpc('sendTransaction', [Buffer.from(wire).toString('base64'), {encoding: 'base64'}]);
  for (let i = 0; i < 80; i++) {
    const status = (await rpc('getSignatureStatuses', [[id]])).value[0];
    if (status?.err) throw new Error(`transaction ${id} failed: ${JSON.stringify(status.err)}`);
    if (status && status.confirmationStatus !== 'processed') return id;
    await sleep(500);
  }
  throw new Error(`transaction ${id} was not confirmed in 40s`);
}

/** Legacy transaction: Ed25519 signers only. The first signer pays the fee. */
export async function sendLegacy(instructions: TransactionInstruction[], signers: Keypair[]): Promise<{id: string}> {
  const {blockhash} = await connection.getLatestBlockhash();
  const transaction = new Transaction({feePayer: signers[0].publicKey, recentBlockhash: blockhash}).add(...instructions);
  await transaction.sign(...signers);
  return {id: await sendAndConfirm(await transaction.serialize())};
}

/**
 * v2 transaction (SIMD-0759): signers may be Ed25519 or ML-DSA-44 keypairs, in any mix.
 * The first signer pays the fee.
 *
 * A v2 message carries its own resource limits, and unset limits mean zero, so they are
 * estimated by simulating the transaction before it is signed.
 */
export async function sendV2(
  instructions: TransactionInstruction[],
  signers: AnySigner[],
): Promise<{id: string; size: number}> {
  const {blockhash, lastValidBlockHeight} = await connection.getLatestBlockhash();
  const transaction = new TransactionV2({feePayer: addressOf(signers[0]), recentBlockhash: blockhash}).add(...instructions);
  try {
    await transaction.estimateAndSetResourceLimits(connection);
  } catch (error: any) {
    // The estimator wraps the reason (for example "Custom program error: #6002") in `cause`.
    throw new Error(`simulation failed: ${error.cause?.message ?? error.message}`, {cause: error});
  }
  await transaction.sign(...signers);
  const size = transaction.serialize().length;

  const id = await connection.sendTransaction(transaction);
  const {value} = await connection.confirmTransaction({signature: id, blockhash, lastValidBlockHeight});
  if (value.err) throw new Error(`transaction ${id} failed: ${JSON.stringify(value.err)}`);
  return {id, size};
}

/** Airdrops test SOL when the balance is below `minimumSol`. */
export async function ensureFunded(address: PublicKey, minimumSol: number): Promise<void> {
  const minimum = BigInt(minimumSol * 1e9);
  if ((await balanceOf(address)) >= minimum) return;
  await rpc('requestAirdrop', [address.toBase58(), 2_000_000_000]);
  for (let i = 0; i < 80; i++) {
    if ((await balanceOf(address)) >= minimum) return;
    await sleep(500);
  }
  throw new Error(`airdrop to ${address.toBase58()} did not arrive`);
}
