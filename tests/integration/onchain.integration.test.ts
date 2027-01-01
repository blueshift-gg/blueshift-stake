import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ComputeBudgetProgram,
  Keypair,
  MessageV1,
  PublicKey,
  VersionedTransaction,
} from "@solana/web3.js";
import type { AppRouter } from "@/server/routers/_app";
import {
  DEFAULT_V1_COMPUTE_UNIT_LIMIT,
  DEFAULT_V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  LOADED_ACCOUNTS_PAGE_SIZE,
  MAX_PRIORITY_FEE_LAMPORTS,
  MIN_PRIORITY_FEE_LAMPORTS,
  type PreparedTransactionResult,
} from "@/server/services/stakingService";
import { decodeBase64 } from "@/utils/solana";
import {
  airdropAndConfirm,
  getDelegationInfo,
  pollUntil,
  retryOnEpochRewardsActive,
  signSendAndConfirm,
  startLocalValidator,
  waitForCreditsSync,
  waitForEpoch,
  waitForSafeEpochWindow,
  type LocalValidatorHandle,
} from "../helpers/validator";

describe("On-chain integration (appRouter + Agave solana-test-validator)", () => {
  let validator: LocalValidatorHandle;
  let caller: ReturnType<AppRouter["createCaller"]>;

  beforeAll(async () => {
    validator = await startLocalValidator();
    vi.stubEnv("NEXT_PUBLIC_RPC_ENDPOINT", validator.rpcUrl);
    vi.stubEnv("NEXT_PUBLIC_VALIDATOR_VOTE_ACCOUNT", validator.votePubkey);

    vi.resetModules();
    const { connection } = await import("@/server/connection");
    if (connection.rpcEndpoint !== validator.rpcUrl) {
      throw new Error(
        `Refusing to run integration tests against unexpected RPC endpoint: ${connection.rpcEndpoint}`
      );
    }

    const { appRouter } = await import("@/server/routers/_app");
    caller = appRouter.createCaller({});
  });

  afterAll(async () => {
    try {
      await validator?.stop();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("serves live validator stats, fallback vote account stake, and ascending leader slots", async () => {
    // Poll briefly in case the initial sample lands on the final slot (slotIndex === 31) of an epoch.
    const first = await pollUntil({
      timeoutMs: 10_000,
      intervalMs: 400,
      check: async () => {
        const stats = await caller.validator.stats();
        return stats.upcomingLeaderSlots.length > 0 ? stats : null;
      },
      timeoutMessage: () =>
        "Timed out waiting for validator.stats to report upcomingLeaderSlots",
    });

    expect(first.totalStake).toBeGreaterThan(0);
    expect(first.currentSlot).toBeGreaterThan(0);
    expect(first.slotDurationMs).toBeGreaterThanOrEqual(50);
    expect(first.slotDurationMs).toBeLessThanOrEqual(1_000);

    for (let i = 0; i < first.upcomingLeaderSlots.length; i += 1) {
      expect(first.upcomingLeaderSlots[i]).toBeGreaterThan(first.currentSlot);
      if (i > 0) {
        expect(first.upcomingLeaderSlots[i]).toBeGreaterThan(
          first.upcomingLeaderSlots[i - 1]
        );
      }
    }

    await pollUntil({
      timeoutMs: 10_000,
      intervalMs: 150,
      check: async () => {
        const stats = await caller.validator.stats();
        return stats.currentSlot > first.currentSlot ? stats : null;
      },
      timeoutMessage: () =>
        `Timed out waiting for currentSlot to advance past ${first.currentSlot}`,
    });
  });

  it("executes the full staking lifecycle (stake, activate, merge, split+deactivate, cooldown, withdraw) in txv1 and legacy", async () => {
    const user = await Keypair.generate();
    const walletAddress = user.publicKey.toBase58();
    await airdropAndConfirm(validator.connection, user.publicKey, 20);
    expect((await caller.stake.balance({ address: walletAddress })).balance).toBe(20);

    const assertV1ConfigBounds = (
      prepared: PreparedTransactionResult,
      label: string
    ) => {
      if (!prepared.success) {
        throw new Error(`Expected prepared tx success for ${label}: ${prepared.error}`);
      }
      const tx = VersionedTransaction.deserialize(
        decodeBase64(prepared.transaction)
      );
      expect(tx.message).toBeInstanceOf(MessageV1);
      const message = tx.message as MessageV1;
      if (!message.transactionConfig) {
        throw new Error(`Expected transactionConfig on v1 tx for ${label}`);
      }
      const {
        computeUnitLimit,
        loadedAccountsDataSizeLimit,
        priorityFeeLamports,
      } = message.transactionConfig;
      expect(computeUnitLimit).toBeGreaterThan(0);
      expect(computeUnitLimit).toBeLessThan(DEFAULT_V1_COMPUTE_UNIT_LIMIT);
      expect(loadedAccountsDataSizeLimit).toBeGreaterThan(0);
      expect(loadedAccountsDataSizeLimit).toBeLessThan(
        DEFAULT_V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT
      );
      expect(loadedAccountsDataSizeLimit! % LOADED_ACCOUNTS_PAGE_SIZE).toBe(0);
      expect(priorityFeeLamports).toBeDefined();
      expect(priorityFeeLamports!).toBeGreaterThanOrEqual(
        MIN_PRIORITY_FEE_LAMPORTS
      );
      expect(priorityFeeLamports!).toBeLessThanOrEqual(MAX_PRIORITY_FEE_LAMPORTS);
      expect(
        message.compiledInstructions.some((ix) =>
          message.staticAccountKeys[ix.programIdIndex].equals(
            ComputeBudgetProgram.programId
          )
        )
      ).toBe(false);
    };

    const submitPrepared = (
      prepare: () => Promise<PreparedTransactionResult>,
      expectedVersion: "v1" | "legacy",
      mutatePriorityFee = false,
      label?: string
    ) =>
      retryOnEpochRewardsActive(async () => {
        await waitForSafeEpochWindow(validator.connection);
        const prepared = await prepare();
        if (expectedVersion === "v1" && label) {
          assertV1ConfigBounds(prepared, label);
        }
        await signSendAndConfirm({
          connection: validator.connection,
          prepared,
          signer: user,
          expectedVersion,
          mutatePriorityFee,
        });
        return prepared;
      });

    // 1. Stake #1 (txv1, 3 SOL) — land unmutated with backend-set v1 config
    const prepStake1 = await submitPrepared(
      () =>
        caller.stake.prepareStakeTransaction({
          walletAddress,
          amount: 3,
          transactionVersion: "v1",
        }),
      "v1",
      false,
      "stake"
    );
    if (!prepStake1.success || !prepStake1.stakeAccount) {
      throw new Error("Expected stakeAccount on prepareStakeTransaction #1");
    }
    const stake1Address = prepStake1.stakeAccount;
    const stake1Pubkey = new PublicKey(stake1Address);

    // 2. Stake #2 (legacy, 2 SOL) with wallet-injected ComputeBudget instruction
    const prepStake2 = await submitPrepared(
      () =>
        caller.stake.prepareStakeTransaction({
          walletAddress,
          amount: 2,
          transactionVersion: "legacy",
        }),
      "legacy",
      true
    );
    if (!prepStake2.success || !prepStake2.stakeAccount) {
      throw new Error("Expected stakeAccount on prepareStakeTransaction #2");
    }
    const stake2Address = prepStake2.stakeAccount;
    const stake2Pubkey = new PublicKey(stake2Address);

    // 3. Discovery ordering, pools/currentEpoch read endpoints & non-withdrawable guard
    // With --slots-per-epoch 32, finalized confirmation of Stake #2 can already push Stake #1 to "active".
    const epochBefore = await validator.connection.getEpochInfo("finalized");
    const reportedEpoch = await caller.stake.currentEpoch();
    const epochAfter = await validator.connection.getEpochInfo("finalized");
    expect(Number.isInteger(reportedEpoch)).toBe(true);
    expect(reportedEpoch).toBeGreaterThanOrEqual(Number(epochBefore.epoch));
    expect(reportedEpoch).toBeLessThanOrEqual(Number(epochAfter.epoch));

    const allPools = await caller.stake.pools();
    expect(allPools.map((p) => p.address)).toEqual(
      expect.arrayContaining([stake1Address, stake2Address])
    );

    const discovered = await caller.stake.poolsByAuthority({
      stakingAuthority: walletAddress,
    });
    expect(discovered.map((p) => p.address)).toEqual([stake1Address, stake2Address]);
    expect(["activating", "active"]).toContain(
      (await caller.stake.pool({ address: stake1Address })).status
    );
    expect(["activating", "active"]).toContain(
      (await caller.stake.pool({ address: stake2Address })).status
    );
    expect(
      (
        await caller.stake.prepareWithdrawStakeTransaction({
          walletAddress,
          stakeAccountAddress: stake1Address,
          transactionVersion: "v1",
        })
      ).success
    ).toBe(false);

    // 4. Advance real epoch to activationEpoch + 1
    const [del1, del2] = await Promise.all([
      getDelegationInfo(validator.connection, stake1Pubkey),
      getDelegationInfo(validator.connection, stake2Pubkey),
    ]);
    await waitForEpoch(
      validator.connection,
      (del1.activationEpoch > del2.activationEpoch
        ? del1.activationEpoch
        : del2.activationEpoch) + 1n
    );

    const pool1Active = await caller.stake.pool({ address: stake1Address });
    expect(pool1Active.status).toBe("active");
    expect(pool1Active.activeStake).toBeGreaterThan(0);
    expect(pool1Active.withdrawableAmount).toBe(0);
    expect(
      (
        await caller.stake.prepareWithdrawStakeTransaction({
          walletAddress,
          stakeAccountAddress: stake1Address,
          transactionVersion: "v1",
        })
      ).success
    ).toBe(false);

    // 5. Wait for creditsObserved sync, then Active + Active Merge (txv1)
    await waitForCreditsSync(validator.connection, [stake1Pubkey, stake2Pubkey]);
    await submitPrepared(
      () =>
        caller.stake.prepareMergeStakeTransaction({
          walletAddress,
          sourceStakeAddress: stake2Address,
          destinationStakeAddress: stake1Address,
          transactionVersion: "v1",
        }),
      "v1",
      false,
      "merge"
    );
    expect(
      await validator.connection.getAccountInfo(stake2Pubkey, "finalized")
    ).toBeNull();
    const afterMerge = await caller.stake.poolsByAuthority({
      stakingAuthority: walletAddress,
    });
    expect(afterMerge.map((p) => p.address)).toEqual([stake1Address]);
    expect(afterMerge[0].amountStaked).toBeGreaterThan(4.9);

    // 6. Partial splitWithSeed + deactivate (txv1, 1.5 SOL) — land unmutated with backend-set v1 config
    await submitPrepared(
      () =>
        caller.stake.prepareDeactivateStakeTransaction({
          walletAddress,
          stakeAccountAddress: stake1Address,
          withdrawAmount: 1.5,
          transactionVersion: "v1",
        }),
      "v1",
      false,
      "deactivate"
    );
    const afterSplit1 = await caller.stake.poolsByAuthority({
      stakingAuthority: walletAddress,
    });
    const remainder1Address = afterSplit1.find(
      (p) => p.address !== stake1Address
    )?.address;
    if (!remainder1Address) {
      throw new Error("Expected split-remainder account #1");
    }
    const remainder1Pubkey = new PublicKey(remainder1Address);

    // 7. Partial splitWithSeed + deactivate (legacy, 1.0 SOL) from remainder #1
    await submitPrepared(
      () =>
        caller.stake.prepareDeactivateStakeTransaction({
          walletAddress,
          stakeAccountAddress: remainder1Address,
          withdrawAmount: 1.0,
          transactionVersion: "legacy",
        }),
      "legacy",
      true
    );
    const afterSplit2 = await caller.stake.poolsByAuthority({
      stakingAuthority: walletAddress,
    });
    const beforeSplit2 = new Set(afterSplit1.map((p) => p.address));
    const remainder2Address = afterSplit2.find(
      (p) => !beforeSplit2.has(p.address)
    )?.address;
    if (!remainder2Address) {
      throw new Error("Expected split-remainder account #2");
    }
    const remainder2Pubkey = new PublicKey(remainder2Address);

    // 8. Full deactivate of remainder #2 (v1) with wallet priorityFeeLamports override
    const rem2Active = await caller.stake.pool({ address: remainder2Address });
    await submitPrepared(
      () =>
        caller.stake.prepareDeactivateStakeTransaction({
          walletAddress,
          stakeAccountAddress: remainder2Address,
          withdrawAmount: rem2Active.delegatedStake,
          transactionVersion: "v1",
        }),
      "v1",
      true,
      "deactivate-full"
    );
    // With --slots-per-epoch 32, finalized deactivation may already cross into deactivationEpoch + 1 ("inactive").
    expect(["deactivating", "inactive"]).toContain(
      (await caller.stake.pool({ address: remainder2Address })).status
    );

    // 9. Advance real epoch to deactivationEpoch + 1
    const [dMain, dRem1, dRem2] = await Promise.all([
      getDelegationInfo(validator.connection, stake1Pubkey),
      getDelegationInfo(validator.connection, remainder1Pubkey),
      getDelegationInfo(validator.connection, remainder2Pubkey),
    ]);
    const maxDeactivation = [
      dMain.deactivationEpoch,
      dRem1.deactivationEpoch,
      dRem2.deactivationEpoch,
    ].reduce((acc, value) => (value > acc ? value : acc), 0n);
    await waitForEpoch(validator.connection, maxDeactivation + 1n);

    for (const addr of [stake1Address, remainder1Address, remainder2Address]) {
      const summary = await caller.stake.pool({ address: addr });
      expect(summary.status).toBe("inactive");
      expect(summary.withdrawableAmount).toBeGreaterThan(0);
    }

    // 10. Inactive + Inactive Merge (legacy)
    await submitPrepared(
      () =>
        caller.stake.prepareMergeStakeTransaction({
          walletAddress,
          sourceStakeAddress: remainder1Address,
          destinationStakeAddress: stake1Address,
          transactionVersion: "legacy",
        }),
      "legacy"
    );
    expect(
      await validator.connection.getAccountInfo(remainder1Pubkey, "finalized")
    ).toBeNull();

    // 11. Withdraw merged stake #1 (txv1) & remainder #2 (legacy)
    const balanceBefore = (await caller.stake.balance({ address: walletAddress }))
      .balance;
    await submitPrepared(
      () =>
        caller.stake.prepareWithdrawStakeTransaction({
          walletAddress,
          stakeAccountAddress: stake1Address,
          transactionVersion: "v1",
        }),
      "v1",
      false,
      "withdraw"
    );
    expect(
      await validator.connection.getAccountInfo(stake1Pubkey, "finalized")
    ).toBeNull();
    expect(
      (await caller.stake.balance({ address: walletAddress })).balance
    ).toBeGreaterThan(balanceBefore + 2.4);

    await submitPrepared(
      () =>
        caller.stake.prepareWithdrawStakeTransaction({
          walletAddress,
          stakeAccountAddress: remainder2Address,
          transactionVersion: "legacy",
        }),
      "legacy"
    );
    expect(
      await validator.connection.getAccountInfo(remainder2Pubkey, "finalized")
    ).toBeNull();
    expect(
      await caller.stake.poolsByAuthority({ stakingAuthority: walletAddress })
    ).toEqual([]);
  });
});
