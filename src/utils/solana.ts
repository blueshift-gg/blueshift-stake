import { PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';

export type SolanaCluster = 'mainnet-beta' | 'devnet' | 'testnet' | 'localnet';

export type SolanaWalletChain =
  | 'solana:mainnet'
  | 'solana:devnet'
  | 'solana:testnet'
  | 'solana:localnet';

// Default fallbacks prevent module-load crashes when env vars are omitted during builds or unit tests.
const DEFAULT_RPC_ENDPOINT = 'https://api.mainnet-beta.solana.com';
const DEFAULT_VALIDATOR_VOTE_ACCOUNT = 'shft7Fry1js37Hm9wq4dfwcZSp2DyKszeWMvEpjYCQ1';

// Constants
export const SOLANA_RPC_ENDPOINT =
  process.env.NEXT_PUBLIC_RPC_ENDPOINT || DEFAULT_RPC_ENDPOINT;
export const VALIDATOR_VOTE_ACCOUNT = new PublicKey(
  process.env.NEXT_PUBLIC_VALIDATOR_VOTE_ACCOUNT || DEFAULT_VALIDATOR_VOTE_ACCOUNT
);

let hasWarnedFallbackConfig = false;

export const warnIfUsingFallbackSolanaConfig = (): void => {
  if (hasWarnedFallbackConfig || process.env.NODE_ENV === 'test') {
    return;
  }

  const missing: string[] = [];
  if (!process.env.NEXT_PUBLIC_RPC_ENDPOINT) {
    missing.push('NEXT_PUBLIC_RPC_ENDPOINT');
  }
  if (!process.env.NEXT_PUBLIC_VALIDATOR_VOTE_ACCOUNT) {
    missing.push('NEXT_PUBLIC_VALIDATOR_VOTE_ACCOUNT');
  }

  if (missing.length > 0) {
    hasWarnedFallbackConfig = true;
    console.warn(
      `${missing.join(', ')} not set; falling back to default mainnet configuration.`
    );
  }
};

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
  return Math.round(sol * LAMPORTS_PER_SOL);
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
    return new Uint8Array(Buffer.from(base64, 'base64'));
  }

  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const CLUSTER_TO_WALLET_CHAIN: Record<SolanaCluster, SolanaWalletChain> = {
  'mainnet-beta': 'solana:mainnet',
  devnet: 'solana:devnet',
  testnet: 'solana:testnet',
  localnet: 'solana:localnet',
};

const CLUSTER_TO_EXPLORER_PARAM: Record<SolanaCluster, string | undefined> = {
  'mainnet-beta': undefined,
  devnet: 'devnet',
  testnet: 'testnet',
  localnet: 'custom',
};

export const resolveSolanaCluster = (
  raw = process.env.NEXT_PUBLIC_SOLANA_CLUSTER
): SolanaCluster => {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) {
    return 'mainnet-beta';
  }
  if (Object.hasOwn(CLUSTER_TO_WALLET_CHAIN, normalized)) {
    return normalized as SolanaCluster;
  }
  throw new Error(
    `Invalid NEXT_PUBLIC_SOLANA_CLUSTER "${normalized}"; expected one of ${Object.keys(CLUSTER_TO_WALLET_CHAIN).join(', ')}.`
  );
};

export const getSolanaWalletChain = (
  cluster: SolanaCluster = resolveSolanaCluster()
): SolanaWalletChain => CLUSTER_TO_WALLET_CHAIN[cluster];

export const getSolanaExplorerClusterParam = (
  cluster: SolanaCluster = resolveSolanaCluster()
): string | undefined => CLUSTER_TO_EXPLORER_PARAM[cluster];

// Validate SOL amount input
export const isValidSolAmount = (amount: string): boolean => {
  const num = parseFloat(amount);
  return Number.isFinite(num) && num > 0 && num <= Number.MAX_SAFE_INTEGER;
};

// Minimum stake amount (0.001 SOL above rent exemption)
export const MINIMUM_STAKE_SOL = 0.001;

// @solana/web3.js v3 upcasts numeric error fields (e.g. Custom: 16n) to bigint.
export const formatTransactionError = (err: unknown): string => {
  return JSON.stringify(err, (_key, value) =>
    typeof value === 'bigint' ? value.toString() : value
  );
};
