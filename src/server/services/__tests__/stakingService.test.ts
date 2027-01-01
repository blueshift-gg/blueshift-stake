import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  Keypair,
  Message,
  MessageV1,
  PublicKey,
  StakeProgram,
  SYSVAR_STAKE_HISTORY_PUBKEY,
  TransactionMessage,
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
  makeAccountInfo,
  U64_MAX,
} from "@/server/utils/__tests__/fixtures";

const RENT = 2_282_880n;
const ONE_SOL = 1_000_000_000n;
const RECENT_BLOCKHASH = "11111111111111111111111111111111";

const getRequiredSignerKeys = (tx: VersionedTransaction): PublicKey[] =>
  tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures);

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

const assertSingleSignerV1Envelope = (
  wireBytes: Uint8Array,
  tx: VersionedTransaction,
  payerKey: PublicKey
): MessageV1 => {
  expect(wireBytes[0]).toBe(0x81);
  expect(tx.version).toBe(1);
  expect(tx.message.version).toBe(1);
  expect(tx.message).toBeInstanceOf(MessageV1);
  const message = tx.message as MessageV1;
  expect(message.header.numRequiredSignatures).toBe(1);
  expect(tx.signatures).toHaveLength(1);
  expect(message.staticAccountKeys[0].equals(payerKey)).toBe(true);
  expect(message.recentBlockhash).toBe(RECENT_BLOCKHASH);
  expect(message.transactionConfig).toEqual({
    computeUnitLimit: DEFAULT_V1_COMPUTE_UNIT_LIMIT,
    loadedAccountsDataSizeLimit: DEFAULT_V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  });
  return message;
};

const getInstructionProgramId = (
  tx: VersionedTransaction,
  index: number
): PublicKey =>
  tx.message.staticAccountKeys[
    tx.message.compiledInstructions[index].programIdIndex
  ];

const matchesProgramAccountFilters = (
  data: Uint8Array,
  config?: GetProgramAccountsConfig
): boolean => {
  if (!config?.filters) {
    return true;
  }
  return config.filters.every((filter) => {
    if ("dataSize" in filter) {
      return data.byteLength === filter.dataSize;
    }
    if ("memcmp" in filter) {
      const expected = new PublicKey(filter.memcmp.bytes).toBytes();
      const offset = Number(filter.memcmp.offset);
      const slice = data.subarray(offset, offset + expected.byteLength);
      if (slice.byteLength !== expected.byteLength) {
        return false;
      }
      return expected.every((byte, idx) => slice[idx] === byte);
    }
    return true;
  });
};

const injectPriorityFeeAndSign = async (
  wireBase64: string,
  wallet: Keypair,
  priorityFeeLamports: bigint
): Promise<VersionedTransaction> => {
  const original = VersionedTransaction.deserialize(decodeBase64(wireBase64));
  const decompiled = TransactionMessage.decompile(original.message);
  const modifiedMessage = decompiled.compileToV1Message({
    ...(original.message as MessageV1).transactionConfig,
    priorityFeeLamports,
  });
  const modifiedTx = new VersionedTransaction(modifiedMessage);
  await modifiedTx.sign([wallet]);
  return modifiedTx;
};

describe("ServerStakingService (Web3.js v3)", () => {
  let user: Keypair;
  let otherUser: Keypair;
  let validatorVote: Keypair;
  let otherVote: Keypair;
  let stakeAddrA: PublicKey;
  let stakeAddrB: PublicKey;
  let stakeAddrC: PublicKey;

  beforeAll(async () => {
    user = await Keypair.generate();
    otherUser = await Keypair.generate();
    validatorVote = await Keypair.generate();
    otherVote = await Keypair.generate();
    stakeAddrA = (await Keypair.generate()).publicKey;
    stakeAddrB = (await Keypair.generate()).publicKey;
    stakeAddrC = (await Keypair.generate()).publicKey;
  });

  const makeMockConnection = (overrides: Record<string, unknown> = {}) => {
    const getAccountInfo =
      (overrides.getAccountInfo as ((pubkey: PublicKey) => Promise<AccountInfo<Uint8Array> | null>) | undefined) ??
      vi.fn(async (pubkey: PublicKey) => {
        if (pubkey.equals(SYSVAR_STAKE_HISTORY_PUBKEY)) {
          return makeAccountInfo(encodeStakeHistory([]), 1_000_000n);
        }
        return null;
      });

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
      getAccountInfo,
      getMultipleAccountsInfo: vi.fn(async (pubkeys: PublicKey[]) =>
        Promise.all(pubkeys.map((pubkey) => getAccountInfo(pubkey)))
      ),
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

  it("decodes stake pools and enforces memcmp filters when sorting poolsByAuthority descending", async () => {
    const smallData = encodeDelegatedStakeAccount({
      staker: user.publicKey,
      withdrawer: user.publicKey,
      voter: validatorVote.publicKey,
      stake: 2n * ONE_SOL,
      activationEpoch: 100n,
    });
    const largeData = encodeDelegatedStakeAccount({
      staker: otherUser.publicKey,
      withdrawer: user.publicKey,
      voter: validatorVote.publicKey,
      stake: 10n * ONE_SOL,
      activationEpoch: 100n,
    });
    const excludedWithdrawerData = encodeDelegatedStakeAccount({
      staker: user.publicKey,
      withdrawer: otherUser.publicKey,
      voter: validatorVote.publicKey,
      stake: 20n * ONE_SOL,
      activationEpoch: 100n,
    });
    const uninitializedData = new Uint8Array(200);

    const accounts = [
      { pubkey: stakeAddrA, account: makeAccountInfo(smallData, 2n * ONE_SOL + RENT) },
      { pubkey: stakeAddrB, account: makeAccountInfo(largeData, 10n * ONE_SOL + RENT) },
      {
        pubkey: stakeAddrC,
        account: makeAccountInfo(excludedWithdrawerData, 20n * ONE_SOL + RENT),
      },
      {
        pubkey: (await Keypair.generate()).publicKey,
        account: makeAccountInfo(uninitializedData, RENT),
      },
    ];

    const conn = makeMockConnection({
      getProgramAccounts: vi.fn(
        async (_programId: PublicKey, config?: GetProgramAccountsConfig) =>
          accounts.filter((entry) =>
            matchesProgramAccountFilters(entry.account.data, config)
          )
      ),
    });

    const service = new ServerStakingService(conn, validatorVote.publicKey);
    const pools = await service.getStakePools();
    expect(pools).toHaveLength(3);
    expect(pools[0].amountStaked).toBe(2);

    // Existing contract filters offset 44 (withdrawer)
    const byAuth = await service.getStakePoolsByAuthority(user.publicKey.toBase58());
    expect(byAuth).toHaveLength(2);
    expect(byAuth[0]).toEqual({
      address: stakeAddrB.toBase58(),
      amountStaked: 10,
      stakingAuthority: otherUser.publicKey.toBase58(),
      withdrawAuthority: user.publicKey.toBase58(),
    });
    expect(byAuth[1].address).toBe(stakeAddrA.toBase58());
  });

  it("computes stake account summary via batched getMultipleAccountsInfo without redundant rent RPC", async () => {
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
      const summary = await service.getStakeAccountSummary(stakeAddrA.toBase58());
      expect(conn.getMultipleAccountsInfo).toHaveBeenCalledTimes(1);
      expect(conn.getMinimumBalanceForRentExemption).not.toHaveBeenCalled();
      return summary;
    };

    const active = await makeSummaryFor({
      activationEpoch: 100n,
      deactivationEpoch: U64_MAX,
    });
    expect(active.status).toBe("active");
    expect(active.activeStake).toBe(4);
    expect(active.withdrawableAmount).toBe(0);
    expect(active.rentExemptReserve).toBeCloseTo(Number(RENT) / 1e9, 9);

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

  it("prepares single-signer seed-derived createStakeTransaction in txv1 format", async () => {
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
    const message = assertSingleSignerV1Envelope(wireBytes, tx, user.publicKey);

    expect(res.blockhash).toBe(RECENT_BLOCKHASH);
    expect(res.lastValidBlockHeight).toBe(350_000_000);
    // createAccountWithSeed (System createWithSeed + Stake initialize) + delegate
    expect(message.compiledInstructions).toHaveLength(3);
    expect(getInstructionProgramId(tx, 2).equals(StakeProgram.programId)).toBe(
      true
    );
    expect(
      getRequiredSignerKeys(tx).some((key) => key.equals(stakePubkey))
    ).toBe(false);
    expect(
      message.staticAccountKeys.some((key) => key.equals(stakePubkey))
    ).toBe(true);
  });

  it("prepares single-signer deactivateStakeTransaction for both full deactivation and partial splitWithSeed+deactivate", async () => {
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

    const full = await service.deactivateStakeTransaction({
      walletAddress: user.publicKey.toBase58(),
      stakeAccountAddress: stakeAddrA.toBase58(),
      withdrawAmount: 5,
    });
    expect(full.success).toBe(true);
    if (!full.success) return;
    const fullWire = decodeBase64(full.transaction);
    const fullTx = VersionedTransaction.deserialize(fullWire);
    const fullMsg = assertSingleSignerV1Envelope(fullWire, fullTx, user.publicKey);
    expect(full.blockhash).toBe(RECENT_BLOCKHASH);
    expect(full.lastValidBlockHeight).toBe(350_000_000);
    expect(fullMsg.compiledInstructions).toHaveLength(1);
    expect(
      getInstructionProgramId(fullTx, 0).equals(StakeProgram.programId)
    ).toBe(true);

    // Partial deactivation: allocateWithSeed + transfer(rent) + split + deactivate = 4 instructions, 1 signer
    const partial = await service.deactivateStakeTransaction({
      walletAddress: user.publicKey.toBase58(),
      stakeAccountAddress: stakeAddrA.toBase58(),
      withdrawAmount: 2,
    });
    expect(partial.success).toBe(true);
    if (!partial.success) return;
    const partialWire = decodeBase64(partial.transaction);
    const partialTx = VersionedTransaction.deserialize(partialWire);
    const partialMsg = assertSingleSignerV1Envelope(
      partialWire,
      partialTx,
      user.publicKey
    );
    expect(partial.blockhash).toBe(RECENT_BLOCKHASH);
    expect(partial.lastValidBlockHeight).toBe(350_000_000);
    expect(partialMsg.compiledInstructions).toHaveLength(4);
    expect(
      getInstructionProgramId(partialTx, 3).equals(StakeProgram.programId)
    ).toBe(true);
  });

  it("caps getStakeAccountSummary withdrawableAmount to account lamports when active === 0n and below rent", async () => {
    const subRentLamports = 1_500_000n;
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
      getAccountInfo: vi.fn(async (pubkey: PublicKey) =>
        pubkey.equals(SYSVAR_STAKE_HISTORY_PUBKEY)
          ? makeAccountInfo(encodeStakeHistory([]), 1_000_000n)
          : makeAccountInfo(inactiveData, subRentLamports)
      ),
    });
    const service = new ServerStakingService(conn, validatorVote.publicKey);
    const summary = await service.getStakeAccountSummary(stakeAddrA.toBase58());
    expect(summary.withdrawableAmount).toBe(Number(subRentLamports) / 1e9);
  });

  describe("withdrawStakeTransaction", () => {
    const makeWithdrawService = (
      accountInfo: AccountInfo<Uint8Array>,
      history = encodeStakeHistory([])
    ) =>
      new ServerStakingService(
        makeMockConnection({
          getAccountInfo: vi.fn(async (pubkey: PublicKey) =>
            pubkey.equals(SYSVAR_STAKE_HISTORY_PUBKEY)
              ? makeAccountInfo(history, 1_000_000n)
              : accountInfo
          ),
        }),
        validatorVote.publicKey
      );

    it("rejects active stake and 0-lamport deactivating stake, and prepares inactive stake", async () => {
      const activeData = encodeDelegatedStakeAccount({
        staker: user.publicKey,
        withdrawer: user.publicKey,
        voter: validatorVote.publicKey,
        stake: 3n * ONE_SOL,
        activationEpoch: 100n,
        deactivationEpoch: U64_MAX,
        rentExemptReserve: RENT,
      });
      expect(
        (
          await makeWithdrawService(
            makeAccountInfo(activeData, 3n * ONE_SOL + RENT)
          ).withdrawStakeTransaction({
            walletAddress: user.publicKey.toBase58(),
            stakeAccountAddress: stakeAddrA.toBase58(),
          })
        ).success
      ).toBe(false);

      // Freshly deactivated in current epoch (1065n): status=deactivating, inactive=0n
      const zeroWithdrawableData = encodeDelegatedStakeAccount({
        staker: user.publicKey,
        withdrawer: user.publicKey,
        voter: validatorVote.publicKey,
        stake: 3n * ONE_SOL,
        activationEpoch: 100n,
        deactivationEpoch: 1065n,
        rentExemptReserve: RENT,
      });
      const zeroRes = await makeWithdrawService(
        makeAccountInfo(zeroWithdrawableData, 3n * ONE_SOL + RENT)
      ).withdrawStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        stakeAccountAddress: stakeAddrA.toBase58(),
      });
      expect(zeroRes.success).toBe(false);

      const inactiveData = encodeDelegatedStakeAccount({
        staker: user.publicKey,
        withdrawer: user.publicKey,
        voter: validatorVote.publicKey,
        stake: 3n * ONE_SOL,
        activationEpoch: 100n,
        deactivationEpoch: 200n,
        rentExemptReserve: RENT,
      });
      const ok = await makeWithdrawService(
        makeAccountInfo(inactiveData, 3n * ONE_SOL + RENT)
      ).withdrawStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        stakeAccountAddress: stakeAddrA.toBase58(),
      });
      expect(ok.success).toBe(true);
      if (!ok.success) return;

      const wireBytes = decodeBase64(ok.transaction);
      const tx = VersionedTransaction.deserialize(wireBytes);
      const message = assertSingleSignerV1Envelope(
        wireBytes,
        tx,
        user.publicKey
      );
      expect(message.compiledInstructions).toHaveLength(1);
      expect(getInstructionProgramId(tx, 0).equals(StakeProgram.programId)).toBe(
        true
      );
      const ixData = message.compiledInstructions[0].data;
      const withdrawnLamports = new DataView(
        ixData.buffer,
        ixData.byteOffset,
        ixData.byteLength
      ).getBigUint64(4, true);
      expect(withdrawnLamports).toBe(3n * ONE_SOL + RENT);
    });

    it("withdraws exact accountInfo.lamports when active === 0n even if below rentExemptReserve", async () => {
      const subRentLamports = 1_500_000n;
      const initializedData = encodeInitializedStakeAccount({
        staker: user.publicKey,
        withdrawer: user.publicKey,
        rentExemptReserve: RENT,
      });
      const ok = await makeWithdrawService(
        makeAccountInfo(initializedData, subRentLamports)
      ).withdrawStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        stakeAccountAddress: stakeAddrA.toBase58(),
      });
      expect(ok.success).toBe(true);
      if (!ok.success) return;

      const tx = VersionedTransaction.deserialize(decodeBase64(ok.transaction));
      const ixData = tx.message.compiledInstructions[0].data;
      const withdrawnLamports = new DataView(
        ixData.buffer,
        ixData.byteOffset,
        ixData.byteLength
      ).getBigUint64(4, true);
      expect(withdrawnLamports).toBe(subRentLamports);
    });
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

    it("prepares valid single-signer merge transactions for inactive+inactive, active+active, and inactive+activating", async () => {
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
        const message = assertSingleSignerV1Envelope(
          wireBytes,
          tx,
          user.publicKey
        );
        expect(message.compiledInstructions).toHaveLength(1);
        expect(
          getInstructionProgramId(tx, 0).equals(StakeProgram.programId)
        ).toBe(true);
      }
    });
  });

  describe("wallet txv1 priorityFeeLamports modification round-trip", () => {
    it("remains cryptographically valid when wallet sets priorityFeeLamports on createStakeTransaction", async () => {
      const conn = makeMockConnection();
      const service = new ServerStakingService(conn, validatorVote.publicKey);

      const res = await service.createStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        amount: 2,
      });
      expect(res.success).toBe(true);
      if (!res.success) return;

      const signedTx = await injectPriorityFeeAndSign(
        res.transaction,
        user,
        5_000n
      );
      expect(signedTx.signatures).toHaveLength(1);
      expect((signedTx.message as MessageV1).transactionConfig?.priorityFeeLamports).toBe(5_000n);
      expect(await verifyAllSignatures(signedTx)).toBe(true);
      expect(signedTx.serialize()[0]).toBe(0x81);
    });

    it("remains cryptographically valid when wallet sets priorityFeeLamports on partial deactivateStakeTransaction", async () => {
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

      const signedTx = await injectPriorityFeeAndSign(
        res.transaction,
        user,
        5_000n
      );
      expect(signedTx.signatures).toHaveLength(1);
      expect((signedTx.message as MessageV1).transactionConfig?.priorityFeeLamports).toBe(5_000n);
      expect(await verifyAllSignatures(signedTx)).toBe(true);
      expect(signedTx.serialize()[0]).toBe(0x81);
    });

    it("verifies single-signer withdrawStakeTransaction and mergeStakeTransaction after wallet signing", async () => {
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

      const withdrawTx = await injectPriorityFeeAndSign(
        withdrawRes.transaction,
        user,
        2_500n
      );
      expect(await verifyAllSignatures(withdrawTx)).toBe(true);
      expect(withdrawTx.serialize()[0]).toBe(0x81);

      const mergeRes = await service.mergeStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        sourceStakeAddress: stakeAddrA.toBase58(),
        destinationStakeAddress: stakeAddrB.toBase58(),
      });
      expect(mergeRes.success).toBe(true);
      if (!mergeRes.success) return;

      const mergeTx = await injectPriorityFeeAndSign(
        mergeRes.transaction,
        user,
        2_500n
      );
      expect(await verifyAllSignatures(mergeTx)).toBe(true);
      expect(mergeTx.serialize()[0]).toBe(0x81);
    });
  });

  describe("legacy transactionVersion fallback", () => {
    const assertSingleSignerLegacyEnvelope = (
      wireBytes: Uint8Array,
      tx: VersionedTransaction,
      payerKey: PublicKey
    ) => {
      expect(wireBytes[0]).toBe(1);
      expect(wireBytes.byteLength).toBeLessThan(1232);
      expect(tx.version).toBe("legacy");
      expect(tx.message.version).toBe("legacy");
      expect(tx.message).toBeInstanceOf(Message);
      expect(tx.message.header.numRequiredSignatures).toBe(1);
      expect(tx.signatures).toHaveLength(1);
      expect(tx.message.staticAccountKeys[0].equals(payerKey)).toBe(true);
      expect(tx.message.recentBlockhash).toBe(RECENT_BLOCKHASH);
    };

    it("prepares valid single-signer legacy transactions for stake, partial deactivate, withdraw, and merge while explicit v1 stays 0x81", async () => {
      const activeData = encodeDelegatedStakeAccount({
        staker: user.publicKey,
        withdrawer: user.publicKey,
        voter: validatorVote.publicKey,
        stake: 5n * ONE_SOL,
        activationEpoch: 100n,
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

      const service = new ServerStakingService(
        makeMockConnection({
          getAccountInfo: vi.fn(async (pubkey: PublicKey) => {
            if (pubkey.equals(SYSVAR_STAKE_HISTORY_PUBKEY)) {
              return makeAccountInfo(encodeStakeHistory([]), 1_000_000n);
            }
            if (pubkey.equals(stakeAddrA)) {
              return makeAccountInfo(activeData, 5n * ONE_SOL + RENT);
            }
            return null;
          }),
        }),
        validatorVote.publicKey
      );

      // Explicit "v1" still emits MessageV1 with 0x81 prefix
      const explicitV1 = await service.createStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        amount: 1.5,
        transactionVersion: "v1",
      });
      expect(explicitV1.success).toBe(true);
      if (!explicitV1.success) return;
      const v1Wire = decodeBase64(explicitV1.transaction);
      assertSingleSignerV1Envelope(
        v1Wire,
        VersionedTransaction.deserialize(v1Wire),
        user.publicKey
      );

      // Stake (legacy)
      const stakeRes = await service.createStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        amount: 1.5,
        transactionVersion: "legacy",
      });
      expect(stakeRes.success).toBe(true);
      if (!stakeRes.success) return;
      const stakeWire = decodeBase64(stakeRes.transaction);
      const stakeTx = VersionedTransaction.deserialize(stakeWire);
      assertSingleSignerLegacyEnvelope(stakeWire, stakeTx, user.publicKey);
      expect(stakeTx.message.compiledInstructions).toHaveLength(3);
      const stakePubkey = new PublicKey(stakeRes.stakeAccount!);
      expect(
        getRequiredSignerKeys(stakeTx).some((key) => key.equals(stakePubkey))
      ).toBe(false);
      await stakeTx.sign([user]);
      expect(await verifyAllSignatures(stakeTx)).toBe(true);

      // Partial deactivate (splitWithSeed + deactivate, legacy)
      const deactivateRes = await service.deactivateStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        stakeAccountAddress: stakeAddrA.toBase58(),
        withdrawAmount: 2,
        transactionVersion: "legacy",
      });
      expect(deactivateRes.success).toBe(true);
      if (!deactivateRes.success) return;
      const deactivateWire = decodeBase64(deactivateRes.transaction);
      const deactivateTx = VersionedTransaction.deserialize(deactivateWire);
      assertSingleSignerLegacyEnvelope(
        deactivateWire,
        deactivateTx,
        user.publicKey
      );
      expect(deactivateTx.message.compiledInstructions).toHaveLength(4);
      await deactivateTx.sign([user]);
      expect(await verifyAllSignatures(deactivateTx)).toBe(true);

      // Withdraw & merge service with inactive accounts
      const inactiveService = new ServerStakingService(
        makeMockConnection({
          getAccountInfo: vi.fn(async (pubkey: PublicKey) => {
            if (pubkey.equals(SYSVAR_STAKE_HISTORY_PUBKEY)) {
              return makeAccountInfo(encodeStakeHistory([]), 1_000_000n);
            }
            if (pubkey.equals(stakeAddrA) || pubkey.equals(stakeAddrB)) {
              return makeAccountInfo(inactiveData, 3n * ONE_SOL + RENT);
            }
            return null;
          }),
        }),
        validatorVote.publicKey
      );

      // Withdraw (legacy)
      const withdrawRes = await inactiveService.withdrawStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        stakeAccountAddress: stakeAddrA.toBase58(),
        transactionVersion: "legacy",
      });
      expect(withdrawRes.success).toBe(true);
      if (!withdrawRes.success) return;
      const withdrawWire = decodeBase64(withdrawRes.transaction);
      const withdrawTx = VersionedTransaction.deserialize(withdrawWire);
      assertSingleSignerLegacyEnvelope(
        withdrawWire,
        withdrawTx,
        user.publicKey
      );
      expect(withdrawTx.message.compiledInstructions).toHaveLength(1);
      await withdrawTx.sign([user]);
      expect(await verifyAllSignatures(withdrawTx)).toBe(true);

      // Merge (legacy)
      const mergeRes = await inactiveService.mergeStakeTransaction({
        walletAddress: user.publicKey.toBase58(),
        sourceStakeAddress: stakeAddrA.toBase58(),
        destinationStakeAddress: stakeAddrB.toBase58(),
        transactionVersion: "legacy",
      });
      expect(mergeRes.success).toBe(true);
      if (!mergeRes.success) return;
      const mergeWire = decodeBase64(mergeRes.transaction);
      const mergeTx = VersionedTransaction.deserialize(mergeWire);
      assertSingleSignerLegacyEnvelope(mergeWire, mergeTx, user.publicKey);
      expect(mergeTx.message.compiledInstructions).toHaveLength(1);
      await mergeTx.sign([user]);
      expect(await verifyAllSignatures(mergeTx)).toBe(true);
    });
  });
});
