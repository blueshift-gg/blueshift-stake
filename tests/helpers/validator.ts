import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  MessageV1,
  PublicKey,
  StakeAccount,
  StakeProgram,
  TransactionMessage,
  VersionedTransaction,
  type Blockhash,
} from "@solana/web3.js";
import type { PreparedTransactionResult } from "@/server/services/stakingService";
import { formatTransactionError, solToLamports } from "@/utils/solana";

const TX_V1_FEATURE_GATE = new PublicKey(
  "txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL"
);

// SIMD-0118 EpochRewards sysvar; byte 80 is `active: bool`.
const SYSVAR_EPOCH_REWARDS_PUBKEY = new PublicKey(
  "SysvarEpochRewards1111111111111111111111111"
);

const STAKE_PROGRAM_ID = StakeProgram.programId.toBase58();

async function isEpochRewardsActive(connection: Connection): Promise<boolean> {
  // Check both commitments so neither slot-0 transitions nor finalization lag miss an active window.
  const [processed, finalized] = await Promise.all([
    connection.getAccountInfo(SYSVAR_EPOCH_REWARDS_PUBKEY, "processed"),
    connection.getAccountInfo(SYSVAR_EPOCH_REWARDS_PUBKEY, "finalized"),
  ]);
  const isActive = (info: typeof processed) =>
    Boolean(info && info.data.byteLength > 80 && info.data[80] === 1);
  return isActive(processed) || isActive(finalized);
}

async function waitForEpochRewardsInactive(
  connection: Connection,
  timeoutMs = 15_000
): Promise<void> {
  await pollUntil({
    timeoutMs,
    intervalMs: 100,
    check: async () => {
      try {
        return (await isEpochRewardsActive(connection)) ? null : true;
      } catch {
        return null;
      }
    },
    timeoutMessage: () => "Timed out waiting for EpochRewards to become inactive",
  });
}

export async function waitForSafeEpochWindow(
  connection: Connection,
  maxSlotIndex = 18,
  timeoutMs = 15_000
): Promise<void> {
  await pollUntil({
    timeoutMs,
    intervalMs: 100,
    check: async () => {
      try {
        const [processedInfo, finalizedInfo] = await Promise.all([
          connection.getEpochInfo("processed"),
          connection.getEpochInfo("finalized"),
        ]);
        if (
          processedInfo.epoch !== finalizedInfo.epoch ||
          Number(processedInfo.slotIndex) > maxSlotIndex
        ) {
          return null;
        }
        // Check EpochRewards sequentially after slotIndex so a slot-31 -> slot-0 boundary cannot slip past.
        if (await isEpochRewardsActive(connection)) {
          return null;
        }
        return true;
      } catch {
        return null;
      }
    },
    timeoutMessage: () =>
      `Timed out waiting for safe epoch window (slotIndex <= ${maxSlotIndex}, EpochRewards inactive)`,
  });
}

function isEpochRewardsActiveOnChainErr(err: unknown): boolean {
  if (!err || typeof err !== "object" || !("InstructionError" in err)) {
    return false;
  }
  const ixErr = (err as { InstructionError?: unknown }).InstructionError;
  if (!Array.isArray(ixErr) || ixErr.length < 2) {
    return false;
  }
  const detail = ixErr[1];
  if (detail === "EpochRewardsActive") {
    return true;
  }
  const custom =
    detail && typeof detail === "object"
      ? (detail as { Custom?: unknown }).Custom
      : undefined;
  return custom === 16 || custom === 16n;
}

function isEpochRewardsActiveError(error: unknown): boolean {
  if (isEpochRewardsActiveOnChainErr(error)) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/\bEpochRewardsActive\b/i.test(message)) {
    return true;
  }
  if (/custom program error:\s*#16\b/i.test(message)) {
    return true;
  }
  // Matches StakeWidget's BigInt-stringified value.err (e.g. {"InstructionError":["2",{"Custom":"16"}]}).
  if (
    /"InstructionError"\s*:\s*\[\s*"?\d+"?\s*,\s*\{\s*"Custom"\s*:\s*"?16"?\s*\}\s*\]/.test(
      message
    )
  ) {
    return true;
  }
  return (
    message.includes(STAKE_PROGRAM_ID) &&
    /custom program error:\s*0x10\b/i.test(message)
  );
}

export async function retryOnEpochRewardsActive<T>(
  fn: () => Promise<T>,
  maxAttempts = 3
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= maxAttempts || !isEpochRewardsActiveError(error)) {
        throw error;
      }
    }
  }
}

export async function sendRawTransactionWithRewardsRetry(
  connection: Connection,
  serialized: Uint8Array,
  options: { skipPreflight: boolean; preflightCommitment: "finalized" }
): Promise<string> {
  const maxAttempts = 5;
  const deadline = Date.now() + 15_000;
  for (let attempt = 1; ; attempt += 1) {
    const remainingMs = Math.max(200, deadline - Date.now());
    await waitForEpochRewardsInactive(connection, remainingMs);
    try {
      return await connection.sendRawTransaction(serialized, options);
    } catch (error) {
      if (
        attempt < maxAttempts &&
        Date.now() < deadline &&
        isEpochRewardsActiveError(error)
      ) {
        await sleep(150);
        continue;
      }
      throw error;
    }
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function pollUntil<T>(params: {
  check: () => Promise<T | null | undefined>;
  timeoutMs: number;
  intervalMs: number;
  timeoutMessage: () => string | Promise<string>;
}): Promise<T> {
  const deadline = Date.now() + params.timeoutMs;
  while (Date.now() < deadline) {
    const result = await params.check();
    if (result !== null && result !== undefined) {
      return result;
    }
    if (Date.now() >= deadline) {
      break;
    }
    await sleep(params.intervalMs);
  }
  throw new Error(await params.timeoutMessage());
}

export async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function appendTail(buffer: string, chunk: string, limit = 8_000): string {
  const combined = buffer + chunk;
  return combined.length > limit ? combined.slice(-limit) : combined;
}

async function canBindPort(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

export async function getFreePort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate port")));
        return;
      }
      server.close((err) => (err ? reject(err) : resolve(address.port)));
    });
  });
}

async function getConsecutiveFreePorts(
  host = "127.0.0.1"
): Promise<[number, number]> {
  // Keep below Linux's default ephemeral range (32768-60999) to avoid faucetPort collisions.
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const first = 19_000 + Math.floor(Math.random() * 12_000);
    if ((await canBindPort(first, host)) && (await canBindPort(first + 1, host))) {
      return [first, first + 1];
    }
  }
  throw new Error("Could not find two consecutive free ports for validator RPC/WS");
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function stopProcessGroup(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }
  if (
    (child.exitCode !== null || child.signalCode !== null) &&
    !isProcessGroupAlive(pid)
  ) {
    return;
  }

  const killGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Process already exited
      }
    }
  };

  const waitForGroupExit = async (timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (isProcessGroupAlive(pid)) {
      if (Date.now() >= deadline) {
        return false;
      }
      await sleep(50);
    }
    return true;
  };

  killGroup("SIGTERM");
  if (!(await waitForGroupExit(5_000))) {
    killGroup("SIGKILL");
    await waitForGroupExit(2_000);
  }
}

async function confirmTransactionOrThrow(
  connection: Connection,
  params: {
    signature: string;
    blockhash: Blockhash;
    lastValidBlockHeight: number;
  },
  label: string
): Promise<void> {
  let err: unknown = null;
  try {
    const confirmation = await connection.confirmTransaction(params, "finalized");
    err = confirmation.value.err;
  } catch (error) {
    // @solana/web3.js v3 rejects with raw value.err on getSignatureStatus races.
    if (error instanceof Error) {
      throw error;
    }
    err = error;
  }
  if (err) {
    const reason = isEpochRewardsActiveOnChainErr(err)
      ? "EpochRewardsActive"
      : "on-chain error";
    throw new Error(`${label} failed (${reason}): ${formatTransactionError(err)}`);
  }
}

async function findValidatorBinary(): Promise<string> {
  if (process.env.SOLANA_TEST_VALIDATOR_BIN) {
    const explicit = process.env.SOLANA_TEST_VALIDATOR_BIN;
    if (!(await isExecutable(explicit))) {
      throw new Error(
        `SOLANA_TEST_VALIDATOR_BIN is not executable: ${explicit}`
      );
    }
    return explicit;
  }

  const candidates: string[] = [];
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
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
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "solana-test-validator binary not found. Install Agave CLI 4.2+ (or set SOLANA_TEST_VALIDATOR_BIN)."
  );
}

export interface LocalValidatorHandle {
  rpcUrl: string;
  votePubkey: string;
  connection: Connection;
  stop: () => Promise<void>;
}

async function readValidatorLogTail(ledgerDir: string, limit = 8_000): Promise<string> {
  let handle: fs.FileHandle | undefined;
  try {
    const entries = await fs.readdir(ledgerDir);
    const logFile = entries
      .filter((name) => /^validator-.*\.log$/.test(name))
      .sort()
      .at(-1);
    if (!logFile) {
      return "";
    }
    handle = await fs.open(path.join(ledgerDir, logFile), "r");
    const { size } = await handle.stat();
    const length = Math.min(size, limit);
    if (length === 0) {
      return "";
    }
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    await handle?.close();
  }
}

export async function startLocalValidator(): Promise<LocalValidatorHandle> {
  const binary = await findValidatorBinary();
  const [rpcPort, wsPort] = await getConsecutiveFreePorts();
  const faucetPort = await getFreePort();
  const ledgerDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "blueshift-stake-live-ledger-")
  );
  const rpcUrl = `http://127.0.0.1:${rpcPort}`;
  const wsUrl = `ws://127.0.0.1:${wsPort}`;

  let output = "";
  let spawnError: Error | null = null;
  let child: ChildProcess | undefined;

  const stop = async () => {
    if (child) {
      await stopProcessGroup(child);
    }
    await fs.rm(ledgerDir, { recursive: true, force: true });
  };

  const connection = new Connection(rpcUrl, {
    commitment: "finalized",
    wsEndpoint: wsUrl,
  });

  try {
    child = spawn(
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
        // ~94ms/slot (~3s/epoch): safely above the 50ms slotDurationMs clamp and fast in CI.
        "--ticks-per-slot",
        "24",
      ],
      {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    const spawnedChild = child;
    spawnedChild.on("error", (err) => {
      spawnError = err;
    });
    spawnedChild.stdout?.on("data", (chunk: Buffer) => {
      output = appendTail(output, chunk.toString("utf8"));
    });
    spawnedChild.stderr?.on("data", (chunk: Buffer) => {
      output = appendTail(output, chunk.toString("utf8"));
    });

    const { votePubkey } = await pollUntil({
      timeoutMs: 60_000,
      intervalMs: 200,
      check: async () => {
        if (spawnError) {
          throw new Error(
            `Failed to spawn solana-test-validator: ${spawnError.message}`
          );
        }
        if (spawnedChild.exitCode !== null || spawnedChild.signalCode !== null) {
          throw new Error(
            `solana-test-validator exited early (code ${spawnedChild.exitCode}, signal ${spawnedChild.signalCode}):\n${output}`
          );
        }
        try {
          await connection.getEpochInfo("finalized");
          const firstVote = (await connection.getVoteAccounts("finalized"))
            .current[0];
          return firstVote ? { votePubkey: firstVote.votePubkey } : null;
        } catch {
          return null;
        }
      },
      timeoutMessage: () =>
        `Timed out waiting for solana-test-validator vote accounts:\n${output}`,
    });

    const featureInfo = await connection.getAccountInfo(
      TX_V1_FEATURE_GATE,
      "finalized"
    );
    if (!featureInfo || featureInfo.data.byteLength < 1 || featureInfo.data[0] !== 1) {
      throw new Error(
        `txv1 feature gate ${TX_V1_FEATURE_GATE.toBase58()} is not activated on local validator (requires Agave 4.2+).`
      );
    }

    return { rpcUrl, votePubkey, connection, stop };
  } catch (error) {
    const logTail = await readValidatorLogTail(ledgerDir);
    await stop();
    if (logTail && error instanceof Error) {
      error.message = `${error.message}\nValidator log tail:\n${logTail}`;
    }
    throw error;
  }
}

export async function airdropAndConfirm(
  connection: Connection,
  pubkey: PublicKey,
  sol: number
): Promise<void> {
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("finalized");
  const signature = await connection.requestAirdrop(pubkey, solToLamports(sol));
  await confirmTransactionOrThrow(
    connection,
    { signature, blockhash, lastValidBlockHeight: Number(lastValidBlockHeight) },
    "Airdrop"
  );
}

export async function waitForEpoch(
  connection: Connection,
  targetEpoch: bigint,
  timeoutMs = 60_000
): Promise<bigint> {
  return pollUntil({
    timeoutMs,
    intervalMs: 150,
    check: async () => {
      try {
        const info = await connection.getEpochInfo("finalized");
        if (info.epoch < targetEpoch || (await isEpochRewardsActive(connection))) {
          return null;
        }
        return info.epoch;
      } catch {
        return null;
      }
    },
    timeoutMessage: async () => {
      try {
        const current = await connection.getEpochInfo("finalized");
        return `Timed out waiting for epoch ${targetEpoch.toString()} (currently at ${current.epoch.toString()})`;
      } catch {
        return `Timed out waiting for epoch ${targetEpoch.toString()}`;
      }
    },
  });
}

interface DecodedDelegationInfo {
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
  return pollUntil({
    timeoutMs,
    intervalMs: 150,
    check: async () => {
      try {
        const [epochInfo, first, second] = await Promise.all([
          connection.getEpochInfo("finalized"),
          getDelegationInfo(connection, stakePubkeys[0]),
          getDelegationInfo(connection, stakePubkeys[1]),
        ]);
        if (
          epochInfo.epoch <= first.activationEpoch ||
          epochInfo.epoch <= second.activationEpoch ||
          first.creditsObserved !== second.creditsObserved
        ) {
          return null;
        }
        // Check EpochRewards sequentially so it cannot read false from the previous epoch.
        if (await isEpochRewardsActive(connection)) {
          return null;
        }
        return { epoch: epochInfo.epoch, creditsObserved: first.creditsObserved };
      } catch {
        return null;
      }
    },
    timeoutMessage: async () => {
      try {
        const [first, second] = await Promise.all([
          getDelegationInfo(connection, stakePubkeys[0]),
          getDelegationInfo(connection, stakePubkeys[1]),
        ]);
        return `Timed out waiting for creditsObserved sync (${first.creditsObserved.toString()} vs ${second.creditsObserved.toString()})`;
      } catch {
        return "Timed out waiting for creditsObserved sync";
      }
    },
  });
}

export async function waitForFinalizedTransaction(
  connection: Connection,
  signature: string,
  timeoutMs = 20_000
) {
  return pollUntil({
    timeoutMs,
    intervalMs: 100,
    check: async () => {
      try {
        return await connection.getTransaction(signature, {
          maxSupportedTransactionVersion: 1,
          commitment: "finalized",
        });
      } catch {
        return null;
      }
    },
    timeoutMessage: () => `Timed out fetching finalized transaction ${signature}`,
  });
}

export async function signSendAndConfirm(params: {
  connection: Connection;
  prepared: PreparedTransactionResult;
  signer: Keypair;
  expectedVersion: "v1" | "legacy";
  mutatePriorityFee?: boolean;
}) {
  if (!params.prepared.success) {
    throw new Error(`Expected prepared tx success, got error: ${params.prepared.error}`);
  }

  const wireBytes = new Uint8Array(Buffer.from(params.prepared.transaction, "base64"));
  let tx = VersionedTransaction.deserialize(wireBytes);

  const expectedWireByte0 = params.expectedVersion === "v1" ? 0x81 : 1;
  const expectedTxVersion = params.expectedVersion === "v1" ? 1 : "legacy";
  if (wireBytes[0] !== expectedWireByte0) {
    throw new Error(`Expected wire byte[0]=${expectedWireByte0}, got ${wireBytes[0]}`);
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
          priorityFeeLamports: 10_000n,
        })
      );
    } else {
      const remainingInstructions = decompiled.instructions.filter(
        (ix) =>
          !(
            ix.programId.equals(ComputeBudgetProgram.programId) &&
            ComputeBudgetInstruction.decodeInstructionType(ix) ===
              "SetComputeUnitPrice"
          )
      );
      const withFee = new TransactionMessage({
        payerKey: decompiled.payerKey,
        recentBlockhash: decompiled.recentBlockhash,
        instructions: [
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }),
          ...remainingInstructions,
        ],
      });
      tx = new VersionedTransaction(withFee.compileToLegacyMessage());
    }
  }

  await tx.sign([params.signer]);
  const signature = await sendRawTransactionWithRewardsRetry(
    params.connection,
    tx.serialize(),
    { skipPreflight: false, preflightCommitment: "finalized" }
  );

  await confirmTransactionOrThrow(
    params.connection,
    {
      signature,
      blockhash: params.prepared.blockhash as Blockhash,
      lastValidBlockHeight: params.prepared.lastValidBlockHeight,
    },
    `Transaction ${signature}`
  );

  const fetched = await waitForFinalizedTransaction(params.connection, signature);
  if (fetched.meta?.err) {
    throw new Error(
      `Fetched transaction ${signature} has meta.err: ${formatTransactionError(fetched.meta.err)}`
    );
  }
  if (fetched.version !== expectedTxVersion) {
    throw new Error(
      `Fetched transaction ${signature} version mismatch: expected ${expectedTxVersion}, got ${fetched.version}`
    );
  }

  return { signature, transaction: fetched };
}
