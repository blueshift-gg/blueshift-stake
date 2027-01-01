import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodeBase64,
  encodeBase64,
  getSolanaExplorerClusterParam,
  getSolanaWalletChain,
  lamportsToSol,
  resolveSolanaCluster,
  solToLamports,
  type SolanaCluster,
  type SolanaWalletChain,
} from "@/utils/solana";

describe("solana utilities", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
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

  describe("cluster configuration", () => {
    it("defaults to mainnet-beta when NEXT_PUBLIC_SOLANA_CLUSTER is unset or blank", () => {
      vi.stubEnv("NEXT_PUBLIC_SOLANA_CLUSTER", "");
      expect(resolveSolanaCluster()).toBe("mainnet-beta");
      expect(resolveSolanaCluster("   ")).toBe("mainnet-beta");
      expect(getSolanaWalletChain()).toBe("solana:mainnet");
      expect(getSolanaExplorerClusterParam()).toBeUndefined();
    });

    it.each<[string, SolanaCluster, SolanaWalletChain, string | undefined]>([
      ["mainnet-beta", "mainnet-beta", "solana:mainnet", undefined],
      ["  Devnet  ", "devnet", "solana:devnet", "devnet"],
      ["TESTNET", "testnet", "solana:testnet", "testnet"],
      ["localnet", "localnet", "solana:localnet", "custom"],
    ])(
      "maps %j to cluster=%s, walletChain=%s, explorerParam=%s",
      (raw, cluster, walletChain, explorerParam) => {
        vi.stubEnv("NEXT_PUBLIC_SOLANA_CLUSTER", raw);
        expect(resolveSolanaCluster()).toBe(cluster);
        expect(getSolanaWalletChain()).toBe(walletChain);
        expect(getSolanaExplorerClusterParam()).toBe(explorerParam);
      }
    );

    it.each(["mainnet", "solana:devnet", "custom", "toString", "__proto__"])(
      "throws on invalid NEXT_PUBLIC_SOLANA_CLUSTER %j",
      (invalid) => {
        vi.stubEnv("NEXT_PUBLIC_SOLANA_CLUSTER", invalid);
        expect(() => resolveSolanaCluster()).toThrow(
          /Invalid NEXT_PUBLIC_SOLANA_CLUSTER/
        );
      }
    );
  });
});
