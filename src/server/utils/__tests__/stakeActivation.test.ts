import { describe, expect, it } from "vitest";
import {
  computeStakeActivation,
  decodeStakeHistory,
  type StakeHistoryEntry,
} from "@/server/utils/stakeActivation";
import {
  encodeDelegatedStakeAccount,
  encodeInitializedStakeAccount,
  encodeStakeHistory,
  encodeUninitializedStakeAccount,
  ONE_SOL,
  TEST_RENT,
  TEST_STAKER,
  TEST_VOTER,
  U64_MAX,
} from "./fixtures";

function delegated(opts: {
  stake: bigint;
  activationEpoch: bigint;
  deactivationEpoch?: bigint;
  currentEpoch: bigint;
  stakeHistory?: readonly StakeHistoryEntry[];
}) {
  return computeStakeActivation({
    accountLamports: opts.stake + TEST_RENT,
    accountData: encodeDelegatedStakeAccount({
      staker: TEST_STAKER,
      withdrawer: TEST_STAKER,
      voter: TEST_VOTER,
      stake: opts.stake,
      activationEpoch: opts.activationEpoch,
      deactivationEpoch: opts.deactivationEpoch,
      rentExemptReserve: TEST_RENT,
    }),
    currentEpoch: opts.currentEpoch,
    stakeHistory: opts.stakeHistory ?? [],
  });
}

describe("decodeStakeHistory", () => {
  it("decodes valid multi-entry StakeHistory bytes", () => {
    const entries: StakeHistoryEntry[] = [
      { epoch: 1064n, effective: 10_000n, activating: 500n, deactivating: 200n },
      { epoch: 1065n, effective: 10_300n, activating: 100n, deactivating: 0n },
    ];
    expect(decodeStakeHistory(encodeStakeHistory(entries))).toEqual(entries);
  });

  it("throws on payloads shorter than 8 bytes or with truncated entries", () => {
    expect(() => decodeStakeHistory(new Uint8Array(7))).toThrow(/too short/);

    const truncated = new Uint8Array(8 + 16);
    new DataView(truncated.buffer).setBigUint64(0, 1n, true);
    expect(() => decodeStakeHistory(truncated)).toThrow(/truncated/);
  });
});

describe("computeStakeActivation", () => {
  it("throws for Uninitialized stake accounts", () => {
    expect(() =>
      computeStakeActivation({
        accountLamports: TEST_RENT,
        accountData: encodeUninitializedStakeAccount(),
        currentEpoch: 1065n,
        stakeHistory: [],
      })
    ).toThrow(/Uninitialized/);
  });

  it("returns inactive for Initialized (undelegated) accounts", () => {
    const result = computeStakeActivation({
      accountLamports: ONE_SOL + TEST_RENT,
      accountData: encodeInitializedStakeAccount({
        staker: TEST_STAKER,
        withdrawer: TEST_STAKER,
        rentExemptReserve: TEST_RENT,
      }),
      currentEpoch: 1065n,
      stakeHistory: [],
    });

    expect(result).toEqual({ status: "inactive", active: 0n, inactive: ONE_SOL });
  });

  it("treats instant deactivation (activationEpoch === deactivationEpoch) as inactive", () => {
    expect(
      delegated({
        stake: ONE_SOL,
        activationEpoch: 1064n,
        deactivationEpoch: 1064n,
        currentEpoch: 1065n,
      })
    ).toEqual({ status: "inactive", active: 0n, inactive: ONE_SOL });
  });

  it("treats bootstrap stakes (activationEpoch === U64_MAX) as active", () => {
    expect(
      delegated({
        stake: ONE_SOL,
        activationEpoch: U64_MAX,
        currentEpoch: 1065n,
      })
    ).toEqual({ status: "active", active: ONE_SOL, inactive: 0n });
  });

  it("returns activating with active=0 during the activation epoch", () => {
    expect(
      delegated({
        stake: ONE_SOL,
        activationEpoch: 1065n,
        currentEpoch: 1065n,
      })
    ).toEqual({ status: "activating", active: 0n, inactive: ONE_SOL });
  });

  it("computes partial warmup at 0.09 rate and truncates with Math.floor (matching Rust as u64)", () => {
    // weight = 505 / 1000 = 0.505; newlyEffectiveCluster = 1010 * 0.09 = 90.9
    // product = 45.9045 -> floor = 45 (Math.round would overestimate 46)
    expect(
      delegated({
        stake: 505n,
        activationEpoch: 100n,
        currentEpoch: 101n,
        stakeHistory: [
          { epoch: 100n, effective: 1_010n, activating: 1_000n, deactivating: 0n },
        ],
      })
    ).toEqual({ status: "activating", active: 45n, inactive: 460n });
  });

  it("assumes active/inactive when delegation dropped out of StakeHistory", () => {
    const staleHistory: StakeHistoryEntry[] = [
      { epoch: 1064n, effective: 10_000n, activating: 100n, deactivating: 50n },
    ];

    expect(
      delegated({
        stake: ONE_SOL,
        activationEpoch: 100n,
        currentEpoch: 1065n,
        stakeHistory: staleHistory,
      })
    ).toEqual({ status: "active", active: ONE_SOL, inactive: 0n });

    expect(
      delegated({
        stake: ONE_SOL,
        activationEpoch: 90n,
        deactivationEpoch: 100n,
        currentEpoch: 1065n,
        stakeHistory: staleHistory,
      })
    ).toEqual({ status: "inactive", active: 0n, inactive: ONE_SOL });
  });

  it("breaks safely without NaN when StakeHistory activating or deactivating stake is 0", () => {
    expect(
      delegated({
        stake: ONE_SOL,
        activationEpoch: 100n,
        currentEpoch: 101n,
        stakeHistory: [
          { epoch: 100n, effective: 10_000n, activating: 0n, deactivating: 0n },
        ],
      })
    ).toEqual({ status: "activating", active: 0n, inactive: ONE_SOL });

    expect(
      delegated({
        stake: ONE_SOL,
        activationEpoch: 90n,
        deactivationEpoch: 100n,
        currentEpoch: 101n,
        stakeHistory: [
          { epoch: 100n, effective: ONE_SOL, activating: 0n, deactivating: 0n },
        ],
      })
    ).toEqual({ status: "deactivating", active: ONE_SOL, inactive: 0n });
  });

  it("returns deactivating during the deactivation epoch and truncates partial cooldown with Math.floor", () => {
    const stakeHistory: StakeHistoryEntry[] = [
      { epoch: 100n, effective: 1_010n, activating: 0n, deactivating: 1_000n },
    ];

    expect(
      delegated({
        stake: 505n,
        activationEpoch: 90n,
        deactivationEpoch: 100n,
        currentEpoch: 100n,
        stakeHistory,
      })
    ).toEqual({ status: "deactivating", active: 505n, inactive: 0n });

    // 505 - floor(45.9045) = 460 active, 45 inactive (NOT 46)
    expect(
      delegated({
        stake: 505n,
        activationEpoch: 90n,
        deactivationEpoch: 100n,
        currentEpoch: 101n,
        stakeHistory,
      })
    ).toEqual({ status: "deactivating", active: 460n, inactive: 45n });
  });

  it("accumulates warmup and cooldown across multiple consecutive StakeHistory epochs", () => {
    // Warmup over 2 epochs (100 -> 101 -> 102):
    // Epoch 100: remaining=1000, weight=1000/2000=0.5, cluster=1000*0.09=90 => +45 -> active=45
    // Epoch 101: remaining=955, weight=955/1910=0.5, cluster=2000*0.09=180 => +90 -> active=135
    expect(
      delegated({
        stake: 1_000n,
        activationEpoch: 100n,
        currentEpoch: 102n,
        stakeHistory: [
          { epoch: 100n, effective: 1_000n, activating: 2_000n, deactivating: 0n },
          { epoch: 101n, effective: 2_000n, activating: 1_910n, deactivating: 0n },
        ],
      })
    ).toEqual({ status: "activating", active: 135n, inactive: 865n });

    // Cooldown over 2 epochs (100 -> 101 -> 102):
    // Epoch 100: effective=1000, weight=1000/2000=0.5, cluster=1000*0.09=90 => -45 -> active=955
    // Epoch 101: effective=955, weight=955/1910=0.5, cluster=2000*0.09=180 => -90 -> active=865
    expect(
      delegated({
        stake: 1_000n,
        activationEpoch: 90n,
        deactivationEpoch: 100n,
        currentEpoch: 102n,
        stakeHistory: [
          { epoch: 100n, effective: 1_000n, activating: 0n, deactivating: 2_000n },
          { epoch: 101n, effective: 2_000n, activating: 0n, deactivating: 1_910n },
        ],
      })
    ).toEqual({ status: "deactivating", active: 865n, inactive: 135n });
  });
});
