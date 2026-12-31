import { describe, expect, it, afterEach } from "vitest";
import {
  decodeBase64,
  encodeBase64,
  lamportsToSol,
  resolveSolanaChain,
  solToLamports,
} from "@/utils/solana";

describe("solana utilities", () => {
  const originalSolanaChain = process.env.NEXT_PUBLIC_SOLANA_CHAIN;

  afterEach(() => {
    if (originalSolanaChain === undefined) {
      delete process.env.NEXT_PUBLIC_SOLANA_CHAIN;
    } else {
      process.env.NEXT_PUBLIC_SOLANA_CHAIN = originalSolanaChain;
    }
  });

  describe("lamportsToSol / solToLamports", () => {
    it("converts number lamports accurately", () => {
      expect(lamportsToSol(0)).toBe(0);
      expect(lamportsToSol(1_000_000_000)).toBe(1);
      expect(lamportsToSol(2_500_000_000)).toBe(2.5);
    });

    it("converts bigint lamports beyond Number.MAX_SAFE_INTEGER without overflow", () => {
      // 12,345,678.123456789 SOL > Number.MAX_SAFE_INTEGER lamports (9,007,199.254740991 SOL)
      const largeLamports = 12_345_678_123_456_789n;
      expect(largeLamports > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
      expect(lamportsToSol(largeLamports)).toBeCloseTo(12_345_678.123456789, 6);
    });

    it("converts SOL to integer lamports", () => {
      expect(solToLamports(1.5)).toBe(1_500_000_000);
      expect(solToLamports(0.001)).toBe(1_000_000);
    });
  });

  describe("encodeBase64 / decodeBase64", () => {
    it("round-trips arbitrary Uint8Array payloads", () => {
      const input = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
      const encoded = encodeBase64(input);
      expect(encoded).toBe("AAECf4D+/w==");
      expect(decodeBase64(encoded)).toEqual(input);
    });

    it("handles sliced Uint8Array views safely", () => {
      const backing = new Uint8Array([10, 20, 30, 40, 50, 60]);
      const view = backing.subarray(2, 5);
      const encoded = encodeBase64(view);
      expect(decodeBase64(encoded)).toEqual(new Uint8Array([30, 40, 50]));
    });

    it("round-trips using pure browser btoa/atob fallback when Buffer is absent", () => {
      const savedBuffer = globalThis.Buffer;
      const input = new Uint8Array(40_000);
      for (let i = 0; i < input.length; i++) {
        input[i] = i % 256;
      }

      try {
        // Simulate a browser bundle where Buffer is not defined globally.
        (globalThis as unknown as { Buffer: undefined }).Buffer = undefined;
        const encoded = encodeBase64(input);
        const decoded = decodeBase64(encoded);
        expect(decoded).toEqual(input);
      } finally {
        globalThis.Buffer = savedBuffer;
      }
    });
  });

  describe("resolveSolanaChain", () => {
    it("infers chain from cluster name or RPC endpoint", () => {
      delete process.env.NEXT_PUBLIC_SOLANA_CHAIN;
      expect(resolveSolanaChain("devnet")).toBe("solana:devnet");
      expect(resolveSolanaChain("https://api.devnet.solana.com")).toBe(
        "solana:devnet"
      );
      expect(resolveSolanaChain("https://api.testnet.solana.com")).toBe(
        "solana:testnet"
      );
      expect(resolveSolanaChain("http://127.0.0.1:8899")).toBe(
        "solana:localnet"
      );
      expect(resolveSolanaChain("http://localhost:8899")).toBe(
        "solana:localnet"
      );
      expect(resolveSolanaChain("https://api.mainnet-beta.solana.com")).toBe(
        "solana:mainnet"
      );
      expect(
        resolveSolanaChain("https://api.mainnet-beta.solana.com/?tag=devnet")
      ).toBe("solana:mainnet");
      expect(
        resolveSolanaChain("https://mainnet.helius-rpc.com/?api-key=devnet123")
      ).toBe("solana:mainnet");
      expect(
        resolveSolanaChain("https://api.mainnet-beta.solana.com/localnet")
      ).toBe("solana:mainnet");
      expect(
        resolveSolanaChain("https://devnet.helius-rpc.com/?api-key=abc")
      ).toBe("solana:devnet");
      expect(resolveSolanaChain("http://[::1]:8899")).toBe("solana:localnet");
      expect(resolveSolanaChain(undefined)).toBe("solana:mainnet");
    });

    it("prefers explicit NEXT_PUBLIC_SOLANA_CHAIN when valid", () => {
      process.env.NEXT_PUBLIC_SOLANA_CHAIN = "solana:testnet";
      expect(resolveSolanaChain("https://api.mainnet-beta.solana.com")).toBe(
        "solana:testnet"
      );
    });
  });
});
