import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("converts bigint lamports above Number.MAX_SAFE_INTEGER without overflow", () => {
    const largeLamports = 12_345_678_123_456_789n;
    expect(largeLamports > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(lamportsToSol(largeLamports)).toBeCloseTo(12_345_678.123456789, 6);
  });

  it("converts fractional SOL to exact lamports without floating-point truncation", () => {
    expect(solToLamports(1.001)).toBe(1_001_000_000);
    expect(solToLamports(1.005)).toBe(1_005_000_000);
  });

  it("round-trips sliced Uint8Array views through base64 without reading outside the slice", () => {
    const backing = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const view = backing.subarray(2, 5);
    expect(decodeBase64(encodeBase64(view))).toEqual(new Uint8Array([30, 40, 50]));
  });

  it("round-trips 40KB payload using browser btoa/atob fallback when Buffer is absent", () => {
    const savedBuffer = globalThis.Buffer;
    const input = Uint8Array.from({ length: 40_000 }, (_, i) => i % 256);

    try {
      (globalThis as unknown as { Buffer: undefined }).Buffer = undefined;
      expect(decodeBase64(encodeBase64(input))).toEqual(input);
    } finally {
      globalThis.Buffer = savedBuffer;
    }
  });

  describe("resolveSolanaChain", () => {
    it.each<[string | undefined, string]>([
      ["devnet", "solana:devnet"],
      ["https://api.devnet.solana.com", "solana:devnet"],
      ["https://devnet.helius-rpc.com/?api-key=abc", "solana:devnet"],
      ["https://api.testnet.solana.com", "solana:testnet"],
      ["http://127.0.0.1:8899", "solana:localnet"],
      ["http://localhost:8899", "solana:localnet"],
      ["http://[::1]:8899", "solana:localnet"],
      ["https://api.mainnet-beta.solana.com", "solana:mainnet"],
      ["https://api.mainnet-beta.solana.com/?tag=devnet", "solana:mainnet"],
      ["https://mainnet.helius-rpc.com/?api-key=devnet123", "solana:mainnet"],
      ["https://api.mainnet-beta.solana.com/localnet", "solana:mainnet"],
      [undefined, "solana:mainnet"],
    ])("resolves %s to %s using hostname matching", (input, expected) => {
      delete process.env.NEXT_PUBLIC_SOLANA_CHAIN;
      expect(resolveSolanaChain(input)).toBe(expected);
    });

    it("prefers explicit NEXT_PUBLIC_SOLANA_CHAIN when valid", () => {
      process.env.NEXT_PUBLIC_SOLANA_CHAIN = "solana:testnet";
      expect(resolveSolanaChain("https://api.mainnet-beta.solana.com")).toBe(
        "solana:testnet"
      );
    });

    it("warns and falls back to endpoint inference when NEXT_PUBLIC_SOLANA_CHAIN is invalid", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.stubEnv("NODE_ENV", "production");
      process.env.NEXT_PUBLIC_SOLANA_CHAIN = "devnet";
      try {
        expect(resolveSolanaChain("https://api.testnet.solana.com")).toBe(
          "solana:testnet"
        );
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Invalid NEXT_PUBLIC_SOLANA_CHAIN "devnet"')
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});
