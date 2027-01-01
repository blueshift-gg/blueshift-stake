import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Connection, Keypair, VersionedTransaction } from "@solana/web3.js";
import { chromium, type Page } from "playwright-core";
import {
  appendTail,
  getFreePort,
  isExecutable,
  pollUntil,
  sendRawTransactionWithRewardsRetry,
  stopProcessGroup,
} from "./validator";

export interface NextAppHandle {
  baseUrl: string;
  stop: () => Promise<void>;
}

export async function startNextApp(params: {
  rpcUrl: string;
  votePubkey: string;
}): Promise<NextAppHandle> {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let output = "";
  let spawnError: Error | null = null;

  const child = spawn(
    "pnpm",
    [
      "exec",
      "next",
      "dev",
      "--turbopack",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(port),
    ],
    {
      cwd: process.cwd(),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        NEXT_PUBLIC_RPC_ENDPOINT: params.rpcUrl,
        NEXT_PUBLIC_VALIDATOR_VOTE_ACCOUNT: params.votePubkey,
        NEXT_PUBLIC_SOLANA_CHAIN: "solana:localnet",
        NEXT_PUBLIC_SOLANA_EXPLORER_CLUSTER: "custom",
      },
    }
  );
  child.on("error", (err) => {
    spawnError = err;
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    output = appendTail(output, chunk.toString("utf8"));
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output = appendTail(output, chunk.toString("utf8"));
  });

  const stop = async () => {
    await stopProcessGroup(child);
  };

  try {
    let apiReady = false;
    let pageReady = false;

    await pollUntil({
      timeoutMs: 90_000,
      intervalMs: 500,
      check: async () => {
        if (spawnError) {
          throw new Error(`Failed to spawn next dev: ${spawnError.message}`);
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(
            `next dev exited early (code ${child.exitCode}, signal ${child.signalCode}):\n${output}`
          );
        }
        if (!apiReady) {
          try {
            const res = await fetch(`${baseUrl}/api/trpc/validator.stats`, {
              signal: AbortSignal.timeout(15_000),
            });
            apiReady = res.status === 200;
          } catch {
            // Server still starting
          }
        }
        if (apiReady && !pageReady) {
          try {
            const res = await fetch(`${baseUrl}/en`, {
              signal: AbortSignal.timeout(15_000),
            });
            pageReady = res.status === 200;
          } catch {
            // Page still compiling
          }
        }
        return apiReady && pageReady ? true : null;
      },
      timeoutMessage: () =>
        `Timed out waiting for Next.js app (apiReady=${apiReady}, pageReady=${pageReady}):\n${output}`,
    });

    return { baseUrl, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function findChromiumExecutable(): Promise<string> {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    const explicit = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    if (!(await isExecutable(explicit))) {
      throw new Error(
        `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH is not executable: ${explicit}`
      );
    }
    return explicit;
  }

  const candidates: string[] = [];
  try {
    const playwrightDefault = chromium.executablePath();
    if (playwrightDefault) {
      candidates.push(playwrightDefault);
    }
  } catch {
    // Playwright default browser not installed
  }

  for (const cacheRoot of [
    path.join(os.homedir(), ".cache/ms-playwright"),
    "/opt/ms-playwright",
  ]) {
    try {
      for (const entry of await fs.readdir(cacheRoot)) {
        if (entry.startsWith("chromium-")) {
          candidates.push(path.join(cacheRoot, entry, "chrome-linux64", "chrome"));
          candidates.push(path.join(cacheRoot, entry, "chrome-linux", "chrome"));
        }
      }
    } catch {
      // Cache directory missing
    }
  }

  candidates.push(
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  );

  for (const candidate of candidates) {
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "No Chromium executable found. Install Chromium or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH."
  );
}

interface RecordedWalletSubmission {
  version: number | "legacy";
  wireByte0: number;
  sentBy: "wallet" | "adapter";
}

export async function injectWalletStandardWallet(
  page: Page,
  options: {
    name: string;
    keypair: Keypair;
    supportedTransactionVersions: ReadonlyArray<"legacy" | 0 | 1>;
    connection: Connection;
    mode: "signAndSend" | "signOnly";
  }
): Promise<{ submissions: RecordedWalletSubmission[] }> {
  const submissions: RecordedWalletSubmission[] = [];
  const bridgeName = `__e2eWalletSign_${options.mode}_${Math.random().toString(36).slice(2, 10)}`;

  await page.exposeFunction(
    bridgeName,
    async (txBase64: string): Promise<{
      signatureBytesBase64?: string;
      signedTransactionBase64?: string;
    }> => {
      const tx = VersionedTransaction.deserialize(
        new Uint8Array(Buffer.from(txBase64, "base64"))
      );
      await tx.sign([options.keypair]);
      const signedBytes = tx.serialize();
      const firstSig = tx.signatures[0];
      if (!firstSig) {
        throw new Error("Signed transaction is missing fee-payer signature");
      }

      if (options.mode === "signAndSend") {
        await sendRawTransactionWithRewardsRetry(
          options.connection,
          signedBytes,
          { skipPreflight: false, preflightCommitment: "finalized" }
        );
        submissions.push({
          version: tx.version,
          wireByte0: signedBytes[0],
          sentBy: "wallet",
        });
        return {
          signatureBytesBase64: Buffer.from(firstSig).toString("base64"),
        };
      }

      submissions.push({
        version: tx.version,
        wireByte0: signedBytes[0],
        sentBy: "adapter",
      });
      return {
        signedTransactionBase64: Buffer.from(signedBytes).toString("base64"),
      };
    }
  );

  const iconSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#9945ff"/><circle cx="16" cy="16" r="7" fill="#fff"/></svg>';
  const iconDataUri = `data:image/svg+xml;base64,${Buffer.from(iconSvg).toString("base64")}`;

  await page.addInitScript(
    ({
      name,
      address,
      publicKeyBytes,
      supportedTransactionVersions,
      mode,
      bridgeFnName,
      icon,
    }) => {
      const toBase64 = (bytes: Uint8Array): string => {
        let binary = "";
        for (let i = 0; i < bytes.length; i += 1) {
          binary += String.fromCharCode(bytes[i]);
        }
        return btoa(binary);
      };
      const fromBase64 = (base64: string): Uint8Array => {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
      };

      const chains = ["solana:localnet", "solana:devnet", "solana:mainnet"];
      const account = {
        address,
        publicKey: new Uint8Array(publicKeyBytes),
        chains,
        features: [
          mode === "signAndSend"
            ? "solana:signAndSendTransaction"
            : "solana:signTransaction",
        ],
        label: name,
      };
      let accounts: Array<typeof account> = [];

      const listeners = new Map<string, Set<(properties: unknown) => void>>();
      const emit = (event: string, properties: unknown) => {
        for (const listener of listeners.get(event) ?? []) {
          listener(properties);
        }
      };
      const invokeBridge = (txBytes: Uint8Array) => {
        const fn = (window as unknown as Record<string, unknown>)[
          bridgeFnName
        ] as (payload: string) => Promise<{
          signatureBytesBase64?: string;
          signedTransactionBase64?: string;
        }>;
        return fn(toBase64(txBytes));
      };

      const features: Record<string, unknown> = {
        "standard:connect": {
          version: "1.0.0",
          connect: async () => {
            accounts = [account];
            emit("change", { accounts });
            return { accounts };
          },
        },
        "standard:disconnect": {
          version: "1.0.0",
          disconnect: async () => {
            accounts = [];
            emit("change", { accounts });
          },
        },
        "standard:events": {
          version: "1.0.0",
          on: (event: string, listener: (properties: unknown) => void) => {
            const set = listeners.get(event) ?? new Set();
            set.add(listener);
            listeners.set(event, set);
            return () => set.delete(listener);
          },
        },
      };

      if (mode === "signAndSend") {
        features["solana:signAndSendTransaction"] = {
          version: "1.0.0",
          supportedTransactionVersions,
          signAndSendTransaction: async (
            ...inputs: Array<{ transaction: Uint8Array }>
          ) => {
            const results = [];
            for (const input of inputs) {
              const res = await invokeBridge(input.transaction);
              if (!res.signatureBytesBase64) {
                throw new Error("Missing signature from E2E wallet bridge");
              }
              results.push({ signature: fromBase64(res.signatureBytesBase64) });
            }
            return results;
          },
        };
      } else {
        features["solana:signTransaction"] = {
          version: "1.0.0",
          supportedTransactionVersions,
          signTransaction: async (
            ...inputs: Array<{ transaction: Uint8Array }>
          ) => {
            const results = [];
            for (const input of inputs) {
              const res = await invokeBridge(input.transaction);
              if (!res.signedTransactionBase64) {
                throw new Error("Missing signed tx from E2E wallet bridge");
              }
              results.push({
                signedTransaction: fromBase64(res.signedTransactionBase64),
              });
            }
            return results;
          },
        };
      }

      const wallet = {
        version: "1.0.0",
        name,
        icon,
        chains,
        features,
        get accounts() {
          return accounts;
        },
      };

      type RegisterFn = (w: typeof wallet) => void;
      type RegisterCallback = (api: { register: RegisterFn }) => void;
      const registerWallet = ({ register }: { register: RegisterFn }) => {
        register(wallet);
      };
      const win = window as unknown as {
        navigator: { wallets?: RegisterCallback[] };
      };
      (win.navigator.wallets = win.navigator.wallets || []).push(registerWallet);
      window.addEventListener("wallet-standard:app-ready", (event) => {
        registerWallet((event as CustomEvent<{ register: RegisterFn }>).detail);
      });
    },
    {
      name: options.name,
      address: options.keypair.publicKey.toBase58(),
      publicKeyBytes: Array.from(options.keypair.publicKey.toBytes()),
      supportedTransactionVersions: [...options.supportedTransactionVersions],
      mode: options.mode,
      bridgeFnName: bridgeName,
      icon: iconDataUri,
    }
  );

  return { submissions };
}
