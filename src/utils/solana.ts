import { PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';

export type SolanaClusterChain =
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

const VALID_SOLANA_CHAINS: ReadonlySet<string> = new Set([
  'solana:mainnet',
  'solana:devnet',
  'solana:testnet',
  'solana:localnet',
]);

const inferChainFromHostOrLabel = (value: string): SolanaClusterChain => {
  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return 'solana:mainnet';
  }
  if (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    normalized.endsWith('.localhost') ||
    /(^|[.-])localnet([.-]|$)/.test(normalized)
  ) {
    return 'solana:localnet';
  }
  if (/(^|[.-])devnet([.-]|$)/.test(normalized)) {
    return 'solana:devnet';
  }
  if (/(^|[.-])testnet([.-]|$)/.test(normalized)) {
    return 'solana:testnet';
  }

  return 'solana:mainnet';
};

export const resolveSolanaChain = (clusterOrEndpoint?: string): SolanaClusterChain => {
  const explicitChain = process.env.NEXT_PUBLIC_SOLANA_CHAIN?.trim().toLowerCase();
  if (explicitChain) {
    if (VALID_SOLANA_CHAINS.has(explicitChain)) {
      return explicitChain as SolanaClusterChain;
    }
    if (process.env.NODE_ENV !== 'test') {
      console.warn(
        `Invalid NEXT_PUBLIC_SOLANA_CHAIN "${explicitChain}"; expected one of ${[...VALID_SOLANA_CHAINS].join(', ')}. Falling back to endpoint inference.`
      );
    }
  }

  const raw = (clusterOrEndpoint ?? '').trim();
  if (!raw) {
    return 'solana:mainnet';
  }

  if (raw.includes('://')) {
    try {
      return inferChainFromHostOrLabel(new URL(raw).hostname);
    } catch {
      return 'solana:mainnet';
    }
  }

  return inferChainFromHostOrLabel(raw);
};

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
