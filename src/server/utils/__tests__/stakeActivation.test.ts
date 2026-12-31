import { describe, expect, it, vi } from "vitest";
import {
  Keypair,
  SYSVAR_STAKE_HISTORY_PUBKEY,
  type Connection,
} from "@solana/web3.js";
import {
  computeStakeActivation,
  decodeStakeHistory,
  getStakeActivation,
} from "@/server/utils/stakeActivation";
import {
  encodeDelegatedStakeAccount,
  encodeInitializedStakeAccount,
  encodeStakeHistory,
  encodeUninitializedStakeAccount,
  makeAccountInfo,
  U64_MAX,
} from "./fixtures";

describe("stakeActivation", () => {
  const RENT = 2_282_880n;
  const STAKE = 1_000_000_000n;

  const makeKeys = async () => ({
    staker: (await Keypair.generate()).publicKey,
    voter: (await Keypair.generate()).publicKey,
  });

  it("decodes StakeHistory sysvar bytes accurately", () => {
    const entries = [
      { epoch: 1064n, effective: 10_000n, activating: 500n, deactivating: 200n },
      { epoch: 1065n, effective: 10_300n, activating: 100n, deactivating: 0n },
    ];
    expect(decodeStakeHistory(encodeStakeHistory(entries))).toEqual(entries);
  });

  it("throws for Uninitialized stake accounts", () => {
    expect(() =>
      computeStakeActivation({
        accountLamports: RENT,
        accountData: encodeUninitializedStakeAccount(),
        currentEpoch: 1065n,
        stakeHistory: [],
      })
    ).toThrow(/Uninitialized/);
  });

  it("returns inactive for Initialized (undelegated) stake accounts", async () => {
    const { staker } = await makeKeys();
    const result = computeStakeActivation({
      accountLamports: STAKE + RENT,
      accountData: encodeInitializedStakeAccount({
        staker,
        withdrawer: staker,
        rentExemptReserve: RENT,
      }),
      currentEpoch: 1065n,
      stakeHistory: [],
    });

    expect(result).toEqual({
      status: "inactive",
      active: 0n,
      inactive: STAKE,
    });
  });

  it("returns inactive when activationEpoch equals deactivationEpoch", async () => {
    const { staker, voter } = await makeKeys();
    const result = computeStakeActivation({
      accountLamports: STAKE + RENT,
      accountData: encodeDelegatedStakeAccount({
        staker,
        withdrawer: staker,
        voter,
        stake: STAKE,
        activationEpoch: 1064n,
        deactivationEpoch: 1064n,
        rentExemptReserve: RENT,
      }),
      currentEpoch: 1065n,
      stakeHistory: [],
    });

    expect(result).toEqual({
      status: "inactive",
      active: 0n,
      inactive: STAKE,
    });
  });

  it("returns activating with active=0 during the activation epoch", async () => {
    const { staker, voter } = await makeKeys();
    const result = computeStakeActivation({
      accountLamports: STAKE + RENT,
      accountData: encodeDelegatedStakeAccount({
        staker,
        withdrawer: staker,
        voter,
        stake: STAKE,
        activationEpoch: 1065n,
        deactivationEpoch: U64_MAX,
        rentExemptReserve: RENT,
      }),
      currentEpoch: 1065n,
      stakeHistory: [],
    });

    expect(result).toEqual({
      status: "activating",
      active: 0n,
      inactive: STAKE,
    });
  });

  it("computes partial multi-epoch warmup using the 0.09 rate", async () => {
    const { staker, voter } = await makeKeys();
    const result = computeStakeActivation({
      accountLamports: 1_000n + RENT,
      accountData: encodeDelegatedStakeAccount({
        staker,
        withdrawer: staker,
        voter,
        stake: 1_000n,
        activationEpoch: 100n,
        deactivationEpoch: U64_MAX,
        rentExemptReserve: RENT,
      }),
      currentEpoch: 101n,
      stakeHistory: [
        // weight = 1000 / 2000 = 0.5; newlyEffectiveCluster = 1000 * 0.09 = 90 => +45 effective
        { epoch: 100n, effective: 1_000n, activating: 2_000n, deactivating: 0n },
      ],
    });

    expect(result).toEqual({
      status: "activating",
      active: 45n,
      inactive: 955n,
    });
  });

  it("returns active when delegation dropped out of StakeHistory", async () => {
    const { staker, voter } = await makeKeys();
    const result = computeStakeActivation({
      accountLamports: STAKE + RENT,
      accountData: encodeDelegatedStakeAccount({
        staker,
        withdrawer: staker,
        voter,
        stake: STAKE,
        activationEpoch: 100n,
        deactivationEpoch: U64_MAX,
        rentExemptReserve: RENT,
      }),
      currentEpoch: 1065n,
      stakeHistory: [
        { epoch: 1064n, effective: 10_000n, activating: 100n, deactivating: 50n },
      ],
    });

    expect(result).toEqual({
      status: "active",
      active: STAKE,
      inactive: 0n,
    });
  });

  it("breaks safely without NaN when history activating stake is 0 (matching Agave Rust)", async () => {
    const { staker, voter } = await makeKeys();
    const result = computeStakeActivation({
      accountLamports: STAKE + RENT,
      accountData: encodeDelegatedStakeAccount({
        staker,
        withdrawer: staker,
        voter,
        stake: STAKE,
        activationEpoch: 100n,
        deactivationEpoch: U64_MAX,
        rentExemptReserve: RENT,
      }),
      currentEpoch: 101n,
      stakeHistory: [
        { epoch: 100n, effective: 10_000n, activating: 0n, deactivating: 0n },
      ],
    });

    expect(result).toEqual({
      status: "activating",
      active: 0n,
      inactive: STAKE,
    });
  });

  it("truncates warmup and cooldown deltas toward zero (Math.floor, matching Rust as u64)", async () => {
    const { staker, voter } = await makeKeys();

    // weight = 505 / 1000 = 0.505; newlyEffectiveCluster = 1010 * 0.09 = 90.9
    // product = 45.9045 -> floor = 45 (round would overestimate 46)
    const warmup = computeStakeActivation({
      accountLamports: 505n + RENT,
      accountData: encodeDelegatedStakeAccount({
        staker,
        withdrawer: staker,
        voter,
        stake: 505n,
        activationEpoch: 100n,
        deactivationEpoch: U64_MAX,
        rentExemptReserve: RENT,
      }),
      currentEpoch: 101n,
      stakeHistory: [
        { epoch: 100n, effective: 1_010n, activating: 1_000n, deactivating: 0n },
      ],
    });
    expect(warmup).toEqual({
      status: "activating",
      active: 45n,
      inactive: 460n,
    });

    // Partial cooldown: 505 - floor(45.9045) = 460 active, 45 inactive (NOT 46)
    const cooldown = computeStakeActivation({
      accountLamports: 505n + RENT,
      accountData: encodeDelegatedStakeAccount({
        staker,
        withdrawer: staker,
        voter,
        stake: 505n,
        activationEpoch: 90n,
        deactivationEpoch: 100n,
        rentExemptReserve: RENT,
      }),
      currentEpoch: 101n,
      stakeHistory: [
        { epoch: 100n, effective: 1_010n, activating: 0n, deactivating: 1_000n },
      ],
    });
    expect(cooldown).toEqual({
      status: "deactivating",
      active: 460n,
      inactive: 45n,
    });
  });

  it("treats bootstrap stakes (activationEpoch === U64_MAX) as active", async () => {
    const { staker, voter } = await makeKeys();
    const result = computeStakeActivation({
      accountLamports: STAKE + RENT,
      accountData: encodeDelegatedStakeAccount({
        staker,
        withdrawer: staker,
        voter,
        stake: STAKE,
        activationEpoch: U64_MAX,
        deactivationEpoch: U64_MAX,
        rentExemptReserve: RENT,
      }),
      currentEpoch: 1065n,
      stakeHistory: [],
    });

    expect(result).toEqual({
      status: "active",
      active: STAKE,
      inactive: 0n,
    });
  });

  it("reuses decodedAccount without calling StakeAccount.fromAccountData again", async () => {
    const { StakeAccount } = await import("@solana/web3.js");
    const { staker, voter } = await makeKeys();
    const accountData = encodeDelegatedStakeAccount({
      staker,
      withdrawer: staker,
      voter,
      stake: STAKE,
      activationEpoch: 100n,
      deactivationEpoch: U64_MAX,
      rentExemptReserve: RENT,
    });
    const decodedAccount = StakeAccount.fromAccountData(accountData);
    const spy = vi.spyOn(StakeAccount, "fromAccountData");

    try {
      const result = computeStakeActivation({
        accountLamports: STAKE + RENT,
        accountData,
        currentEpoch: 1065n,
        stakeHistory: [],
        decodedAccount,
      });
      expect(result).toEqual({
        status: "active",
        active: STAKE,
        inactive: 0n,
      });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("returns deactivating during the deactivation epoch and partial cooldown", async () => {
    const { staker, voter } = await makeKeys();
    const data = encodeDelegatedStakeAccount({
      staker,
      withdrawer: staker,
      voter,
      stake: 1_000n,
      activationEpoch: 90n,
      deactivationEpoch: 100n,
      rentExemptReserve: RENT,
    });

    const sameEpoch = computeStakeActivation({
      accountLamports: 1_000n + RENT,
      accountData: data,
      currentEpoch: 100n,
      stakeHistory: [
        { epoch: 100n, effective: 1_000n, activating: 0n, deactivating: 2_000n },
      ],
    });
    expect(sameEpoch).toEqual({
      status: "deactivating",
      active: 1_000n,
      inactive: 0n,
    });

    // Next epoch: weight = 1000 / 2000 = 0.5; newlyNotEffective = 90 => -45 => 955 active
    const cooldown = computeStakeActivation({
      accountLamports: 1_000n + RENT,
      accountData: data,
      currentEpoch: 101n,
      stakeHistory: [
        { epoch: 100n, effective: 1_000n, activating: 0n, deactivating: 2_000n },
      ],
    });
    expect(cooldown).toEqual({
      status: "deactivating",
      active: 955n,
      inactive: 45n,
    });
  });

  it("returns inactive after cooldown completes or drops out of history", async () => {
    const { staker, voter } = await makeKeys();
    const data = encodeDelegatedStakeAccount({
      staker,
      withdrawer: staker,
      voter,
      stake: STAKE,
      activationEpoch: 90n,
      deactivationEpoch: 100n,
      rentExemptReserve: RENT,
    });

    expect(
      computeStakeActivation({
        accountLamports: STAKE + RENT,
        accountData: data,
        currentEpoch: 1065n,
        stakeHistory: [],
      })
    ).toEqual({
      status: "inactive",
      active: 0n,
      inactive: STAKE,
    });

    expect(
      computeStakeActivation({
        accountLamports: STAKE + RENT,
        accountData: data,
        currentEpoch: 101n,
        stakeHistory: [
          { epoch: 100n, effective: STAKE, activating: 0n, deactivating: 0n },
        ],
      })
    ).toEqual({
      status: "deactivating",
      active: STAKE,
      inactive: 0n,
    });
  });

  it("fetches StakeHistory and EpochInfo via Connection and respects prefetched accountInfo", async () => {
    const { staker, voter } = await makeKeys();
    const stakePubkey = (await Keypair.generate()).publicKey;
    const accountInfo = makeAccountInfo(
      encodeDelegatedStakeAccount({
        staker,
        withdrawer: staker,
        voter,
        stake: STAKE,
        activationEpoch: 100n,
        deactivationEpoch: U64_MAX,
        rentExemptReserve: RENT,
      }),
      STAKE + RENT
    );

    const mockConnection = {
      getAccountInfo: vi.fn(async (pubkey: typeof SYSVAR_STAKE_HISTORY_PUBKEY) => {
        if (pubkey.equals(SYSVAR_STAKE_HISTORY_PUBKEY)) {
          return makeAccountInfo(encodeStakeHistory([]), 1_000_000n);
        }
        return accountInfo;
      }),
      getEpochInfo: vi.fn(async () => ({ epoch: 1065n })),
    } as unknown as Connection;

    const result = await getStakeActivation(mockConnection, stakePubkey, {
      accountInfo,
    });

    expect(result).toEqual({
      status: "active",
      active: STAKE,
      inactive: 0n,
    });
    expect(mockConnection.getAccountInfo).toHaveBeenCalledTimes(1);
    expect(mockConnection.getAccountInfo).toHaveBeenCalledWith(
      SYSVAR_STAKE_HISTORY_PUBKEY
    );
  });
});
