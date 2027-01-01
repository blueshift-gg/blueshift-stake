import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright-core";
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import {
  airdropAndConfirm,
  createE2ETrpcClient,
  findChromiumExecutable,
  getDelegationInfo,
  injectWalletStandardWallet,
  signSendAndVerifyPreparedTx,
  sleep,
  startLocalValidator,
  startNextApp,
  waitForCreditsSync,
  waitForEpoch,
  waitForFinalizedTransaction,
  type LocalValidatorHandle,
  type NextAppHandle,
} from "./helpers/harness";

const ONE_SOL = BigInt(LAMPORTS_PER_SOL);

function extractSignatureFromExplorerHref(href: string | null): string {
  if (!href) {
    throw new Error("Expected Explorer link href to be present");
  }
  const url = new URL(href);
  const parts = url.pathname.split("/").filter(Boolean);
  const signature = parts[parts.length - 1];
  if (!signature) {
    throw new Error(`Could not extract signature from Explorer href: ${href}`);
  }
  return signature;
}

describe("Full-Stack E2E (Agave solana-test-validator + Next.js + Chromium)", () => {
  let validator: LocalValidatorHandle;
  let app: NextAppHandle;
  let trpc: ReturnType<typeof createE2ETrpcClient>;
  let browser: Browser | undefined;

  beforeAll(async () => {
    validator = await startLocalValidator();
    app = await startNextApp({
      rpcUrl: validator.rpcUrl,
      votePubkey: validator.votePubkey,
    });
    trpc = createE2ETrpcClient(app.baseUrl);
  });

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      try {
        await app?.stop();
      } finally {
        await validator?.stop();
      }
    }
  });

  it("serves live validator stats, fallback vote account stake, and ascending leader slots over /api/trpc/validator.stats", async () => {
    const first = await trpc.validator.stats.query();

    expect(first.totalStake).toBeGreaterThan(0);
    expect(first.currentSlot).toBeGreaterThan(0);
    expect(first.slotDurationMs).toBeGreaterThanOrEqual(50);
    expect(first.slotDurationMs).toBeLessThanOrEqual(1_000);
    expect(first.upcomingLeaderSlots.length).toBeGreaterThan(0);

    for (let i = 0; i < first.upcomingLeaderSlots.length; i += 1) {
      expect(first.upcomingLeaderSlots[i]).toBeGreaterThan(first.currentSlot);
      if (i > 0) {
        expect(first.upcomingLeaderSlots[i]).toBeGreaterThan(
          first.upcomingLeaderSlots[i - 1]
        );
      }
    }

    await sleep(1_500);
    const second = await trpc.validator.stats.query();
    expect(second.currentSlot).toBeGreaterThan(first.currentSlot);
  });

  it("executes the full on-chain staking lifecycle (stake, activate, merge, partial split+deactivate, full deactivate, cooldown, withdraw) in both txv1 and legacy", async () => {
    const user = await Keypair.generate();
    const walletAddress = user.publicKey.toBase58();
    await airdropAndConfirm(validator.connection, user.publicKey, 20n * ONE_SOL);

    const initialBalance = await trpc.stake.balance.query({
      address: walletAddress,
    });
    expect(initialBalance.balance).toBe(20);

    // 1. Stake #1 (txv1, 3 SOL) with wallet-injected priorityFeeLamports
    const prepStake1 = await trpc.stake.prepareStakeTransaction.mutate({
      walletAddress,
      amount: 3,
      transactionVersion: "v1",
    });
    expect(prepStake1.success).toBe(true);
    if (!prepStake1.success || !prepStake1.stakeAccount) {
      throw new Error("Expected stakeAccount on prepareStakeTransaction #1");
    }
    const stake1Address = prepStake1.stakeAccount;
    const stake1Pubkey = new PublicKey(stake1Address);
    await signSendAndVerifyPreparedTx({
      connection: validator.connection,
      prepared: prepStake1,
      signer: user,
      expectedVersion: "v1",
      mutatePriorityFee: true,
    });

    // 2. Stake #2 (legacy, 2 SOL) with wallet-injected ComputeBudgetProgram instruction
    const prepStake2 = await trpc.stake.prepareStakeTransaction.mutate({
      walletAddress,
      amount: 2,
      transactionVersion: "legacy",
    });
    expect(prepStake2.success).toBe(true);
    if (!prepStake2.success || !prepStake2.stakeAccount) {
      throw new Error("Expected stakeAccount on prepareStakeTransaction #2");
    }
    const stake2Address = prepStake2.stakeAccount;
    const stake2Pubkey = new PublicKey(stake2Address);
    await signSendAndVerifyPreparedTx({
      connection: validator.connection,
      prepared: prepStake2,
      signer: user,
      expectedVersion: "legacy",
      mutatePriorityFee: true,
    });

    // 3. Verify real getProgramAccounts discovery (descending order) & activating state
    const discoveredAfterStake = await trpc.stake.poolsByAuthority.query({
      stakingAuthority: walletAddress,
    });
    expect(discoveredAfterStake.map((p) => p.address)).toEqual([
      stake1Address,
      stake2Address,
    ]);

    const pool1Activating = await trpc.stake.pool.query({
      address: stake1Address,
    });
    const pool2Activating = await trpc.stake.pool.query({
      address: stake2Address,
    });
    expect(pool1Activating.status).toBe("activating");
    expect(pool2Activating.status).toBe("activating");

    // Reject withdraw while activating
    const withdrawWhileActivating =
      await trpc.stake.prepareWithdrawStakeTransaction.mutate({
        walletAddress,
        stakeAccountAddress: stake1Address,
        transactionVersion: "v1",
      });
    expect(withdrawWhileActivating.success).toBe(false);

    // 4. Advance real epoch to activationEpoch + 1 and verify active state
    const [del1Before, del2Before] = await Promise.all([
      getDelegationInfo(validator.connection, stake1Pubkey),
      getDelegationInfo(validator.connection, stake2Pubkey),
    ]);
    const maxActivationEpoch =
      del1Before.activationEpoch > del2Before.activationEpoch
        ? del1Before.activationEpoch
        : del2Before.activationEpoch;
    await waitForEpoch(validator.connection, maxActivationEpoch + 1n);

    const pool1Active = await trpc.stake.pool.query({ address: stake1Address });
    expect(pool1Active.status).toBe("active");
    expect(pool1Active.activeStake).toBeGreaterThan(0);
    expect(pool1Active.withdrawableAmount).toBe(0);

    // Reject withdraw while active
    const withdrawWhileActive =
      await trpc.stake.prepareWithdrawStakeTransaction.mutate({
        walletAddress,
        stakeAccountAddress: stake1Address,
        transactionVersion: "v1",
      });
    expect(withdrawWhileActive.success).toBe(false);

    // If creditsObserved differs right after activation, confirm merge rejects cleanly
    const [del1Active, del2Active] = await Promise.all([
      getDelegationInfo(validator.connection, stake1Pubkey),
      getDelegationInfo(validator.connection, stake2Pubkey),
    ]);
    if (del1Active.creditsObserved !== del2Active.creditsObserved) {
      const earlyMerge = await trpc.stake.prepareMergeStakeTransaction.mutate({
        walletAddress,
        sourceStakeAddress: stake2Address,
        destinationStakeAddress: stake1Address,
        transactionVersion: "v1",
      });
      expect(earlyMerge.success).toBe(false);
    }

    // 5. Wait for creditsObserved sync, then Active + Active Merge (txv1)
    await waitForCreditsSync(validator.connection, [stake1Pubkey, stake2Pubkey]);
    const prepMergeActive =
      await trpc.stake.prepareMergeStakeTransaction.mutate({
        walletAddress,
        sourceStakeAddress: stake2Address,
        destinationStakeAddress: stake1Address,
        transactionVersion: "v1",
      });
    expect(prepMergeActive.success).toBe(true);
    await signSendAndVerifyPreparedTx({
      connection: validator.connection,
      prepared: prepMergeActive,
      signer: user,
      expectedVersion: "v1",
    });

    expect(
      await validator.connection.getAccountInfo(stake2Pubkey, "finalized")
    ).toBeNull();
    const afterActiveMerge = await trpc.stake.poolsByAuthority.query({
      stakingAuthority: walletAddress,
    });
    expect(afterActiveMerge.map((p) => p.address)).toEqual([stake1Address]);
    expect(afterActiveMerge[0].amountStaked).toBeGreaterThan(4.9);

    // 6. Partial unstake #1 via splitWithSeed + deactivate (txv1, 1.5 SOL)
    // stakingService splits the remaining active stake into a new account and deactivates the original account.
    const poolsBeforeSplit1 = await trpc.stake.poolsByAuthority.query({
      stakingAuthority: walletAddress,
    });
    const prepSplit1 =
      await trpc.stake.prepareDeactivateStakeTransaction.mutate({
        walletAddress,
        stakeAccountAddress: stake1Address,
        withdrawAmount: 1.5,
        transactionVersion: "v1",
      });
    expect(prepSplit1.success).toBe(true);
    await signSendAndVerifyPreparedTx({
      connection: validator.connection,
      prepared: prepSplit1,
      signer: user,
      expectedVersion: "v1",
      mutatePriorityFee: true,
    });

    const poolsAfterSplit1 = await trpc.stake.poolsByAuthority.query({
      stakingAuthority: walletAddress,
    });
    const beforeSplit1Set = new Set(poolsBeforeSplit1.map((p) => p.address));
    const remainder1Address = poolsAfterSplit1.find(
      (p) => !beforeSplit1Set.has(p.address)
    )?.address;
    if (!remainder1Address) {
      throw new Error("Expected new split-remainder account #1 in poolsByAuthority");
    }
    const remainder1Pubkey = new PublicKey(remainder1Address);

    const stake1AfterSplit1 = await trpc.stake.pool.query({
      address: stake1Address,
    });
    expect(stake1AfterSplit1.status).toBe("deactivating");
    expect(stake1AfterSplit1.delegatedStake).toBeCloseTo(1.5, 2);
    const remainder1Summary = await trpc.stake.pool.query({
      address: remainder1Address,
    });
    expect(remainder1Summary.status).toBe("active");
    expect(remainder1Summary.delegatedStake).toBeGreaterThan(3.4);

    // 7. Partial unstake #2 via splitWithSeed + deactivate (legacy, 1.0 SOL) from remainder #1
    const poolsBeforeSplit2 = poolsAfterSplit1;
    const prepSplit2 =
      await trpc.stake.prepareDeactivateStakeTransaction.mutate({
        walletAddress,
        stakeAccountAddress: remainder1Address,
        withdrawAmount: 1.0,
        transactionVersion: "legacy",
      });
    expect(prepSplit2.success).toBe(true);
    await signSendAndVerifyPreparedTx({
      connection: validator.connection,
      prepared: prepSplit2,
      signer: user,
      expectedVersion: "legacy",
      mutatePriorityFee: true,
    });

    const poolsAfterSplit2 = await trpc.stake.poolsByAuthority.query({
      stakingAuthority: walletAddress,
    });
    const beforeSplit2Set = new Set(poolsBeforeSplit2.map((p) => p.address));
    const remainder2Address = poolsAfterSplit2.find(
      (p) => !beforeSplit2Set.has(p.address)
    )?.address;
    if (!remainder2Address) {
      throw new Error("Expected new split-remainder account #2 in poolsByAuthority");
    }
    const remainder2Pubkey = new PublicKey(remainder2Address);

    const remainder1Deactivating = await trpc.stake.pool.query({
      address: remainder1Address,
    });
    expect(remainder1Deactivating.status).toBe("deactivating");
    expect(remainder1Deactivating.delegatedStake).toBeCloseTo(1.0, 2);

    // 8. Full deactivate of remaining active stake (remainder #2, legacy)
    const remainder2Active = await trpc.stake.pool.query({
      address: remainder2Address,
    });
    expect(remainder2Active.status).toBe("active");
    const prepFullDeactivate =
      await trpc.stake.prepareDeactivateStakeTransaction.mutate({
        walletAddress,
        stakeAccountAddress: remainder2Address,
        withdrawAmount: remainder2Active.delegatedStake,
        transactionVersion: "legacy",
      });
    expect(prepFullDeactivate.success).toBe(true);
    await signSendAndVerifyPreparedTx({
      connection: validator.connection,
      prepared: prepFullDeactivate,
      signer: user,
      expectedVersion: "legacy",
    });

    const remainder2Deactivating = await trpc.stake.pool.query({
      address: remainder2Address,
    });
    expect(remainder2Deactivating.status).toBe("deactivating");
    expect(remainder2Deactivating.withdrawableAmount).toBe(0);

    // Reject withdraw while cooling down
    const withdrawWhileCoolingDown =
      await trpc.stake.prepareWithdrawStakeTransaction.mutate({
        walletAddress,
        stakeAccountAddress: remainder2Address,
        transactionVersion: "legacy",
      });
    expect(withdrawWhileCoolingDown.success).toBe(false);

    // 9. Advance real epoch to deactivationEpoch + 1 and confirm all 3 are inactive
    const [dMain, dRem1, dRem2] = await Promise.all([
      getDelegationInfo(validator.connection, stake1Pubkey),
      getDelegationInfo(validator.connection, remainder1Pubkey),
      getDelegationInfo(validator.connection, remainder2Pubkey),
    ]);
    const maxDeactivationEpoch = [
      dMain.deactivationEpoch,
      dRem1.deactivationEpoch,
      dRem2.deactivationEpoch,
    ].reduce((acc, value) => (value > acc ? value : acc), 0n);
    await waitForEpoch(validator.connection, maxDeactivationEpoch + 1n);

    for (const addr of [stake1Address, remainder1Address, remainder2Address]) {
      const summary = await trpc.stake.pool.query({ address: addr });
      expect(summary.status).toBe("inactive");
      expect(summary.withdrawableAmount).toBeGreaterThan(0);
    }

    // 10. Inactive + Inactive Merge (legacy): merge remainder #1 into stake #1
    const prepMergeInactive =
      await trpc.stake.prepareMergeStakeTransaction.mutate({
        walletAddress,
        sourceStakeAddress: remainder1Address,
        destinationStakeAddress: stake1Address,
        transactionVersion: "legacy",
      });
    expect(prepMergeInactive.success).toBe(true);
    await signSendAndVerifyPreparedTx({
      connection: validator.connection,
      prepared: prepMergeInactive,
      signer: user,
      expectedVersion: "legacy",
    });

    expect(
      await validator.connection.getAccountInfo(remainder1Pubkey, "finalized")
    ).toBeNull();
    const mergedInactiveSummary = await trpc.stake.pool.query({
      address: stake1Address,
    });
    expect(mergedInactiveSummary.status).toBe("inactive");
    expect(mergedInactiveSummary.withdrawableAmount).toBeGreaterThan(2.4);

    // 11. Withdraw merged stake #1 (txv1)
    const balanceBeforeWithdraw = await trpc.stake.balance.query({
      address: walletAddress,
    });
    const prepWithdrawStake1 =
      await trpc.stake.prepareWithdrawStakeTransaction.mutate({
        walletAddress,
        stakeAccountAddress: stake1Address,
        transactionVersion: "v1",
      });
    expect(prepWithdrawStake1.success).toBe(true);
    await signSendAndVerifyPreparedTx({
      connection: validator.connection,
      prepared: prepWithdrawStake1,
      signer: user,
      expectedVersion: "v1",
    });
    expect(
      await validator.connection.getAccountInfo(stake1Pubkey, "finalized")
    ).toBeNull();
    const balanceAfterWithdraw1 = await trpc.stake.balance.query({
      address: walletAddress,
    });
    expect(balanceAfterWithdraw1.balance).toBeGreaterThan(
      balanceBeforeWithdraw.balance + 2.4
    );

    // 12. Withdraw remainder #2 (legacy)
    const prepWithdrawRem2 =
      await trpc.stake.prepareWithdrawStakeTransaction.mutate({
        walletAddress,
        stakeAccountAddress: remainder2Address,
        transactionVersion: "legacy",
      });
    expect(prepWithdrawRem2.success).toBe(true);
    await signSendAndVerifyPreparedTx({
      connection: validator.connection,
      prepared: prepWithdrawRem2,
      signer: user,
      expectedVersion: "legacy",
    });
    expect(
      await validator.connection.getAccountInfo(remainder2Pubkey, "finalized")
    ).toBeNull();

    const remainingPools = await trpc.stake.poolsByAuthority.query({
      stakingAuthority: walletAddress,
    });
    expect(remainingPools).toEqual([]);
  });

  it("completes browser UI flows end-to-end with both a txv1 signAndSend wallet and a legacy signTransaction-only wallet", async () => {
    const executablePath = await findChromiumExecutable();
    browser = await chromium.launch({
      executablePath,
      headless: true,
    });

    // === 3A. txv1 Wallet Standard (signAndSendTransaction) ===
    const v1User = await Keypair.generate();
    const v1Address = v1User.publicKey.toBase58();
    await airdropAndConfirm(validator.connection, v1User.publicKey, 15n * ONE_SOL);

    const v1Context = await browser.newContext();
    const v1Page = await v1Context.newPage();
    const v1Wallet = await injectWalletStandardWallet(v1Page, {
      name: "Test V1 Wallet",
      keypair: v1User,
      supportedTransactionVersions: ["legacy", 0, 1],
      rpcUrl: validator.rpcUrl,
      wsUrl: validator.wsUrl,
      mode: "signAndSend",
    });

    await v1Page.goto(`${app.baseUrl}/en`, { waitUntil: "domcontentloaded" });

    // Confirm NetworkStats displays live local validator stake & leader slot
    await v1Page.getByText("Total Staked").waitFor({ state: "visible" });
    await v1Page
      .waitForFunction(() => {
        const text = document.body.innerText;
        return (
          text.includes("Total Staked") &&
          !text.includes("Loading…") &&
          !text.includes("TBD") &&
          text.includes("Next Leader Slot")
        );
      }, undefined, { timeout: 30_000 });
    const bodyText = await v1Page.locator("body").innerText();
    expect(bodyText).not.toContain("N/A");

    // Connect Wallet
    await v1Page.getByRole("button", { name: "Connect Wallet" }).first().click();
    await v1Page.getByRole("button", { name: /Test V1 Wallet/i }).click();
    const shortAddr = `${v1Address.slice(0, 4)}...${v1Address.slice(-4)}`;
    await v1Page.getByText(shortAddr).first().waitFor({ state: "visible" });
    await v1Page.getByText("15.0000 SOL").waitFor({ state: "visible" });

    // UI Stake #1 (2 SOL)
    const amountInput = v1Page.getByPlaceholder("0.00");
    await amountInput.fill("2");
    await v1Page.getByRole("button", { name: /Stake SOL/i }).click();
    await v1Page
      .getByText("Stake transaction submitted.")
      .waitFor({ state: "visible", timeout: 30_000 });

    const stake1ExplorerHref = await v1Page
      .getByRole("link", { name: /View on Solana Explorer/i })
      .getAttribute("href");
    const uiStake1Sig = extractSignatureFromExplorerHref(stake1ExplorerHref);
    const uiStake1Tx = await waitForFinalizedTransaction(
      validator.connection,
      uiStake1Sig
    );
    expect(uiStake1Tx.version).toBe(1);
    expect(uiStake1Tx.meta?.err).toBeNull();

    // UI Stake #2 (1.5 SOL — above Agave 4.5.2's 1 SOL min delegation + rent)
    await v1Page
      .getByText("Stake transaction submitted.")
      .waitFor({ state: "hidden", timeout: 10_000 });
    await amountInput.fill("1.5");
    await v1Page.getByRole("button", { name: /Stake SOL/i }).click();
    await v1Page
      .getByText("Stake transaction submitted.")
      .waitFor({ state: "visible", timeout: 30_000 });

    const stake2ExplorerHref = await v1Page
      .getByRole("link", { name: /View on Solana Explorer/i })
      .getAttribute("href");
    const uiStake2Sig = extractSignatureFromExplorerHref(stake2ExplorerHref);
    const uiStake2Tx = await waitForFinalizedTransaction(
      validator.connection,
      uiStake2Sig
    );
    expect(uiStake2Tx.version).toBe(1);
    expect(uiStake2Tx.meta?.err).toBeNull();

    const uiPoolsAfterStake = await trpc.stake.poolsByAuthority.query({
      stakingAuthority: v1Address,
    });
    expect(uiPoolsAfterStake).toHaveLength(2);
    const [uiStake1Addr, uiStake2Addr] = uiPoolsAfterStake.map((p) => p.address);

    // Wait for both UI stake accounts to activate and sync creditsObserved
    await waitForCreditsSync(validator.connection, [
      new PublicKey(uiStake1Addr),
      new PublicKey(uiStake2Addr),
    ]);

    // UI Merge (txv1)
    await v1Page.getByRole("button", { name: "Merge", exact: true }).click();
    await v1Page.getByLabel("Source Account").selectOption(uiStake2Addr);
    await v1Page.getByLabel("Destination Account").selectOption(uiStake1Addr);
    await v1Page.getByRole("button", { name: "Merge", exact: true }).nth(1).click();
    await v1Page
      .getByText("Successfully merged stake accounts")
      .waitFor({ state: "visible", timeout: 30_000 });

    const mergeHref = await v1Page
      .getByRole("link", { name: /View on Solana Explorer/i })
      .getAttribute("href");
    const uiMergeSig = extractSignatureFromExplorerHref(mergeHref);
    const uiMergeTx = await waitForFinalizedTransaction(
      validator.connection,
      uiMergeSig
    );
    expect(uiMergeTx.version).toBe(1);
    expect(uiMergeTx.meta?.err).toBeNull();

    const uiPoolsAfterMerge = await trpc.stake.poolsByAuthority.query({
      stakingAuthority: v1Address,
    });
    expect(uiPoolsAfterMerge.map((p) => p.address)).toEqual([uiStake1Addr]);

    // UI Partial Unstake (1.2 SOL, splitWithSeed + deactivate, txv1)
    // stakingService splits remaining active stake into a new account and deactivates uiStake1Addr.
    await v1Page.getByRole("button", { name: "Unstake", exact: true }).click();
    await v1Page.getByLabel("Stake Account").selectOption(uiStake1Addr);
    const undelegateBtn = v1Page.getByRole("button", {
      name: /Undelegate Stake/i,
    });
    await undelegateBtn.waitFor({ state: "visible", timeout: 20_000 });
    await v1Page.getByPlaceholder("0.00").fill("1.2");
    await undelegateBtn.click();
    await v1Page
      .getByText("Successfully deactivated 1.2 SOL!")
      .waitFor({ state: "visible", timeout: 30_000 });

    const unstakeHref = await v1Page
      .getByRole("link", { name: /View on Solana Explorer/i })
      .getAttribute("href");
    const uiUnstakeSig = extractSignatureFromExplorerHref(unstakeHref);
    const uiUnstakeTx = await waitForFinalizedTransaction(
      validator.connection,
      uiUnstakeSig
    );
    expect(uiUnstakeTx.version).toBe(1);
    expect(uiUnstakeTx.meta?.err).toBeNull();

    const uiPoolsAfterSplit = await trpc.stake.poolsByAuthority.query({
      stakingAuthority: v1Address,
    });
    const uiRemainderAddr = uiPoolsAfterSplit.find(
      (p) => p.address !== uiStake1Addr
    )?.address;
    if (!uiRemainderAddr) {
      throw new Error("Expected newly split remainder stake account after UI unstake");
    }

    // Wait 1 epoch for deactivated uiStake1Addr to become inactive, then withdraw via UI
    const uiDeactivatedInfo = await getDelegationInfo(
      validator.connection,
      new PublicKey(uiStake1Addr)
    );
    await waitForEpoch(
      validator.connection,
      uiDeactivatedInfo.deactivationEpoch + 1n
    );

    // Reload the page (wallet auto-connects) or switch selection to force fresh pool summary query
    await v1Page.getByLabel("Stake Account").selectOption(uiRemainderAddr);
    await v1Page.getByLabel("Stake Account").selectOption(uiStake1Addr);
    const withdrawBtn = v1Page.getByRole("button", {
      name: /Withdraw .* SOL/i,
    });
    await withdrawBtn.waitFor({ state: "visible", timeout: 20_000 });
    await withdrawBtn.click();
    await v1Page
      .getByText(/Successfully withdrew .* SOL!/i)
      .waitFor({ state: "visible", timeout: 30_000 });

    const withdrawHref = await v1Page
      .getByRole("link", { name: /View on Solana Explorer/i })
      .getAttribute("href");
    const uiWithdrawSig = extractSignatureFromExplorerHref(withdrawHref);
    const uiWithdrawTx = await waitForFinalizedTransaction(
      validator.connection,
      uiWithdrawSig
    );
    expect(uiWithdrawTx.version).toBe(1);
    expect(uiWithdrawTx.meta?.err).toBeNull();
    expect(
      await validator.connection.getAccountInfo(
        new PublicKey(uiStake1Addr),
        "finalized"
      )
    ).toBeNull();

    expect(v1Wallet.submissions).toHaveLength(5);
    expect(v1Wallet.submissions.every((s) => s.version === 1)).toBe(true);
    expect(v1Wallet.submissions.every((s) => s.wireByte0 === 0x81)).toBe(true);
    await v1Context.close();

    // === 3B. legacy-only, signTransaction-only Wallet Standard wallet ===
    const legacyUser = await Keypair.generate();
    const legacyAddress = legacyUser.publicKey.toBase58();
    await airdropAndConfirm(
      validator.connection,
      legacyUser.publicKey,
      10n * ONE_SOL
    );

    const legacyContext = await browser.newContext();
    const legacyPage = await legacyContext.newPage();
    const legacyWallet = await injectWalletStandardWallet(legacyPage, {
      name: "Test Legacy Wallet",
      keypair: legacyUser,
      supportedTransactionVersions: ["legacy", 0],
      rpcUrl: validator.rpcUrl,
      wsUrl: validator.wsUrl,
      mode: "signOnly",
    });

    await legacyPage.goto(`${app.baseUrl}/en`, {
      waitUntil: "domcontentloaded",
    });
    await legacyPage
      .getByRole("button", { name: "Connect Wallet" })
      .first()
      .click();
    await legacyPage
      .getByRole("button", { name: /Test Legacy Wallet/i })
      .click();
    const legacyShortAddr = `${legacyAddress.slice(0, 4)}...${legacyAddress.slice(-4)}`;
    await legacyPage
      .getByText(legacyShortAddr)
      .first()
      .waitFor({ state: "visible" });
    await legacyPage.getByText("10.0000 SOL").waitFor({ state: "visible" });

    await legacyPage.getByPlaceholder("0.00").fill("1.5");
    await legacyPage.getByRole("button", { name: /Stake SOL/i }).click();
    await legacyPage
      .getByText("Stake transaction submitted.")
      .waitFor({ state: "visible", timeout: 30_000 });

    const legacyExplorerHref = await legacyPage
      .getByRole("link", { name: /View on Solana Explorer/i })
      .getAttribute("href");
    const legacySig = extractSignatureFromExplorerHref(legacyExplorerHref);
    const legacyTx = await waitForFinalizedTransaction(
      validator.connection,
      legacySig
    );
    expect(legacyTx.version).toBe("legacy");
    expect(legacyTx.meta?.err).toBeNull();
    expect(legacyWallet.submissions).toHaveLength(1);
    expect(legacyWallet.submissions[0].version).toBe("legacy");
    expect(legacyWallet.submissions[0].wireByte0).toBe(1);
    expect(legacyWallet.submissions[0].sentBy).toBe("adapter");

    const legacyPools = await trpc.stake.poolsByAuthority.query({
      stakingAuthority: legacyAddress,
    });
    expect(legacyPools).toHaveLength(1);
    expect(legacyPools[0].amountStaked).toBeGreaterThan(1.49);
    await legacyContext.close();
  });
});
