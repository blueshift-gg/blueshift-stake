import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createTRPCClient, httpLink } from "@trpc/client";
import superjson from "superjson";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  MessageV1,
  PublicKey,
  StakeAccount,
  TransactionMessage,
  VersionedTransaction,
  type Blockhash,
} from "@solana/web3.js";
import type { Page } from "playwright-core";
import type { AppRouter } from "@/server/routers/_app";
import type { PreparedTransactionResult } from "@/server/services/stakingService";
import { decodeBase64, encodeBase64 } from "@/utils/solana";

export const TX_V1_FEATURE_GATE = new PublicKey(
  "txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL"
);

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Map(
  [...BASE58_ALPHABET].map((char, index) => [char, BigInt(index)])
);

function decodeBase58(input: string): Uint8Array {
  let value = 0n;
  for (const char of input) {
    const digit = BASE58_MAP.get(char);
    if (digit === undefined) {
      throw new Error(`Invalid base58 character: ${char}`);
    }
    value = value * 58n + digit;
  }

  const bytes: number[] = [];
  while (value > 0n) {
    bytes.push(Number(value & 0xffn));
    value >>= 8n;
  }
  bytes.reverse();

  let leadingZeros = 0;
  for (const char of input) {
    if (char === "1") {
      leadingZeros += 1;
    } else {
      break;
    }
  }

  const output = new Uint8Array(leadingZeros + bytes.length);
  output.set(bytes, leadingZeros);
  return output;
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function canBindPort(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
  });
}

async function getFreePort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate port")));
        return;
      }
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve(address.port);
        }
      });
    });
  });
}

async function getConsecutiveFreePorts(
  host = "127.0.0.1"
): Promise<[number, number]> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const first = 19000 + Math.floor(Math.random() * 20000);
    if ((await canBindPort(first, host)) && (await canBindPort(first + 1, host))) {
      return [first, first + 1];
    }
  }
  throw new Error("Could not find two consecutive free ports for validator RPC/WS");
}

function appendTail(buffer: string, chunk: string, limit = 8000): string {
  const combined = buffer + chunk;
  return combined.length > limit ? combined.slice(-limit) : combined;
}

async function stopProcessGroup(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const exitPromise = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });

  const killGroup = (signal: NodeJS.Signals) => {
    if (child.pid === undefined) {
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Process already exited
      }
    }
  };

  killGroup("SIGTERM");
  const timedOut = await Promise.race([
    exitPromise.then(() => false),
    sleep(5_000).then(() => true),
  ]);
  if (timedOut) {
    killGroup("SIGKILL");
    await Promise.race([exitPromise, sleep(2_000)]);
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findValidatorBinary(): Promise<string> {
  const candidates: string[] = [];
  if (process.env.SOLANA_TEST_VALIDATOR_BIN) {
    candidates.push(process.env.SOLANA_TEST_VALIDATOR_BIN);
  }
  const pathEntries = (process.env.PATH ?? "").split(path.delimiter);
  for (const entry of pathEntries) {
    if (entry) {
      candidates.push(path.join(entry, "solana-test-validator"));
    }
  }
  candidates.push(
    path.join(
      os.homedir(),
      ".local/share/solana/install/active_release/bin/solana-test-validator"
    )
  );

  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "solana-test-validator binary not found. Install Agave CLI 4.2+ (or set SOLANA_TEST_VALIDATOR_BIN)."
  );
}

export interface LocalValidatorHandle {
  rpcUrl: string;
  wsUrl: string;
  votePubkey: string;
  nodePubkey: string;
  connection: Connection;
  stop: () => Promise<void>;
}

export async function startLocalValidator(): Promise<LocalValidatorHandle> {
  const binary = await findValidatorBinary();
  const [rpcPort, wsPort] = await getConsecutiveFreePorts();
  const faucetPort = await getFreePort();
  const ledgerDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "blueshift-stake-e2e-ledger-")
  );
  const rpcUrl = `http://127.0.0.1:${rpcPort}`;
  const wsUrl = `ws://127.0.0.1:${wsPort}`;

  let output = "";
  const child = spawn(
    binary,
    [
      "--reset",
      "--quiet",
      "--ledger",
      ledgerDir,
      "--rpc-port",
      String(rpcPort),
      "--faucet-port",
      String(faucetPort),
      "--slots-per-epoch",
      "32",
    ],
    {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  child.stdout?.on("data", (chunk: Buffer) => {
    output = appendTail(output, chunk.toString("utf8"));
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output = appendTail(output, chunk.toString("utf8"));
  });

  const stop = async () => {
    await stopProcessGroup(child);
    await fs.rm(ledgerDir, { recursive: true, force: true });
  };

  const connection = new Connection(rpcUrl, {
    commitment: "finalized",
    wsEndpoint: wsUrl,
  });

  try {
    const deadline = Date.now() + 60_000;
    let votePubkey = "";
    let nodePubkey = "";

    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(
          `solana-test-validator exited early (code ${child.exitCode}):\n${output}`
        );
      }

      try {
        await connection.getEpochInfo("finalized");
        const voteAccounts = await connection.getVoteAccounts("finalized");
        const firstVote = voteAccounts.current[0];
        if (firstVote) {
          votePubkey = firstVote.votePubkey;
          nodePubkey = firstVote.nodePubkey;
          break;
        }
      } catch {
        // Validator still booting
      }

      await sleep(300);
    }

    if (!votePubkey || !nodePubkey) {
      throw new Error(
        `Timed out waiting for solana-test-validator vote accounts:\n${output}`
      );
    }

    const featureInfo = await connection.getAccountInfo(
      TX_V1_FEATURE_GATE,
      "finalized"
    );
    if (!featureInfo || featureInfo.data.byteLength < 1 || featureInfo.data[0] !== 1) {
      throw new Error(
        `txv1 feature gate ${TX_V1_FEATURE_GATE.toBase58()} is not activated on local validator (requires Agave 4.2+).`
      );
    }

    return {
      rpcUrl,
      wsUrl,
      votePubkey,
      nodePubkey,
      connection,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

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

  const child = spawn(
    "pnpm",
    ["exec", "next", "dev", "--turbopack", "--hostname", "127.0.0.1", "--port", String(port)],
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
    const deadline = Date.now() + 90_000;
    let apiReady = false;
    let pageReady = false;

    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(
          `next dev exited early (code ${child.exitCode}):\n${output}`
        );
      }

      if (!apiReady) {
        try {
          const res = await fetch(`${baseUrl}/api/trpc/validator.stats`);
          apiReady = res.status === 200;
        } catch {
          // Server still starting
        }
      }

      if (apiReady && !pageReady) {
        try {
          const res = await fetch(`${baseUrl}/en`);
          pageReady = res.status === 200;
        } catch {
          // Page still compiling
        }
      }

      if (apiReady && pageReady) {
        return { baseUrl, stop };
      }

      await sleep(500);
    }

    throw new Error(
      `Timed out waiting for Next.js app (apiReady=${apiReady}, pageReady=${pageReady}):\n${output}`
    );
  } catch (error) {
    await stop();
    throw error;
  }
}

export function createE2ETrpcClient(baseUrl: string) {
  return createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: `${baseUrl}/api/trpc`,
        transformer: superjson,
      }),
    ],
  });
}

export async function airdropAndConfirm(
  connection: Connection,
  pubkey: PublicKey,
  lamports: bigint
): Promise<string> {
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("finalized");
  const signature = await connection.requestAirdrop(pubkey, Number(lamports));
  const confirmation = await connection.confirmTransaction(
    {
      signature,
      blockhash,
      lastValidBlockHeight,
    },
    "finalized"
  );
  if (confirmation.value.err) {
    throw new Error(
      `Airdrop failed on-chain: ${JSON.stringify(confirmation.value.err)}`
    );
  }
  return signature;
}

export async function waitForEpoch(
  connection: Connection,
  targetEpoch: bigint,
  timeoutMs = 60_000
): Promise<bigint> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await connection.getEpochInfo("finalized");
    if (info.epoch >= targetEpoch) {
      return info.epoch;
    }
    await sleep(500);
  }
  const current = await connection.getEpochInfo("finalized");
  throw new Error(
    `Timed out waiting for epoch ${targetEpoch.toString()} (currently at ${current.epoch.toString()})`
  );
}

export interface DecodedDelegationInfo {
  activationEpoch: bigint;
  deactivationEpoch: bigint;
  creditsObserved: bigint;
  stake: bigint;
}

export async function getDelegationInfo(
  connection: Connection,
  stakePubkey: PublicKey
): Promise<DecodedDelegationInfo> {
  const info = await connection.getAccountInfo(stakePubkey, "finalized");
  if (!info) {
    throw new Error(`Stake account not found: ${stakePubkey.toBase58()}`);
  }
  const decoded = StakeAccount.fromAccountData(info.data);
  if (decoded.state.__kind !== "Stake") {
    throw new Error(
      `Expected delegated stake account ${stakePubkey.toBase58()}, got ${decoded.state.__kind}`
    );
  }
  return {
    activationEpoch: decoded.state.stake.delegation.activationEpoch,
    deactivationEpoch: decoded.state.stake.delegation.deactivationEpoch,
    creditsObserved: decoded.state.stake.creditsObserved,
    stake: decoded.state.stake.delegation.stake,
  };
}

export async function waitForCreditsSync(
  connection: Connection,
  stakePubkeys: readonly [PublicKey, PublicKey],
  timeoutMs = 60_000
): Promise<{ epoch: bigint; creditsObserved: bigint }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [epochInfo, first, second] = await Promise.all([
      connection.getEpochInfo("finalized"),
      getDelegationInfo(connection, stakePubkeys[0]),
      getDelegationInfo(connection, stakePubkeys[1]),
    ]);
    if (
      epochInfo.epoch > first.activationEpoch &&
      epochInfo.epoch > second.activationEpoch &&
      first.creditsObserved === second.creditsObserved
    ) {
      return {
        epoch: epochInfo.epoch,
        creditsObserved: first.creditsObserved,
      };
    }
    await sleep(500);
  }
  const [first, second] = await Promise.all([
    getDelegationInfo(connection, stakePubkeys[0]),
    getDelegationInfo(connection, stakePubkeys[1]),
  ]);
  throw new Error(
    `Timed out waiting for creditsObserved sync (${first.creditsObserved.toString()} vs ${second.creditsObserved.toString()})`
  );
}

export async function waitForFinalizedTransaction(
  connection: Connection,
  signature: string,
  timeoutMs = 20_000
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const fetched = await connection.getTransaction(signature, {
      maxSupportedTransactionVersion: 1,
      commitment: "finalized",
    });
    if (fetched) {
      return fetched;
    }
    await sleep(300);
  }
  throw new Error(`Timed out fetching finalized transaction ${signature}`);
}

export async function signSendAndVerifyPreparedTx(params: {
  connection: Connection;
  prepared: PreparedTransactionResult;
  signer: Keypair;
  expectedVersion: "v1" | "legacy";
  mutatePriorityFee?: boolean;
}) {
  if (!params.prepared.success) {
    throw new Error(`Expected prepared tx success, got error: ${params.prepared.error}`);
  }

  const wireBytes = decodeBase64(params.prepared.transaction);
  let tx = VersionedTransaction.deserialize(wireBytes);

  const expectedWireByte0 = params.expectedVersion === "v1" ? 0x81 : 1;
  const expectedTxVersion = params.expectedVersion === "v1" ? 1 : "legacy";

  if (wireBytes[0] !== expectedWireByte0) {
    throw new Error(
      `Expected wire byte[0]=${expectedWireByte0}, got ${wireBytes[0]}`
    );
  }
  if (tx.version !== expectedTxVersion) {
    throw new Error(`Expected tx.version=${expectedTxVersion}, got ${tx.version}`);
  }
  if (tx.message.header.numRequiredSignatures !== 1) {
    throw new Error(
      `Expected single signer, got ${tx.message.header.numRequiredSignatures}`
    );
  }

  if (params.mutatePriorityFee) {
    const decompiled = TransactionMessage.decompile(tx.message);
    if (params.expectedVersion === "v1") {
      const config = (tx.message as MessageV1).transactionConfig;
      tx = new VersionedTransaction(
        decompiled.compileToV1Message({
          ...config,
          priorityFeeLamports: 5_000n,
        })
      );
    } else {
      const withFee = new TransactionMessage({
        payerKey: decompiled.payerKey,
        recentBlockhash: decompiled.recentBlockhash,
        instructions: [
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }),
          ...decompiled.instructions,
        ],
      });
      tx = new VersionedTransaction(withFee.compileToLegacyMessage());
    }
  }

  await tx.sign([params.signer]);
  const signature = await params.connection.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    preflightCommitment: "finalized",
  });

  const confirmation = await params.connection.confirmTransaction(
    {
      signature,
      blockhash: params.prepared.blockhash as Blockhash,
      lastValidBlockHeight: params.prepared.lastValidBlockHeight,
    },
    "finalized"
  );
  if (confirmation.value.err) {
    throw new Error(
      `Transaction ${signature} failed on-chain: ${JSON.stringify(confirmation.value.err)}`
    );
  }

  const fetched = await waitForFinalizedTransaction(params.connection, signature);
  if (fetched.meta?.err) {
    throw new Error(
      `Fetched transaction ${signature} has meta.err: ${JSON.stringify(fetched.meta.err)}`
    );
  }
  if (fetched.version !== expectedTxVersion) {
    throw new Error(
      `Fetched transaction ${signature} version mismatch: expected ${expectedTxVersion}, got ${fetched.version}`
    );
  }

  return { signature, transaction: fetched };
}

export async function findChromiumExecutable(): Promise<string> {
  const candidates: string[] = [];
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    candidates.push(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH);
  }

  try {
    const entries = await fs.readdir("/opt/ms-playwright");
    for (const entry of entries) {
      if (entry.startsWith("chromium-")) {
        candidates.push(
          path.join("/opt/ms-playwright", entry, "chrome-linux64", "chrome")
        );
        candidates.push(
          path.join("/opt/ms-playwright", entry, "chrome-linux", "chrome")
        );
      }
    }
  } catch {
    // Ignore missing /opt/ms-playwright
  }

  candidates.push(
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  );

  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "No Chromium executable found. Install Chromium or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH."
  );
}

export interface RecordedWalletSubmission {
  version: number | "legacy";
  wireByte0: number;
  signature: string;
  sentBy: "wallet" | "adapter";
}

export async function injectWalletStandardWallet(
  page: Page,
  options: {
    name: string;
    keypair: Keypair;
    supportedTransactionVersions: ReadonlyArray<"legacy" | 0 | 1>;
    rpcUrl: string;
    wsUrl: string;
    mode: "signAndSend" | "signOnly";
  }
): Promise<{ submissions: RecordedWalletSubmission[] }> {
  const submissions: RecordedWalletSubmission[] = [];
  const connection = new Connection(options.rpcUrl, {
    commitment: "finalized",
    wsEndpoint: options.wsUrl,
  });

  const bridgeName = `__e2eWalletSign_${options.mode}_${Math.random().toString(36).slice(2, 10)}`;

  await page.exposeFunction(
    bridgeName,
    async (txBase64: string): Promise<{
      signatureBytesBase64?: string;
      signedTransactionBase64?: string;
    }> => {
      const incomingBytes = decodeBase64(txBase64);
      const tx = VersionedTransaction.deserialize(incomingBytes);
      await tx.sign([options.keypair]);
      const signedBytes = tx.serialize();

      if (options.mode === "signAndSend") {
        const signature = await connection.sendRawTransaction(signedBytes, {
          skipPreflight: false,
          preflightCommitment: "finalized",
        });
        submissions.push({
          version: tx.version,
          wireByte0: signedBytes[0],
          signature,
          sentBy: "wallet",
        });
        return {
          signatureBytesBase64: encodeBase64(decodeBase58(signature)),
        };
      }

      const firstSig = tx.signatures[0];
      const signature = firstSig ? encodeBase64(firstSig) : "";
      submissions.push({
        version: tx.version,
        wireByte0: signedBytes[0],
        signature,
        sentBy: "adapter",
      });
      return {
        signedTransactionBase64: encodeBase64(signedBytes),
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
      const accountFeatures =
        mode === "signAndSend"
          ? ["solana:signAndSendTransaction"]
          : ["solana:signTransaction"];

      const listeners = new Map<string, Set<(properties: unknown) => void>>();
      const emit = (event: string, properties: unknown) => {
        for (const listener of listeners.get(event) ?? []) {
          listener(properties);
        }
      };

      const account = {
        address,
        publicKey: new Uint8Array(publicKeyBytes),
        chains,
        features: accountFeatures,
        label: name,
      };

      let accounts: Array<typeof account> = [];

      const invokeBridge = async (txBytes: Uint8Array) => {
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
            let set = listeners.get(event);
            if (!set) {
              set = new Set();
              listeners.set(event, set);
            }
            set.add(listener);
            return () => {
              set?.delete(listener);
            };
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
        const custom = event as CustomEvent<{ register: RegisterFn }>;
        registerWallet(custom.detail);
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
