import { describe, expect, it, vi } from "vitest";
import {
  Message,
  MessageV1,
  PublicKey,
  StakeProgram,
  SYSVAR_STAKE_HISTORY_PUBKEY,
  VersionedTransaction,
  type AccountInfo,
  type Connection,
  type GetProgramAccountsConfig,
} from "@solana/web3.js";
import {
  DEFAULT_V1_COMPUTE_UNIT_LIMIT,
  DEFAULT_V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  ServerStakingService,
} from "@/server/services/stakingService";
import { decodeBase64 } from "@/utils/solana";
import {
  encodeDelegatedStakeAccount,
  encodeInitializedStakeAccount,
  encodeStakeHistory,
  encodeUninitializedStakeAccount,
  makeAccountInfo,
  ONE_SOL,
  TEST_CUSTODIAN,
  TEST_OTHER_STAKER,
  TEST_OTHER_VOTER,
  TEST_RENT,
  TEST_STAKE_A,
  TEST_STAKE_B,
  TEST_STAKE_C,
  TEST_STAKER,
  TEST_VOTER,
  U64_MAX,
} from "@/server/utils/__tests__/fixtures";

const RECENT_BLOCKHASH = "11111111111111111111111111111111";
const STAKE_IX_WITHDRAW = 4;

const ACTIVE_FIVE_SOL_INFO = makeAccountInfo(
  encodeDelegatedStakeAccount({
    staker: TEST_STAKER,
    withdrawer: TEST_STAKER,
    voter: TEST_VOTER,
    stake: 5n * ONE_SOL,
    activationEpoch: 100n,
  }),
  5n * ONE_SOL + TEST_RENT
);

const getRequiredSignerKeys = (tx: VersionedTransaction): PublicKey[] =>
  tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures);

const getInstructionProgramId = (
  tx: VersionedTransaction,
  index: number
): PublicKey =>
  tx.message.staticAccountKeys[
    tx.message.compiledInstructions[index].programIdIndex
  ];

const getInstructionAccountKey = (
  tx: VersionedTransaction,
  ixIndex: number,
  accountPos: number
): PublicKey => {
  const ix = tx.message.compiledInstructions[ixIndex];
  return tx.message.staticAccountKeys[ix.accountKeyIndexes[accountPos]];
};

const readWithdrawLamports = (tx: VersionedTransaction): bigint => {
  expect(getInstructionProgramId(tx, 0).equals(StakeProgram.programId)).toBe(true);
  const data = tx.message.compiledInstructions[0].data;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  expect(view.getUint32(0, true)).toBe(STAKE_IX_WITHDRAW);
  return view.getBigUint64(4, true);
};

const matchesMemcmpFilters = (
  data: Uint8Array,
  config?: GetProgramAccountsConfig
): boolean =>
  (config?.filters ?? []).every((filter) => {
    if (!("memcmp" in filter)) {
      return true;
    }
    const expected = new PublicKey(filter.memcmp.bytes).toBytes();
    const offset = Number(filter.memcmp.offset);
    const slice = data.subarray(offset, offset + expected.byteLength);
    return (
      slice.byteLength === expected.byteLength &&
      expected.every((byte, idx) => slice[idx] === byte)
    );
  });

function makeMockConnection(
  accountsByKey: Record<string, AccountInfo<Uint8Array> | null> = {},
  options: {
    stakeHistory?: Uint8Array;
    getProgramAccounts?: Connection["getProgramAccounts"];
  } = {}
): Connection {
  const getAccountInfo = vi.fn(async (pubkey: PublicKey) => {
    if (pubkey.equals(SYSVAR_STAKE_HISTORY_PUBKEY)) {
      return makeAccountInfo(
        options.stakeHistory ?? encodeStakeHistory([]),
        1_000_000n
      );
    }
    return accountsByKey[pubkey.toBase58()] ?? null;
  });

  return {
    getBalance: vi.fn(async () => 5_500_000_000n),
    getEpochInfo: vi.fn(async () => ({
      epoch: 1065n,
      slotIndex: 100n,
      slotsInEpoch: 432_000n,
      absoluteSlot: 460_000_100n,
    })),
    getMinimumBalanceForRentExemption: vi.fn(async () => TEST_RENT),
    getLatestBlockhash: vi.fn(async () => ({
      blockhash: RECENT_BLOCKHASH,
      lastValidBlockHeight: 350_000_000n,
    })),
    getProgramAccounts: options.getProgramAccounts ?? vi.fn(async () => []),
    getAccountInfo,
    getMultipleAccountsInfo: vi.fn(async (pubkeys: PublicKey[]) =>
      Promise.all(pubkeys.map((pubkey) => getAccountInfo(pubkey)))
    ),
  } as unknown as Connection;
}

describe("ServerStakingService", () => {
  it("filters stake pools by voter (124) and withdrawer (44), skips uninitialized, and sorts descending", async () => {
    const accounts = [
      {
        pubkey: TEST_STAKE_A,
        account: makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: TEST_STAKER,
            withdrawer: TEST_STAKER,
            voter: TEST_VOTER,
            stake: 2n * ONE_SOL,
            activationEpoch: 100n,
          }),
          2n * ONE_SOL + TEST_RENT
        ),
      },
      {
        pubkey: TEST_STAKE_B,
        account: makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: TEST_OTHER_STAKER,
            withdrawer: TEST_STAKER,
            voter: TEST_VOTER,
            stake: 10n * ONE_SOL,
            activationEpoch: 100n,
          }),
          10n * ONE_SOL + TEST_RENT
        ),
      },
      {
        pubkey: TEST_STAKE_C,
        account: makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: TEST_STAKER,
            withdrawer: TEST_OTHER_STAKER,
            voter: TEST_VOTER,
            stake: 20n * ONE_SOL,
            activationEpoch: 100n,
          }),
          20n * ONE_SOL + TEST_RENT
        ),
      },
      {
        pubkey: TEST_CUSTODIAN,
        account: makeAccountInfo(encodeUninitializedStakeAccount(), TEST_RENT),
      },
    ];

    const conn = makeMockConnection(
      {},
      {
        getProgramAccounts: vi.fn(async (_programId, config) =>
          accounts.filter((entry) =>
            matchesMemcmpFilters(entry.account.data, config)
          )
        ) as unknown as Connection["getProgramAccounts"],
      }
    );

    const service = new ServerStakingService(conn, TEST_VOTER);
    expect(await service.getStakePoolsByAuthority(TEST_STAKER.toBase58())).toEqual([
      {
        address: TEST_STAKE_B.toBase58(),
        amountStaked: 10,
        stakingAuthority: TEST_OTHER_STAKER.toBase58(),
        withdrawAuthority: TEST_STAKER.toBase58(),
      },
      {
        address: TEST_STAKE_A.toBase58(),
        amountStaked: 2,
        stakingAuthority: TEST_STAKER.toBase58(),
        withdrawAuthority: TEST_STAKER.toBase58(),
      },
    ]);
  });

  describe("getStakeAccountSummary & withdrawStakeTransaction", () => {
    const makeSvc = (
      accountInfo: AccountInfo<Uint8Array>,
      stakeHistory?: Uint8Array
    ) => {
      const conn = makeMockConnection(
        { [TEST_STAKE_A.toBase58()]: accountInfo },
        { stakeHistory }
      );
      return { conn, service: new ServerStakingService(conn, TEST_VOTER) };
    };

    it("reports 0 withdrawable and rejects withdraw for active stake via batched RPC", async () => {
      const { conn, service } = makeSvc(
        makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: TEST_STAKER,
            withdrawer: TEST_STAKER,
            voter: TEST_VOTER,
            stake: 4n * ONE_SOL,
            activationEpoch: 100n,
            deactivationEpoch: U64_MAX,
          }),
          4n * ONE_SOL + TEST_RENT
        )
      );

      const summary = await service.getStakeAccountSummary(TEST_STAKE_A.toBase58());
      expect(conn.getMultipleAccountsInfo).toHaveBeenCalledTimes(1);
      expect(conn.getMinimumBalanceForRentExemption).not.toHaveBeenCalled();
      expect(summary.status).toBe("active");
      expect(summary.withdrawableAmount).toBe(0);
      expect(
        (
          await service.withdrawStakeTransaction({
            walletAddress: TEST_STAKER.toBase58(),
            stakeAccountAddress: TEST_STAKE_A.toBase58(),
          })
        ).success
      ).toBe(false);
    });

    it("rejects withdraw for freshly deactivated stake with 0 inactive lamports", async () => {
      const { service } = makeSvc(
        makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: TEST_STAKER,
            withdrawer: TEST_STAKER,
            voter: TEST_VOTER,
            stake: 3n * ONE_SOL,
            activationEpoch: 100n,
            deactivationEpoch: 1065n,
          }),
          3n * ONE_SOL + TEST_RENT
        )
      );

      expect(
        (
          await service.withdrawStakeTransaction({
            walletAddress: TEST_STAKER.toBase58(),
            stakeAccountAddress: TEST_STAKE_A.toBase58(),
          })
        ).success
      ).toBe(false);
    });

    it("withdraws only the inactive portion during partial cooldown", async () => {
      const { service } = makeSvc(
        makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: TEST_STAKER,
            withdrawer: TEST_STAKER,
            voter: TEST_VOTER,
            stake: 4n * ONE_SOL,
            activationEpoch: 100n,
            deactivationEpoch: 1064n,
          }),
          4n * ONE_SOL + TEST_RENT
        ),
        encodeStakeHistory([
          {
            epoch: 1064n,
            effective: 10n * ONE_SOL,
            activating: 0n,
            deactivating: 4n * ONE_SOL,
          },
        ])
      );

      const summary = await service.getStakeAccountSummary(TEST_STAKE_A.toBase58());
      expect(summary.status).toBe("deactivating");
      expect(summary.withdrawableAmount).toBeCloseTo(0.9, 6);

      const res = await service.withdrawStakeTransaction({
        walletAddress: TEST_STAKER.toBase58(),
        stakeAccountAddress: TEST_STAKE_A.toBase58(),
      });
      expect(res.success).toBe(true);
      if (res.success) {
        const tx = VersionedTransaction.deserialize(decodeBase64(res.transaction));
        expect(readWithdrawLamports(tx)).toBe(900_000_000n);
      }
    });

    it("withdraws full stake + rent when completely inactive", async () => {
      const { service } = makeSvc(
        makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: TEST_STAKER,
            withdrawer: TEST_STAKER,
            voter: TEST_VOTER,
            stake: 3n * ONE_SOL,
            activationEpoch: 100n,
            deactivationEpoch: 200n,
          }),
          3n * ONE_SOL + TEST_RENT
        )
      );

      const summary = await service.getStakeAccountSummary(TEST_STAKE_A.toBase58());
      expect(summary.withdrawableAmount).toBeCloseTo(3 + Number(TEST_RENT) / 1e9, 9);

      const res = await service.withdrawStakeTransaction({
        walletAddress: TEST_STAKER.toBase58(),
        stakeAccountAddress: TEST_STAKE_A.toBase58(),
      });
      expect(res.success).toBe(true);
      if (res.success) {
        const tx = VersionedTransaction.deserialize(decodeBase64(res.transaction));
        expect(readWithdrawLamports(tx)).toBe(3n * ONE_SOL + TEST_RENT);
      }
    });

    it("caps summary and withdraw lamports to exact account.lamports when active === 0n and below rent", async () => {
      const subRentLamports = 1_500_000n;
      const delegated = makeSvc(
        makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: TEST_STAKER,
            withdrawer: TEST_STAKER,
            voter: TEST_VOTER,
            stake: 3n * ONE_SOL,
            activationEpoch: 100n,
            deactivationEpoch: 200n,
          }),
          subRentLamports
        )
      );
      expect(
        (
          await delegated.service.getStakeAccountSummary(TEST_STAKE_A.toBase58())
        ).withdrawableAmount
      ).toBe(Number(subRentLamports) / 1e9);

      const initialized = makeSvc(
        makeAccountInfo(
          encodeInitializedStakeAccount({
            staker: TEST_STAKER,
            withdrawer: TEST_STAKER,
          }),
          subRentLamports
        )
      );
      const res = await initialized.service.withdrawStakeTransaction({
        walletAddress: TEST_STAKER.toBase58(),
        stakeAccountAddress: TEST_STAKE_A.toBase58(),
      });
      expect(res.success).toBe(true);
      if (res.success) {
        const tx = VersionedTransaction.deserialize(decodeBase64(res.transaction));
        expect(readWithdrawLamports(tx)).toBe(subRentLamports);
      }
    });
  });

  describe("deactivateStakeTransaction", () => {
    const makeService = () =>
      new ServerStakingService(
        makeMockConnection({ [TEST_STAKE_A.toBase58()]: ACTIVE_FIVE_SOL_INFO }),
        TEST_VOTER
      );

    it("rejects non-positive and over-delegated withdraw amounts", async () => {
      const service = makeService();
      for (const withdrawAmount of [0, -1, 6]) {
        expect(
          (
            await service.deactivateStakeTransaction({
              walletAddress: TEST_STAKER.toBase58(),
              stakeAccountAddress: TEST_STAKE_A.toBase58(),
              withdrawAmount,
            })
          ).success
        ).toBe(false);
      }
    });

    it("emits 1 ix for full deactivation and collapses sub-rent dust remainders", async () => {
      const service = makeService();
      for (const withdrawAmount of [5, 4.999]) {
        const res = await service.deactivateStakeTransaction({
          walletAddress: TEST_STAKER.toBase58(),
          stakeAccountAddress: TEST_STAKE_A.toBase58(),
          withdrawAmount,
        });
        expect(res.success).toBe(true);
        if (!res.success) continue;
        const tx = VersionedTransaction.deserialize(decodeBase64(res.transaction));
        expect(tx.message.compiledInstructions).toHaveLength(1);
        expect(tx.message.header.numRequiredSignatures).toBe(1);
        expect(getInstructionAccountKey(tx, 0, 0).equals(TEST_STAKE_A)).toBe(true);
      }
    });

    it("emits 4 ixs (splitWithSeed + deactivate) targeting TEST_STAKE_A with 1 signer for partial deactivation", async () => {
      const res = await makeService().deactivateStakeTransaction({
        walletAddress: TEST_STAKER.toBase58(),
        stakeAccountAddress: TEST_STAKE_A.toBase58(),
        withdrawAmount: 2,
      });
      expect(res.success).toBe(true);
      if (!res.success) return;
      const tx = VersionedTransaction.deserialize(decodeBase64(res.transaction));
      expect(tx.message.compiledInstructions).toHaveLength(4);
      expect(tx.message.header.numRequiredSignatures).toBe(1);
      expect(getInstructionProgramId(tx, 3).equals(StakeProgram.programId)).toBe(
        true
      );
      expect(getInstructionAccountKey(tx, 3, 0).equals(TEST_STAKE_A)).toBe(true);
    });
  });

  describe("mergeStakeTransaction", () => {
    type InitializedOverrides = Partial<
      Parameters<typeof encodeInitializedStakeAccount>[0]
    >;
    type DelegatedOverrides = Partial<
      Parameters<typeof encodeDelegatedStakeAccount>[0]
    >;

    const inactive = (overrides: InitializedOverrides = {}) =>
      makeAccountInfo(
        encodeInitializedStakeAccount({
          staker: TEST_STAKER,
          withdrawer: TEST_STAKER,
          ...overrides,
        }),
        ONE_SOL + TEST_RENT
      );
    const active = (overrides: DelegatedOverrides = {}) =>
      makeAccountInfo(
        encodeDelegatedStakeAccount({
          staker: TEST_STAKER,
          withdrawer: TEST_STAKER,
          voter: TEST_VOTER,
          stake: ONE_SOL,
          activationEpoch: 100n,
          creditsObserved: 500n,
          ...overrides,
        }),
        ONE_SOL + TEST_RENT
      );
    const activating = (overrides: DelegatedOverrides = {}) =>
      makeAccountInfo(
        encodeDelegatedStakeAccount({
          staker: TEST_STAKER,
          withdrawer: TEST_STAKER,
          voter: TEST_VOTER,
          stake: ONE_SOL,
          activationEpoch: 1065n,
          ...overrides,
        }),
        ONE_SOL + TEST_RENT
      );

    const merge = async (
      source: AccountInfo<Uint8Array>,
      destination: AccountInfo<Uint8Array>,
      stakeHistory?: Uint8Array
    ) => {
      const conn = makeMockConnection(
        {
          [TEST_STAKE_A.toBase58()]: source,
          [TEST_STAKE_B.toBase58()]: destination,
        },
        { stakeHistory }
      );
      const service = new ServerStakingService(conn, TEST_VOTER);
      return service.mergeStakeTransaction({
        walletAddress: TEST_STAKER.toBase58(),
        sourceStakeAddress: TEST_STAKE_A.toBase58(),
        destinationStakeAddress: TEST_STAKE_B.toBase58(),
      });
    };

    const transientWarmupHistory = encodeStakeHistory([
      { epoch: 1064n, effective: 1_000n, activating: 2_000n, deactivating: 0n },
    ]);
    const transientCooldownHistory = encodeStakeHistory([
      { epoch: 1064n, effective: 1_010n, activating: 0n, deactivating: 1_000n },
    ]);

    it.each<
      [
        string,
        AccountInfo<Uint8Array>,
        AccountInfo<Uint8Array>,
        RegExp,
        Uint8Array?,
      ]
    >([
      [
        "mismatched staker",
        inactive(),
        inactive({ staker: TEST_OTHER_STAKER }),
        /authorized staker/i,
      ],
      [
        "mismatched withdrawer",
        inactive(),
        inactive({ withdrawer: TEST_OTHER_STAKER }),
        /withdraw authority/i,
      ],
      [
        "mismatched lockup",
        inactive({ lockupEpoch: 0n, custodian: TEST_STAKER }),
        inactive({ lockupEpoch: 9999n, custodian: TEST_CUSTODIAN }),
        /lockup configuration/i,
      ],
      [
        "mismatched voter",
        active(),
        active({ voter: TEST_OTHER_VOTER }),
        /delegated vote account/i,
      ],
      [
        "mismatched creditsObserved",
        active({ creditsObserved: 10n }),
        active({ creditsObserved: 20n }),
        /vote credits observed/i,
      ],
      [
        "transient partial warmup",
        makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: TEST_STAKER,
            withdrawer: TEST_STAKER,
            voter: TEST_VOTER,
            stake: 1_000n,
            activationEpoch: 1064n,
          }),
          1_000n + TEST_RENT
        ),
        inactive(),
        /partially activating or deactivating/i,
        transientWarmupHistory,
      ],
      [
        "transient partial cooldown",
        makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: TEST_STAKER,
            withdrawer: TEST_STAKER,
            voter: TEST_VOTER,
            stake: 505n,
            activationEpoch: 90n,
            deactivationEpoch: 1064n,
          }),
          505n + TEST_RENT
        ),
        inactive(),
        /partially activating or deactivating/i,
        transientCooldownHistory,
      ],
      [
        "activating -> inactive order",
        activating(),
        inactive(),
        /Select the activating stake as the destination/i,
      ],
    ])("rejects %s", async (_label, src, dst, expectedError, history) => {
      const res = await merge(src, dst, history);
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error).toMatch(expectedError);
      }
    });

    it.each<[string, AccountInfo<Uint8Array>, AccountInfo<Uint8Array>]>([
      ["inactive -> inactive", inactive(), inactive()],
      ["active -> active", active(), active()],
      ["inactive -> activating", inactive(), activating()],
      ["same-epoch activating -> activating", activating(), activating()],
    ])("accepts %s with destination[0] and source[1]", async (_label, src, dst) => {
      const res = await merge(src, dst);
      expect(res.success).toBe(true);
      if (!res.success) return;
      const tx = VersionedTransaction.deserialize(decodeBase64(res.transaction));
      expect(tx.message.compiledInstructions).toHaveLength(1);
      expect(tx.message.header.numRequiredSignatures).toBe(1);
      expect(getInstructionProgramId(tx, 0).equals(StakeProgram.programId)).toBe(
        true
      );
      // StakeProgram.merge account order: [0] destination, [1] source
      expect(getInstructionAccountKey(tx, 0, 0).equals(TEST_STAKE_B)).toBe(true);
      expect(getInstructionAccountKey(tx, 0, 1).equals(TEST_STAKE_A)).toBe(true);
    });
  });

  describe("transaction wire envelopes (txv1 default vs legacy fallback)", () => {
    it("rejects stake below minimum and produces single-signer 0x81 v1 delegate envelopes by default", async () => {
      const service = new ServerStakingService(makeMockConnection(), TEST_VOTER);

      expect(
        (
          await service.createStakeTransaction({
            walletAddress: TEST_STAKER.toBase58(),
            amount: 0.0001,
          })
        ).success
      ).toBe(false);

      for (const transactionVersion of [undefined, "v1"] as const) {
        const res = await service.createStakeTransaction({
          walletAddress: TEST_STAKER.toBase58(),
          amount: 1.5,
          transactionVersion,
        });
        expect(res.success).toBe(true);
        if (!res.success) continue;

        expect(res.blockhash).toBe(RECENT_BLOCKHASH);
        expect(res.lastValidBlockHeight).toBe(350_000_000);
        const wireBytes = decodeBase64(res.transaction);
        const tx = VersionedTransaction.deserialize(wireBytes);
        expect(wireBytes[0]).toBe(0x81);
        expect(tx.version).toBe(1);
        expect(tx.message).toBeInstanceOf(MessageV1);
        const message = tx.message as MessageV1;
        expect(message.header.numRequiredSignatures).toBe(1);
        expect(message.staticAccountKeys[0].equals(TEST_STAKER)).toBe(true);
        expect(message.transactionConfig).toEqual({
          computeUnitLimit: DEFAULT_V1_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit: DEFAULT_V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        });
        const stakePubkey = new PublicKey(res.stakeAccount!);
        expect(
          getRequiredSignerKeys(tx).some((key) => key.equals(stakePubkey))
        ).toBe(false);
        // ix[2] is StakeProgram.delegate: [0] stakePubkey, [1] votePubkey
        expect(getInstructionProgramId(tx, 2).equals(StakeProgram.programId)).toBe(
          true
        );
        expect(getInstructionAccountKey(tx, 2, 0).equals(stakePubkey)).toBe(true);
        expect(getInstructionAccountKey(tx, 2, 1).equals(TEST_VOTER)).toBe(true);
      }
    });

    it("emits single-signer legacy wire envelopes for createStake and partial deactivate", async () => {
      const service = new ServerStakingService(
        makeMockConnection({ [TEST_STAKE_A.toBase58()]: ACTIVE_FIVE_SOL_INFO }),
        TEST_VOTER
      );

      const results = [
        await service.createStakeTransaction({
          walletAddress: TEST_STAKER.toBase58(),
          amount: 1.5,
          transactionVersion: "legacy",
        }),
        await service.deactivateStakeTransaction({
          walletAddress: TEST_STAKER.toBase58(),
          stakeAccountAddress: TEST_STAKE_A.toBase58(),
          withdrawAmount: 2,
          transactionVersion: "legacy",
        }),
      ];

      for (const res of results) {
        expect(res.success).toBe(true);
        if (!res.success) continue;
        const wireBytes = decodeBase64(res.transaction);
        const tx = VersionedTransaction.deserialize(wireBytes);
        expect(wireBytes[0]).toBe(1);
        expect(wireBytes.byteLength).toBeLessThan(1232);
        expect(tx.version).toBe("legacy");
        expect(tx.message).toBeInstanceOf(Message);
        expect(tx.message.header.numRequiredSignatures).toBe(1);
        expect(tx.message.staticAccountKeys[0].equals(TEST_STAKER)).toBe(true);
      }
    });
  });
});
