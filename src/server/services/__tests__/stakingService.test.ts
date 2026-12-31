import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  Keypair,
  PublicKey,
  StakeProgram,
  SYSVAR_STAKE_HISTORY_PUBKEY,
  Transaction,
  type AccountInfo,
  type Connection,
} from "@solana/web3.js";
import { ServerStakingService } from "@/server/services/stakingService";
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

const hasNonZeroSignatureFor = (tx: Transaction, pubkey: PublicKey): boolean => {
  const entry = tx.signatures.find((s) => s.publicKey.equals(pubkey));
  return Boolean(entry?.signature && entry.signature.some((byte) => byte !== 0));
};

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

  it("prepares createStakeTransaction with valid base64 wire tx and non-zero stake account partial signature", async () => {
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
    const tx = Transaction.from(decodeBase64(res.transaction));

    expect(tx.feePayer?.equals(user.publicKey)).toBe(true);
    expect(tx.recentBlockhash).toBe(RECENT_BLOCKHASH);
    // StakeProgram.createAccount (System create + Stake initialize) + delegate
    expect(tx.instructions).toHaveLength(3);
    expect(tx.instructions[2].programId.equals(StakeProgram.programId)).toBe(true);
    expect(hasNonZeroSignatureFor(tx, stakePubkey)).toBe(true);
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
    const fullTx = Transaction.from(decodeBase64(full.transaction));
    expect(fullTx.instructions).toHaveLength(1);
    expect(fullTx.instructions[0].programId.equals(StakeProgram.programId)).toBe(true);

    // Partial deactivation (split creates+splits account + deactivate = 3 instructions, partially signed by split keypair)
    const partial = await service.deactivateStakeTransaction({
      walletAddress: user.publicKey.toBase58(),
      stakeAccountAddress: stakeAddrA.toBase58(),
      withdrawAmount: 2,
    });
    expect(partial.success).toBe(true);
    if (!partial.success) return;
    const partialTx = Transaction.from(decodeBase64(partial.transaction));
    expect(partialTx.instructions).toHaveLength(3);
    expect(partialTx.feePayer?.equals(user.publicKey)).toBe(true);
    expect(partialTx.signatures.length).toBe(2);
    const splitSig = partialTx.signatures.find(
      (s) => !s.publicKey.equals(user.publicKey)
    );
    expect(splitSig?.signature?.some((byte) => byte !== 0)).toBe(true);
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

    const tx = Transaction.from(decodeBase64(ok.transaction));
    expect(tx.instructions).toHaveLength(1);
    expect(tx.instructions[0].programId.equals(StakeProgram.programId)).toBe(true);
    expect(tx.feePayer?.equals(user.publicKey)).toBe(true);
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
        const tx = Transaction.from(decodeBase64(res.transaction));
        expect(tx.instructions).toHaveLength(1);
        expect(tx.instructions[0].programId.equals(StakeProgram.programId)).toBe(
          true
        );
        expect(tx.feePayer?.equals(user.publicKey)).toBe(true);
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
      const clientTx = Transaction.from(decodeBase64(res.transaction));
      await clientTx.partialSign(user);

      expect(hasNonZeroSignatureFor(clientTx, stakePubkey)).toBe(true);
      expect(hasNonZeroSignatureFor(clientTx, user.publicKey)).toBe(true);
      expect(await clientTx.verifySignatures()).toBe(true);

      const wire = await clientTx.serialize();
      expect(wire).toBeInstanceOf(Uint8Array);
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

      const clientTx = Transaction.from(decodeBase64(res.transaction));
      await clientTx.partialSign(user);

      expect(clientTx.signatures).toHaveLength(2);
      expect(
        clientTx.signatures.every((s) =>
          Boolean(s.signature && s.signature.some((byte) => byte !== 0))
        )
      ).toBe(true);
      expect(await clientTx.verifySignatures()).toBe(true);

      const wire = await clientTx.serialize();
      expect(wire).toBeInstanceOf(Uint8Array);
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

      const withdrawTx = Transaction.from(decodeBase64(withdrawRes.transaction));
      await withdrawTx.partialSign(user);
      expect(await withdrawTx.verifySignatures()).toBe(true);
      expect((await withdrawTx.serialize()).length).toBeGreaterThan(0);

      const mergeRes = await service.mergeStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        sourceStakeAddress: stakeAddrA.toBase58(),
        destinationStakeAddress: stakeAddrB.toBase58(),
      });
      expect(mergeRes.success).toBe(true);
      if (!mergeRes.success) return;

      const mergeTx = Transaction.from(decodeBase64(mergeRes.transaction));
      await mergeTx.partialSign(user);
      expect(await mergeTx.verifySignatures()).toBe(true);
      expect((await mergeTx.serialize()).length).toBeGreaterThan(0);
    });
  });
});

