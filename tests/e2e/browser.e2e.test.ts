import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { Keypair, PublicKey } from "@solana/web3.js";
import { createTRPCClient, httpLink } from "@trpc/client";
import superjson from "superjson";
import type { AppRouter } from "@/server/routers/_app";
import { shortenString } from "@/utils/utils";
import {
  airdropAndConfirm,
  getDelegationInfo,
  pollUntil,
  retryOnEpochRewardsActive,
  startLocalValidator,
  waitForCreditsSync,
  waitForEpoch,
  waitForFinalizedTransaction,
  waitForSafeEpochWindow,
  type LocalValidatorHandle,
} from "../helpers/validator";
import {
  findChromiumExecutable,
  injectWalletStandardWallet,
  startNextApp,
  type NextAppHandle,
} from "../helpers/browser";

function extractSignatureFromExplorerHref(href: string): string {
  const parts = new URL(href).pathname.split("/").filter(Boolean);
  const signature = parts[parts.length - 1];
  if (!signature) {
    throw new Error(`Could not extract signature from Explorer href: ${href}`);
  }
  return signature;
}

async function waitForTransactionNotice(
  page: Page,
  options: {
    successPattern: RegExp;
    previousSig?: string;
    timeoutMs?: number;
  }
): Promise<string> {
  const { successPattern, previousSig, timeoutMs = 30_000 } = options;
  const handle = await page.waitForFunction(
    ({ source, flags, prev }) => {
      const alert = document.querySelector('[role="alert"]');
      if (alert) {
        const text = (alert.textContent ?? "").trim();
        const link = alert.querySelector("a");
        return { kind: "error" as const, text, href: link?.href ?? null };
      }

      const re = new RegExp(source, flags);
      const notices = Array.from(document.querySelectorAll('[role="status"]'));
      for (const notice of notices) {
        const text = notice.textContent ?? "";
        if (!re.test(text)) {
          continue;
        }
        const link = Array.from(notice.querySelectorAll("a")).find((el) =>
          /View on Solana Explorer/i.test(el.textContent ?? "")
        );
        if (!link?.href) {
          continue;
        }
        if (prev && new URL(link.href).pathname.endsWith(`/${prev}`)) {
          continue;
        }
        return { kind: "success" as const, text, href: link.href };
      }
      return null;
    },
    {
      source: successPattern.source,
      flags: successPattern.flags,
      prev: previousSig ?? null,
    },
    { timeout: timeoutMs }
  );

  let result:
    | { kind: "error"; text: string; href: string | null }
    | { kind: "success"; text: string; href: string }
    | null;
  try {
    result = await handle.jsonValue();
  } finally {
    await handle.dispose();
  }

  if (!result) {
    throw new Error("Transaction notice wait resolved without a result");
  }
  if (result.kind === "error") {
    const suffix = result.href ? ` (${result.href})` : "";
    throw new Error(`Transaction UI reported error: ${result.text}${suffix}`);
  }
  return extractSignatureFromExplorerHref(result.href);
}

function submitAndWaitForNotice(
  page: Page,
  connection: LocalValidatorHandle["connection"],
  options: {
    click: () => Promise<void>;
    successPattern: RegExp;
    previousSig?: string;
    maxSlotIndex?: number;
  }
): Promise<string> {
  const { click, successPattern, previousSig, maxSlotIndex } = options;
  return retryOnEpochRewardsActive(async () => {
    await waitForSafeEpochWindow(connection, maxSlotIndex);
    await click();
    return waitForTransactionNotice(page, { successPattern, previousSig });
  });
}

async function expectFinalizedTx(
  connection: LocalValidatorHandle["connection"],
  signature: string,
  expectedVersion: 1 | "legacy"
): Promise<void> {
  const tx = await waitForFinalizedTransaction(connection, signature);
  expect(tx.version).toBe(expectedVersion);
  expect(tx.meta?.err).toBeNull();
}

async function connectWalletViaModal(page: Page, walletName: RegExp) {
  const walletButton = page.getByRole("button", { name: walletName });
  const dialog = page.getByRole("dialog");
  // On fast local/CI loads, domcontentloaded can precede React hydration; setModalVisible(true) is idempotent.
  await pollUntil({
    timeoutMs: 30_000,
    intervalMs: 250,
    check: async () => {
      if (await walletButton.isVisible()) {
        return true;
      }
      if (await dialog.isVisible()) {
        return null;
      }
      try {
        await page
          .getByRole("button", { name: "Connect Wallet" })
          .first()
          .click({ timeout: 1_500 });
      } catch {
        // Modal may have opened concurrently and made the underlying page inert.
      }
      return (await walletButton.isVisible()) ? true : null;
    },
    timeoutMessage: () =>
      `Timed out waiting for wallet modal option ${walletName}`,
  });
  await walletButton.click();
}

describe("Browser E2E (Next.js + Chromium + Wallet Standard + Agave)", () => {
  let validator: LocalValidatorHandle;
  let app: NextAppHandle;
  let trpc: ReturnType<typeof createTRPCClient<AppRouter>>;
  let browser: Browser;

  beforeAll(async () => {
    validator = await startLocalValidator();
    app = await startNextApp({
      rpcUrl: validator.rpcUrl,
      votePubkey: validator.votePubkey,
    });
    trpc = createTRPCClient<AppRouter>({
      links: [httpLink({ url: `${app.baseUrl}/api/trpc`, transformer: superjson })],
    });
    browser = await chromium.launch({
      executablePath: await findChromiumExecutable(),
      headless: true,
    });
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

  it("completes NetworkStats, connect, stake (x2), merge, deactivate, and withdraw in txv1 via UI", async () => {
    const user = await Keypair.generate();
    const address = user.publicKey.toBase58();
    await airdropAndConfirm(validator.connection, user.publicKey, 15);

    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const wallet = await injectWalletStandardWallet(page, {
        name: "Test V1 Wallet",
        keypair: user,
        supportedTransactionVersions: ["legacy", 0, 1],
        connection: validator.connection,
        mode: "signAndSend",
      });

      await page.goto(`${app.baseUrl}/en`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(
        () => {
          const text = document.body.innerText;
          return (
            text.includes("Total Staked") &&
            !text.includes("Loading…") &&
            !text.includes("TBD") &&
            text.includes("Next Leader Slot")
          );
        },
        undefined,
        { timeout: 45_000 }
      );
      expect(await page.locator("body").innerText()).not.toContain("N/A");

      await connectWalletViaModal(page, /Test V1 Wallet/i);
      await page
        .getByText(shortenString(address, 8))
        .first()
        .waitFor({ state: "visible" });
      await page.getByText("15.0000 SOL").waitFor({ state: "visible" });

      // Stake #1 (2 SOL)
      const amountInput = page.getByPlaceholder("0.00");
      await amountInput.fill("2");
      const stake1Sig = await submitAndWaitForNotice(page, validator.connection, {
        click: () => page.getByRole("button", { name: /Stake SOL/i }).click(),
        successPattern: /Stake transaction submitted\./,
      });
      await expectFinalizedTx(validator.connection, stake1Sig, 1);

      // Stake #2 (1.5 SOL) — require a new Explorer signature so Stake #1's notice cannot satisfy this step
      await amountInput.fill("1.5");
      const stake2Sig = await submitAndWaitForNotice(page, validator.connection, {
        click: () => page.getByRole("button", { name: /Stake SOL/i }).click(),
        successPattern: /Stake transaction submitted\./,
        previousSig: stake1Sig,
      });
      await expectFinalizedTx(validator.connection, stake2Sig, 1);

      const poolsAfterStake = await trpc.stake.poolsByAuthority.query({
        stakingAuthority: address,
      });
      expect(poolsAfterStake).toHaveLength(2);
      const [stake1Addr, stake2Addr] = poolsAfterStake.map((p) => p.address);
      const stake1Pubkey = new PublicKey(stake1Addr);
      const stake2Pubkey = new PublicKey(stake2Addr);

      // Merge tab (requires synced creditsObserved and EpochRewards inactive)
      await waitForCreditsSync(validator.connection, [stake1Pubkey, stake2Pubkey]);
      await page.getByRole("button", { name: "Merge", exact: true }).click();
      await page.getByLabel("Source Account").selectOption(stake2Addr);
      await page.getByLabel("Destination Account").selectOption(stake1Addr);
      const mergeSig = await submitAndWaitForNotice(page, validator.connection, {
        click: () =>
          page.getByRole("button", { name: "Merge", exact: true }).nth(1).click(),
        successPattern: /Successfully merged stake accounts/,
        previousSig: stake2Sig,
      });
      await expectFinalizedTx(validator.connection, mergeSig, 1);
      expect(
        (await trpc.stake.poolsByAuthority.query({ stakingAuthority: address })).map(
          (p) => p.address
        )
      ).toEqual([stake1Addr]);

      // Unstake tab: full deactivation via Max button (populates exact active/delegated stake)
      await page.getByRole("button", { name: "Unstake", exact: true }).click();
      await page.getByLabel("Stake Account").selectOption(stake1Addr);
      const undelegateBtn = page.getByRole("button", { name: /Undelegate Stake/i });
      await undelegateBtn.waitFor({ state: "visible", timeout: 20_000 });
      await page.getByRole("button", { name: "Max", exact: true }).click();
      const deactivateSig = await submitAndWaitForNotice(
        page,
        validator.connection,
        {
          click: () => undelegateBtn.click(),
          successPattern: /Successfully deactivated .* SOL!/i,
          previousSig: mergeSig,
        }
      );
      await expectFinalizedTx(validator.connection, deactivateSig, 1);

      // Wait for cooldown epoch + EpochRewards inactive, then withdraw via UI
      const delegation = await getDelegationInfo(validator.connection, stake1Pubkey);
      await waitForEpoch(validator.connection, delegation.deactivationEpoch + 1n);

      const unstakeSelect = page.getByLabel("Stake Account");
      await unstakeSelect.selectOption("");
      await unstakeSelect.selectOption(stake1Addr);
      const withdrawBtn = page.getByRole("button", { name: /Withdraw .* SOL/i });
      await withdrawBtn.waitFor({ state: "visible", timeout: 20_000 });
      const withdrawSig = await submitAndWaitForNotice(page, validator.connection, {
        click: () => withdrawBtn.click(),
        successPattern: /Successfully withdrew .* SOL!/i,
        previousSig: deactivateSig,
      });
      await expectFinalizedTx(validator.connection, withdrawSig, 1);
      expect(
        await validator.connection.getAccountInfo(stake1Pubkey, "finalized")
      ).toBeNull();

      expect(wallet.submissions.length).toBeGreaterThanOrEqual(5);
      expect(
        wallet.submissions.every((s) => s.version === 1 && s.wireByte0 === 0x81)
      ).toBe(true);
    } finally {
      await context.close();
    }
  });

  it("connects a legacy-only signTransaction wallet and stakes via adapter submission", async () => {
    const user = await Keypair.generate();
    const address = user.publicKey.toBase58();
    await airdropAndConfirm(validator.connection, user.publicKey, 10);

    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const wallet = await injectWalletStandardWallet(page, {
        name: "Test Legacy Wallet",
        keypair: user,
        supportedTransactionVersions: ["legacy", 0],
        connection: validator.connection,
        mode: "signOnly",
      });

      await page.goto(`${app.baseUrl}/en`, { waitUntil: "domcontentloaded" });
      await connectWalletViaModal(page, /Test Legacy Wallet/i);
      await page
        .getByText(shortenString(address, 8))
        .first()
        .waitFor({ state: "visible" });
      await page.getByText("10.0000 SOL").waitFor({ state: "visible" });

      await page.getByPlaceholder("0.00").fill("1.5");
      // Wallet-adapter submits legacy signOnly transactions directly with no internal retry.
      const sig = await submitAndWaitForNotice(page, validator.connection, {
        click: () => page.getByRole("button", { name: /Stake SOL/i }).click(),
        successPattern: /Stake transaction submitted\./,
        maxSlotIndex: 10,
      });
      await expectFinalizedTx(validator.connection, sig, "legacy");
      expect(wallet.submissions.length).toBeGreaterThanOrEqual(1);
      expect(
        wallet.submissions.every(
          (s) =>
            s.version === "legacy" &&
            s.wireByte0 === 1 &&
            s.sentBy === "adapter"
        )
      ).toBe(true);

      const legacyPools = await trpc.stake.poolsByAuthority.query({
        stakingAuthority: address,
      });
      expect(legacyPools).toHaveLength(1);
      expect(legacyPools[0].amountStaked).toBeGreaterThan(1.49);
    } finally {
      await context.close();
    }
  });
});
