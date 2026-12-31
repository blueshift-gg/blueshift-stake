import { Connection, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';

export type SolanaClusterChain =
  | 'solana:mainnet'
  | 'solana:devnet'
  | 'solana:testnet'
  | 'solana:localnet';

// Default fallbacks prevent module-load crashes when env vars are omitted during builds or unit tests.
export const DEFAULT_RPC_ENDPOINT = 'https://api.mainnet-beta.solana.com';
export const DEFAULT_VALIDATOR_VOTE_ACCOUNT = 'shft7Fry1js37Hm9wq4dfwcZSp2DyKszeWMvEpjYCQ1';

// Constants
export const SOLANA_RPC_ENDPOINT =
  process.env.NEXT_PUBLIC_RPC_ENDPOINT || DEFAULT_RPC_ENDPOINT;
export const VALIDATOR_VOTE_ACCOUNT = new PublicKey(
  process.env.NEXT_PUBLIC_VALIDATOR_VOTE_ACCOUNT || DEFAULT_VALIDATOR_VOTE_ACCOUNT
);

// Create connection instance (under Alpenglow, finalized settles in ~150ms and matches confirmed).
export const connection = new Connection(SOLANA_RPC_ENDPOINT, {
  commitment: 'finalized',
});

// Utility functions
export const lamportsToSol = (lamports: number | bigint): number => {
  if (typeof lamports === 'bigint') {
    const lamportsPerSol = BigInt(LAMPORTS_PER_SOL);
    const whole = Number(lamports / lamportsPerSol);
    const fractional = Number(lamports % lamportsPerSol) / LAMPORTS_PER_SOL;
    return whole + fractional;
  }

  return lamports / LAMPORTS_PER_SOL;
};

export const solToLamports = (sol: number): number => {
  return Math.floor(sol * LAMPORTS_PER_SOL);
};

// Cross-environment base64 helpers (Node, Cloudflare Workers, and browsers without importing "buffer").
export const encodeBase64 = (bytes: Uint8Array): string => {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }

  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
};

export const decodeBase64 = (base64: string): Uint8Array => {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(base64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
  }

  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const VALID_SOLANA_CHAINS: ReadonlySet<string> = new Set([
  'solana:mainnet',
  'solana:devnet',
  'solana:testnet',
  'solana:localnet',
]);

export const resolveSolanaChain = (clusterOrEndpoint?: string): SolanaClusterChain => {
  const explicitChain = process.env.NEXT_PUBLIC_SOLANA_CHAIN?.trim().toLowerCase();
  if (explicitChain && VALID_SOLANA_CHAINS.has(explicitChain)) {
    return explicitChain as SolanaClusterChain;
  }

  const target = (clusterOrEndpoint ?? '').toLowerCase();
  if (target.includes('devnet')) {
    return 'solana:devnet';
  }
  if (target.includes('testnet')) {
    return 'solana:testnet';
  }
  if (
    target.includes('localnet') ||
    target.includes('localhost') ||
    target.includes('127.0.0.1')
  ) {
    return 'solana:localnet';
  }

  return 'solana:mainnet';
};

// Validate SOL amount input
export const isValidSolAmount = (amount: string): boolean => {
  const num = parseFloat(amount);
  return Number.isFinite(num) && num > 0 && num <= Number.MAX_SAFE_INTEGER;
};

// Get minimum stake amount (0.001 SOL for rent exemption + stake minimum)
export const getMinimumStakeAmount = (): number => {
  return 0.001; // SOL
};
