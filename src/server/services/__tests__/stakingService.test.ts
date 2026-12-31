import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  Keypair,
  MessageV1,
  PublicKey,
  StakeProgram,
  SYSVAR_STAKE_HISTORY_PUBKEY,
  VersionedTransaction,
  type AccountInfo,
  type Connection,
} from "@solana/web3.js";
import {
  DEFAULT_V1_COMPUTE_UNIT_LIMIT,
  DEFAULT_V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  ServerStakingService,
} from "@/server/services/stakingService";
import { decodeBase64, solToLamports } from "@/utils/solana";
import {
  encodeDelegatedStakeAccount,
  encodeInitializedStakeAccount,
  encodeStakeHistory,
  makeAccountInfo,
  U64_MAX,
} from "@/server/utils/__tests__/fixtures";

const RENT = 2_282_880n;
const ONE_SOL = 1_000_000_000n;
const RECENT_BLOCKHASH = "11111111111111111111111111111111";

const getRequiredSignerKeys = (tx: VersionedTransaction): PublicKey[] =>
  tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures);

const hasNonZeroSignatureFor = (
  tx: VersionedTransaction,
  pubkey: PublicKey
): boolean => {
  const index = getRequiredSignerKeys(tx).findIndex((key) =>
    key.equals(pubkey)
  );
  const signature = index >= 0 ? tx.signatures[index] : undefined;
  return Boolean(signature && signature.some((byte) => byte !== 0));
};

const verifyAllSignatures = async (
  tx: VersionedTransaction
): Promise<boolean> => {
  const signerKeys = getRequiredSignerKeys(tx);
  if (tx.signatures.length !== signerKeys.length) {
    return false;
  }
  const messageBytes = tx.message.serialize();
  for (let i = 0; i < signerKeys.length; i += 1) {
    const signature = tx.signatures[i];
    if (!signature || !signature.some((byte) => byte !== 0)) {
      return false;
    }
    if (!(await signerKeys[i].verifySignature(signature, messageBytes))) {
      return false;
    }
  }
  return true;
};

const assertV1Envelope = (
  wireBytes: Uint8Array,
  tx: VersionedTransaction
): MessageV1 => {
  expect(wireBytes[0]).toBe(0x81);
  expect(tx.version).toBe(1);
  expect(tx.message.version).toBe(1);
  expect(tx.message).toBeInstanceOf(MessageV1);
  const message = tx.message as MessageV1;
  expect(message.transactionConfig?.computeUnitLimit).toBeGreaterThan(0);
  expect(
    message.transactionConfig?.loadedAccountsDataSizeLimit
  ).toBeGreaterThan(0);
  return message;
};

const getInstructionProgramId = (
  tx: VersionedTransaction,
  index: number
): PublicKey =>
  tx.message.staticAccountKeys[
    tx.message.compiledInstructions[index].programIdIndex
  ];

describe("ServerStakingService (Web3.js v3)", () => {
  let user: Keypair;
  let otherUser: Keypair;
  let validatorVote: Keypair;
  let otherVote: Keypair;
  let stakeAddrA: PublicKey;
  let stakeAddrB: PublicKey;

  beforeAll(async () => {
    user = await Keypair.generate();
    otherUser = await Keypair.generate();
    validatorVote = await Keypair.generate();
    otherVote = await Keypair.generate();
    stakeAddrA = (await Keypair.generate()).publicKey;
    stakeAddrB = (await Keypair.generate()).publicKey;
  });

  const makeMockConnection = (overrides: Record<string, unknown> = {}) => {
    return {
      getBalance: vi.fn(async () => 5_500_000_000n),
      getEpochInfo: vi.fn(async () => ({
        epoch: 1065n,
        slotIndex: 100n,
        slotsInEpoch: 432_000n,
        absoluteSlot: 460_000_100n,
      })),
      getMinimumBalanceForRentExemption: vi.fn(async () => RENT),
      getLatestBlockhash: vi.fn(async () => ({
        blockhash: RECENT_BLOCKHASH,
        lastValidBlockHeight: 350_000_000n,
      })),
      getProgramAccounts: vi.fn(async () => []),
      getAccountInfo: vi.fn(async (pubkey: PublicKey) => {
        if (pubkey.equals(SYSVAR_STAKE_HISTORY_PUBKEY)) {
          return makeAccountInfo(encodeStakeHistory([]), 1_000_000n);
        }
        return null;
      }),
      ...overrides,
    } as unknown as Connection;
  };

  it("reads wallet balance and current epoch from bigint RPC values", async () => {
    const conn = makeMockConnection();
    const service = new ServerStakingService(conn, validatorVote.publicKey);

    expect(await service.getWalletBalance(user.publicKey.toBase58())).toBe(5.5);
    expect(await service.getCurrentEpoch()).toBe(1065);
    expect(await service.getMinimumBalanceForRentExemption()).toBe(RENT);
  });

  it("decodes stake pools and sorts poolsByAuthority descending", async () => {
    const smallData = encodeDelegatedStakeAccount({
      staker: user.publicKey,
      withdrawer: user.publicKey,
      voter: validatorVote.publicKey,
      stake: 2n * ONE_SOL,
      activationEpoch: 100n,
    });
    const largeData = encodeDelegatedStakeAccount({
      staker: user.publicKey,
      withdrawer: otherUser.publicKey,
      voter: validatorVote.publicKey,
      stake: 10n * ONE_SOL,
      activationEpoch: 100n,
    });
    const uninitializedData = new Uint8Array(200);

    const conn = makeMockConnection({
      getProgramAccounts: vi.fn(async () => [
        { pubkey: stakeAddrA, account: makeAccountInfo(smallData, 2n * ONE_SOL + RENT) },
        { pubkey: stakeAddrB, account: makeAccountInfo(largeData, 10n * ONE_SOL + RENT) },
        {
          pubkey: (await Keypair.generate()).publicKey,
          account: makeAccountInfo(uninitializedData, RENT),
        },
      ]),
    });

    const service = new ServerStakingService(conn, validatorVote.publicKey);
    const pools = await service.getStakePools();
    expect(pools).toHaveLength(2);
    expect(pools[0].amountStaked).toBe(2);

    const byAuth = await service.getStakePoolsByAuthority(user.publicKey.toBase58());
    expect(byAuth).toHaveLength(2);
    expect(byAuth[0]).toEqual({
      address: stakeAddrB.toBase58(),
      amountStaked: 10,
      stakingAuthority: user.publicKey.toBase58(),
      withdrawAuthority: otherUser.publicKey.toBase58(),
    });
  });

  it("computes stake account summary across active, deactivating, and inactive states", async () => {
    const makeSummaryFor = async (opts: {
      activationEpoch: bigint;
      deactivationEpoch: bigint;
      stakeHistory?: Array<{
        epoch: bigint;
        effective: bigint;
        activating: bigint;
        deactivating: bigint;
      }>;
    }) => {
      const data = encodeDelegatedStakeAccount({
        staker: user.publicKey,
        withdrawer: user.publicKey,
        voter: validatorVote.publicKey,
        stake: 4n * ONE_SOL,
        activationEpoch: opts.activationEpoch,
        deactivationEpoch: opts.deactivationEpoch,
        rentExemptReserve: RENT,
      });

      const conn = makeMockConnection({
        getAccountInfo: vi.fn(async (pubkey: PublicKey) => {
          if (pubkey.equals(SYSVAR_STAKE_HISTORY_PUBKEY)) {
            return makeAccountInfo(
              encodeStakeHistory(opts.stakeHistory ?? []),
              1_000_000n
            );
          }
          return makeAccountInfo(data, 4n * ONE_SOL + RENT);
        }),
      });
      const service = new ServerStakingService(conn, validatorVote.publicKey);
      return service.getStakeAccountSummary(stakeAddrA.toBase58());
    };

    const active = await makeSummaryFor({
      activationEpoch: 100n,
      deactivationEpoch: U64_MAX,
    });
    expect(active.status).toBe("active");
    expect(active.activeStake).toBe(4);
    expect(active.withdrawableAmount).toBe(0);

    const deactivating = await makeSummaryFor({
      activationEpoch: 100n,
      deactivationEpoch: 1064n,
      stakeHistory: [
        {
          epoch: 1064n,
          effective: 10n * ONE_SOL,
          activating: 0n,
          deactivating: 4n * ONE_SOL,
        },
      ],
    });
    expect(deactivating.status).toBe("deactivating");
    expect(deactivating.activeStake).toBeCloseTo(3.1, 6);
    expect(deactivating.inactiveStake).toBeCloseTo(0.9, 6);
    expect(deactivating.withdrawableAmount).toBeCloseTo(0.9, 6);

    const inactive = await makeSummaryFor({
      activationEpoch: 100n,
      deactivationEpoch: 200n,
    });
    expect(inactive.status).toBe("inactive");
    expect(inactive.withdrawableAmount).toBeCloseTo(4 + Number(RENT) / 1e9, 9);
  });

  it("prepares createStakeTransaction with valid txv1 base64 wire tx and non-zero stake account partial signature", async () => {
    const conn = makeMockConnection();
    const service = new ServerStakingService(conn, validatorVote.publicKey);

    const tooSmall = await service.createStakeTransaction({
      walletAddress: user.publicKey.toBase58(),
      amount: 0.0001,
    });
    expect(tooSmall.success).toBe(false);

    const res = await service.createStakeTransaction({
      walletAddress: user.publicKey.toBase58(),
      amount: 1.5,
    });
    expect(res.success).toBe(true);
    if (!res.success) return;

    const stakePubkey = new PublicKey(res.stakeAccount!);
    const wireBytes = decodeBase64(res.transaction);
    const tx = VersionedTransaction.deserialize(wireBytes);
    const message = assertV1Envelope(wireBytes, tx);

    expect(res.blockhash).toBe(RECENT_BLOCKHASH);
    expect(res.lastValidBlockHeight).toBe(350_000_000);
    expect(message.staticAccountKeys[0].equals(user.publicKey)).toBe(true);
    expect(message.recentBlockhash).toBe(RECENT_BLOCKHASH);
    // StakeProgram.createAccount (System create + Stake initialize) + delegate
    expect(message.compiledInstructions).toHaveLength(3);
    expect(getInstructionProgramId(tx, 2).equals(StakeProgram.programId)).toBe(
      true
    );
    expect(hasNonZeroSignatureFor(tx, stakePubkey)).toBe(true);
    expect(hasNonZeroSignatureFor(tx, user.publicKey)).toBe(false);
  });

  it("prepares deactivateStakeTransaction for both full deactivation and partial split+deactivate", async () => {
    const stakeData = encodeDelegatedStakeAccount({
      staker: user.publicKey,
      withdrawer: user.publicKey,
      voter: validatorVote.publicKey,
      stake: 5n * ONE_SOL,
      activationEpoch: 100n,
      rentExemptReserve: RENT,
    });
    const conn = makeMockConnection({
      getAccountInfo: vi.fn(async () =>
        makeAccountInfo(stakeData, 5n * ONE_SOL + RENT)
      ),
    });
    const service = new ServerStakingService(conn, validatorVote.publicKey);

    // Full deactivation (1 instruction: deactivate)
    const full = await service.deactivateStakeTransaction({
      walletAddress: user.publicKey.toBase58(),
      stakeAccountAddress: stakeAddrA.toBase58(),
      withdrawAmount: 5,
    });
    expect(full.success).toBe(true);
    if (!full.success) return;
    const fullWire = decodeBase64(full.transaction);
    const fullTx = VersionedTransaction.deserialize(fullWire);
    const fullMsg = assertV1Envelope(fullWire, fullTx);
    expect(full.blockhash).toBe(RECENT_BLOCKHASH);
    expect(full.lastValidBlockHeight).toBe(350_000_000);
    expect(fullMsg.compiledInstructions).toHaveLength(1);
    expect(
      getInstructionProgramId(fullTx, 0).equals(StakeProgram.programId)
    ).toBe(true);

    // Partial deactivation (split creates+splits account + deactivate = 3 instructions, partially signed by split keypair)
    const partial = await service.deactivateStakeTransaction({
      walletAddress: user.publicKey.toBase58(),
      stakeAccountAddress: stakeAddrA.toBase58(),
      withdrawAmount: 2,
    });
    expect(partial.success).toBe(true);
    if (!partial.success) return;
    const partialWire = decodeBase64(partial.transaction);
    const partialTx = VersionedTransaction.deserialize(partialWire);
    const partialMsg = assertV1Envelope(partialWire, partialTx);
    expect(partial.blockhash).toBe(RECENT_BLOCKHASH);
    expect(partial.lastValidBlockHeight).toBe(350_000_000);
    expect(partialMsg.compiledInstructions).toHaveLength(3);
    expect(partialMsg.staticAccountKeys[0].equals(user.publicKey)).toBe(true);
    const signerKeys = getRequiredSignerKeys(partialTx);
    expect(signerKeys).toHaveLength(2);
    expect(partialTx.signatures).toHaveLength(2);
    const splitSigner = signerKeys.find((k) => !k.equals(user.publicKey))!;
    expect(hasNonZeroSignatureFor(partialTx, splitSigner)).toBe(true);
    expect(hasNonZeroSignatureFor(partialTx, user.publicKey)).toBe(false);
    expect(solToLamports(2)).toBe(2_000_000_000);
  });

  it("rejects withdraw for active stake and prepares withdrawStakeTransaction for inactive stake", async () => {
    const activeData = encodeDelegatedStakeAccount({
      staker: user.publicKey,
      withdrawer: user.publicKey,
      voter: validatorVote.publicKey,
      stake: 3n * ONE_SOL,
      activationEpoch: 100n,
      deactivationEpoch: U64_MAX,
      rentExemptReserve: RENT,
    });
    const inactiveData = encodeDelegatedStakeAccount({
      staker: user.publicKey,
      withdrawer: user.publicKey,
      voter: validatorVote.publicKey,
      stake: 3n * ONE_SOL,
      activationEpoch: 100n,
      deactivationEpoch: 200n,
      rentExemptReserve: RENT,
    });

    const activeService = new ServerStakingService(
      makeMockConnection({
        getAccountInfo: vi.fn(async (pubkey: PublicKey) =>
          pubkey.equals(SYSVAR_STAKE_HISTORY_PUBKEY)
            ? makeAccountInfo(encodeStakeHistory([]), 1_000_000n)
            : makeAccountInfo(activeData, 3n * ONE_SOL + RENT)
        ),
      }),
      validatorVote.publicKey
    );
    const rejected = await activeService.withdrawStakeTransaction({
      walletAddress: user.publicKey.toBase58(),
      stakeAccountAddress: stakeAddrA.toBase58(),
    });
    expect(rejected.success).toBe(false);

    const inactiveService = new ServerStakingService(
      makeMockConnection({
        getAccountInfo: vi.fn(async (pubkey: PublicKey) =>
          pubkey.equals(SYSVAR_STAKE_HISTORY_PUBKEY)
            ? makeAccountInfo(encodeStakeHistory([]), 1_000_000n)
            : makeAccountInfo(inactiveData, 3n * ONE_SOL + RENT)
        ),
      }),
      validatorVote.publicKey
    );
    const ok = await inactiveService.withdrawStakeTransaction({
      walletAddress: user.publicKey.toBase58(),
      stakeAccountAddress: stakeAddrA.toBase58(),
    });
    expect(ok.success).toBe(true);
    if (!ok.success) return;

    const wireBytes = decodeBase64(ok.transaction);
    const tx = VersionedTransaction.deserialize(wireBytes);
    const message = assertV1Envelope(wireBytes, tx);
    expect(ok.blockhash).toBe(RECENT_BLOCKHASH);
    expect(ok.lastValidBlockHeight).toBe(350_000_000);
    expect(message.compiledInstructions).toHaveLength(1);
    expect(getInstructionProgramId(tx, 0).equals(StakeProgram.programId)).toBe(
      true
    );
    expect(message.staticAccountKeys[0].equals(user.publicKey)).toBe(true);
  });

  describe("mergeStakeTransaction", () => {
    const setupMergeService = (
      source: AccountInfo<Uint8Array>,
      destination: AccountInfo<Uint8Array>,
      history = encodeStakeHistory([])
    ) => {
      const conn = makeMockConnection({
        getAccountInfo: vi.fn(async (pubkey: PublicKey) => {
          if (pubkey.equals(SYSVAR_STAKE_HISTORY_PUBKEY)) {
            return makeAccountInfo(history, 1_000_000n);
          }
          if (pubkey.equals(stakeAddrA)) return source;
          if (pubkey.equals(stakeAddrB)) return destination;
          return null;
        }),
      });
      return new ServerStakingService(conn, validatorVote.publicKey);
    };

    it("rejects mismatched staker/withdrawer, voter, credits, transient activation, and activating->inactive", async () => {
      // Mismatched staker authority
      const diffAuth = setupMergeService(
        makeAccountInfo(
          encodeInitializedStakeAccount({
            staker: user.publicKey,
            withdrawer: user.publicKey,
          }),
          ONE_SOL + RENT
        ),
        makeAccountInfo(
          encodeInitializedStakeAccount({
            staker: otherUser.publicKey,
            withdrawer: user.publicKey,
          }),
          ONE_SOL + RENT
        )
      );
      expect(
        (
          await diffAuth.mergeStakeTransaction({
            walletAddress: user.publicKey.toBase58(),
            sourceStakeAddress: stakeAddrA.toBase58(),
            destinationStakeAddress: stakeAddrB.toBase58(),
          })
        ).success
      ).toBe(false);

      // Mismatched voter
      const diffVoter = setupMergeService(
        makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: user.publicKey,
            withdrawer: user.publicKey,
            voter: validatorVote.publicKey,
            stake: ONE_SOL,
            activationEpoch: 100n,
          }),
          ONE_SOL + RENT
        ),
        makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: user.publicKey,
            withdrawer: user.publicKey,
            voter: otherVote.publicKey,
            stake: ONE_SOL,
            activationEpoch: 100n,
          }),
          ONE_SOL + RENT
        )
      );
      expect(
        (
          await diffVoter.mergeStakeTransaction({
            walletAddress: user.publicKey.toBase58(),
            sourceStakeAddress: stakeAddrA.toBase58(),
            destinationStakeAddress: stakeAddrB.toBase58(),
          })
        ).success
      ).toBe(false);

      // Mismatched creditsObserved
      const diffCredits = setupMergeService(
        makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: user.publicKey,
            withdrawer: user.publicKey,
            voter: validatorVote.publicKey,
            stake: ONE_SOL,
            activationEpoch: 100n,
            creditsObserved: 10n,
          }),
          ONE_SOL + RENT
        ),
        makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: user.publicKey,
            withdrawer: user.publicKey,
            voter: validatorVote.publicKey,
            stake: ONE_SOL,
            activationEpoch: 100n,
            creditsObserved: 20n,
          }),
          ONE_SOL + RENT
        )
      );
      expect(
        (
          await diffCredits.mergeStakeTransaction({
            walletAddress: user.publicKey.toBase58(),
            sourceStakeAddress: stakeAddrA.toBase58(),
            destinationStakeAddress: stakeAddrB.toBase58(),
          })
        ).success
      ).toBe(false);

      // Transient activating stake
      const transient = setupMergeService(
        makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: user.publicKey,
            withdrawer: user.publicKey,
            voter: validatorVote.publicKey,
            stake: 1_000n,
            activationEpoch: 1064n,
          }),
          1_000n + RENT
        ),
        makeAccountInfo(
          encodeInitializedStakeAccount({
            staker: user.publicKey,
            withdrawer: user.publicKey,
          }),
          ONE_SOL + RENT
        ),
        encodeStakeHistory([
          {
            epoch: 1064n,
            effective: 1_000n,
            activating: 2_000n,
            deactivating: 0n,
          },
        ])
      );
      expect(
        (
          await transient.mergeStakeTransaction({
            walletAddress: user.publicKey.toBase58(),
            sourceStakeAddress: stakeAddrA.toBase58(),
            destinationStakeAddress: stakeAddrB.toBase58(),
          })
        ).success
      ).toBe(false);

      // Activating source -> inactive destination rejected
      const wrongOrder = setupMergeService(
        makeAccountInfo(
          encodeDelegatedStakeAccount({
            staker: user.publicKey,
            withdrawer: user.publicKey,
            voter: validatorVote.publicKey,
            stake: ONE_SOL,
            activationEpoch: 1065n,
          }),
          ONE_SOL + RENT
        ),
        makeAccountInfo(
          encodeInitializedStakeAccount({
            staker: user.publicKey,
            withdrawer: user.publicKey,
          }),
          ONE_SOL + RENT
        )
      );
      expect(
        (
          await wrongOrder.mergeStakeTransaction({
            walletAddress: user.publicKey.toBase58(),
            sourceStakeAddress: stakeAddrA.toBase58(),
            destinationStakeAddress: stakeAddrB.toBase58(),
          })
        ).success
      ).toBe(false);
    });

    it("prepares valid merge transactions for inactive+inactive, active+active, and inactive+activating", async () => {
      const inactiveInit = makeAccountInfo(
        encodeInitializedStakeAccount({
          staker: user.publicKey,
          withdrawer: user.publicKey,
        }),
        ONE_SOL + RENT
      );
      const activeStake = makeAccountInfo(
        encodeDelegatedStakeAccount({
          staker: user.publicKey,
          withdrawer: user.publicKey,
          voter: validatorVote.publicKey,
          stake: ONE_SOL,
          activationEpoch: 100n,
          creditsObserved: 500n,
        }),
        ONE_SOL + RENT
      );
      const activatingStake = makeAccountInfo(
        encodeDelegatedStakeAccount({
          staker: user.publicKey,
          withdrawer: user.publicKey,
          voter: validatorVote.publicKey,
          stake: ONE_SOL,
          activationEpoch: 1065n,
        }),
        ONE_SOL + RENT
      );

      for (const [src, dst] of [
        [inactiveInit, inactiveInit],
        [activeStake, activeStake],
        [inactiveInit, activatingStake],
      ] as const) {
        const svc = setupMergeService(src, dst);
        const res = await svc.mergeStakeTransaction({
          walletAddress: user.publicKey.toBase58(),
          sourceStakeAddress: stakeAddrA.toBase58(),
          destinationStakeAddress: stakeAddrB.toBase58(),
        });
        expect(res.success).toBe(true);
        if (!res.success) continue;
        const wireBytes = decodeBase64(res.transaction);
        const tx = VersionedTransaction.deserialize(wireBytes);
        const message = assertV1Envelope(wireBytes, tx);
        expect(res.blockhash).toBe(RECENT_BLOCKHASH);
        expect(res.lastValidBlockHeight).toBe(350_000_000);
        expect(message.compiledInstructions).toHaveLength(1);
        expect(
          getInstructionProgramId(tx, 0).equals(StakeProgram.programId)
        ).toBe(true);
        expect(message.staticAccountKeys[0].equals(user.publicKey)).toBe(true);
      }
    });
  });

  describe("txv1 resource limit configuration", () => {
    it("derives computeUnitLimit and 32 KiB page-aligned loadedAccountsDataSizeLimit from simulateTransaction", async () => {
      const simulateTransaction = vi.fn<
        (
          tx: VersionedTransaction,
          config?: { sigVerify?: boolean; replaceRecentBlockhash?: boolean }
        ) => Promise<{
          context: { slot: bigint };
          value: {
            err: null;
            logs: string[];
            unitsConsumed: bigint;
            loadedAccountsDataSize: number;
          };
        }>
      >(async () => ({
        context: { slot: 488_000_000n },
        value: {
          err: null,
          logs: [],
          unitsConsumed: 24_406n,
          loadedAccountsDataSize: 232_955,
        },
      }));
      const conn = makeMockConnection({ simulateTransaction });
      const service = new ServerStakingService(conn, validatorVote.publicKey);

      const res = await service.createStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        amount: 1.5,
      });
      expect(res.success).toBe(true);
      if (!res.success) return;

      expect(simulateTransaction).toHaveBeenCalledTimes(1);
      const [probeTx, probeConfig] = simulateTransaction.mock.calls[0];
      expect(probeTx).toBeInstanceOf(VersionedTransaction);
      expect(probeTx.version).toBe(1);
      expect(probeConfig).toEqual({
        sigVerify: false,
        replaceRecentBlockhash: true,
      });

      const wireBytes = decodeBase64(res.transaction);
      const tx = VersionedTransaction.deserialize(wireBytes);
      const message = assertV1Envelope(wireBytes, tx);
      // max(50_000, ceil(24_406 * 1.5)) = 50_000; ceil((232_955 + 32_768) / 32_768) * 32_768 = 294_912
      expect(message.transactionConfig).toEqual({
        computeUnitLimit: 50_000,
        loadedAccountsDataSizeLimit: 294_912,
      });
    });

    it("falls back to safe Core BPF Stake defaults when simulateTransaction fails, rejects, or is absent", async () => {
      const cases = [
        makeMockConnection(),
        makeMockConnection({
          simulateTransaction: vi.fn(async () => ({
            context: { slot: 488_000_000n },
            value: { err: { InstructionError: [0, "Custom"] }, logs: [] },
          })),
        }),
        makeMockConnection({
          simulateTransaction: vi.fn(async () => {
            throw new Error("RPC unavailable");
          }),
        }),
      ];

      for (const conn of cases) {
        const service = new ServerStakingService(conn, validatorVote.publicKey);
        const res = await service.createStakeTransaction({
          walletAddress: user.publicKey.toBase58(),
          amount: 1.5,
        });
        expect(res.success).toBe(true);
        if (!res.success) continue;

        const wireBytes = decodeBase64(res.transaction);
        const tx = VersionedTransaction.deserialize(wireBytes);
        const message = assertV1Envelope(wireBytes, tx);
        expect(message.transactionConfig).toEqual({
          computeUnitLimit: DEFAULT_V1_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit: DEFAULT_V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        });
      }
    });
  });

  describe("server-to-client co-signing round-trip", () => {
    it("preserves server stakeAccount signature when client co-signs createStakeTransaction", async () => {
      const conn = makeMockConnection();
      const service = new ServerStakingService(conn, validatorVote.publicKey);

      const res = await service.createStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        amount: 2,
      });
      expect(res.success).toBe(true);
      if (!res.success) return;

      const stakePubkey = new PublicKey(res.stakeAccount!);
      const clientTx = VersionedTransaction.deserialize(
        decodeBase64(res.transaction)
      );
      await clientTx.sign([user]);

      expect(hasNonZeroSignatureFor(clientTx, stakePubkey)).toBe(true);
      expect(hasNonZeroSignatureFor(clientTx, user.publicKey)).toBe(true);
      expect(await verifyAllSignatures(clientTx)).toBe(true);

      const wire = clientTx.serialize();
      expect(wire).toBeInstanceOf(Uint8Array);
      expect(wire[0]).toBe(0x81);
      expect(wire.length).toBeGreaterThan(0);
    });

    it("preserves server splitStakeAccount signature when client co-signs partial deactivateStakeTransaction", async () => {
      const stakeData = encodeDelegatedStakeAccount({
        staker: user.publicKey,
        withdrawer: user.publicKey,
        voter: validatorVote.publicKey,
        stake: 5n * ONE_SOL,
        activationEpoch: 100n,
        rentExemptReserve: RENT,
      });
      const conn = makeMockConnection({
        getAccountInfo: vi.fn(async () =>
          makeAccountInfo(stakeData, 5n * ONE_SOL + RENT)
        ),
      });
      const service = new ServerStakingService(conn, validatorVote.publicKey);

      const res = await service.deactivateStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        stakeAccountAddress: stakeAddrA.toBase58(),
        withdrawAmount: 2,
      });
      expect(res.success).toBe(true);
      if (!res.success) return;

      const clientTx = VersionedTransaction.deserialize(
        decodeBase64(res.transaction)
      );
      await clientTx.sign([user]);

      expect(clientTx.signatures).toHaveLength(2);
      expect(
        clientTx.signatures.every((sig) => sig.some((byte) => byte !== 0))
      ).toBe(true);
      expect(await verifyAllSignatures(clientTx)).toBe(true);

      const wire = clientTx.serialize();
      expect(wire).toBeInstanceOf(Uint8Array);
      expect(wire[0]).toBe(0x81);
      expect(wire.length).toBeGreaterThan(0);
    });

    it("verifies single-signer withdrawStakeTransaction and mergeStakeTransaction after client signing", async () => {
      const inactiveData = encodeDelegatedStakeAccount({
        staker: user.publicKey,
        withdrawer: user.publicKey,
        voter: validatorVote.publicKey,
        stake: 3n * ONE_SOL,
        activationEpoch: 100n,
        deactivationEpoch: 200n,
        rentExemptReserve: RENT,
      });
      const conn = makeMockConnection({
        getAccountInfo: vi.fn(async (pubkey: PublicKey) => {
          if (pubkey.equals(SYSVAR_STAKE_HISTORY_PUBKEY)) {
            return makeAccountInfo(encodeStakeHistory([]), 1_000_000n);
          }
          if (pubkey.equals(stakeAddrA) || pubkey.equals(stakeAddrB)) {
            return makeAccountInfo(inactiveData, 3n * ONE_SOL + RENT);
          }
          return null;
        }),
      });
      const service = new ServerStakingService(conn, validatorVote.publicKey);

      const withdrawRes = await service.withdrawStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        stakeAccountAddress: stakeAddrA.toBase58(),
      });
      expect(withdrawRes.success).toBe(true);
      if (!withdrawRes.success) return;

      const withdrawTx = VersionedTransaction.deserialize(
        decodeBase64(withdrawRes.transaction)
      );
      await withdrawTx.sign([user]);
      expect(await verifyAllSignatures(withdrawTx)).toBe(true);
      expect(withdrawTx.serialize()[0]).toBe(0x81);

      const mergeRes = await service.mergeStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        sourceStakeAddress: stakeAddrA.toBase58(),
        destinationStakeAddress: stakeAddrB.toBase58(),
      });
      expect(mergeRes.success).toBe(true);
      if (!mergeRes.success) return;

      const mergeTx = VersionedTransaction.deserialize(
        decodeBase64(mergeRes.transaction)
      );
      await mergeTx.sign([user]);
      expect(await verifyAllSignatures(mergeTx)).toBe(true);
      expect(mergeTx.serialize()[0]).toBe(0x81);
    });
  });
});

