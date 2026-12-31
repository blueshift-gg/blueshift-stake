import {
  StakeAccount,
  SYSVAR_STAKE_HISTORY_PUBKEY,
  type AccountInfo,
  type Connection,
  type PublicKey,
  type StakeAccountDelegation,
} from "@solana/web3.js";

export type StakeActivationStatus =
  | "active"
  | "inactive"
  | "activating"
  | "deactivating";

export interface StakeActivation {
  status: StakeActivationStatus;
  active: bigint;
  inactive: bigint;
}

export interface StakeHistoryEntry {
  epoch: bigint;
  effective: bigint;
  activating: bigint;
  deactivating: bigint;
}

export interface StakeActivatingAndDeactivating {
  effective: bigint;
  activating: bigint;
  deactivating: bigint;
}

export interface PrefetchedStakeActivationData {
  accountInfo?: AccountInfo<Uint8Array>;
  currentEpoch?: bigint;
  stakeHistory?: readonly StakeHistoryEntry[];
}

const WARMUP_COOLDOWN_RATE = 0.09;
const STAKE_HISTORY_ENTRY_SIZE = 32;
const U64_MAX = 0xffff_ffff_ffff_ffffn;

export function decodeStakeHistory(data: Uint8Array): StakeHistoryEntry[] {
  if (data.byteLength < 8) {
    throw new Error("Invalid StakeHistory account data: too short");
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = Number(view.getBigUint64(0, true));
  const expectedMinLength = 8 + count * STAKE_HISTORY_ENTRY_SIZE;
  if (!Number.isSafeInteger(count) || count < 0 || data.byteLength < expectedMinLength) {
    throw new Error("Invalid StakeHistory account data: truncated entries");
  }

  const entries: StakeHistoryEntry[] = [];
  for (let i = 0; i < count; i++) {
    const offset = 8 + i * STAKE_HISTORY_ENTRY_SIZE;
    entries.push({
      epoch: view.getBigUint64(offset, true),
      effective: view.getBigUint64(offset + 8, true),
      activating: view.getBigUint64(offset + 16, true),
      deactivating: view.getBigUint64(offset + 24, true),
    });
  }

  return entries;
}

export async function fetchStakeHistory(
  connection: Connection
): Promise<StakeHistoryEntry[]> {
  const stakeHistoryAccount = await connection.getAccountInfo(
    SYSVAR_STAKE_HISTORY_PUBKEY
  );
  if (!stakeHistoryAccount) {
    throw new Error("StakeHistory sysvar account not found");
  }
  return decodeStakeHistory(stakeHistoryAccount.data);
}

function getStakeHistoryEntry(
  epoch: bigint,
  stakeHistory: readonly StakeHistoryEntry[]
): StakeHistoryEntry | null {
  for (const entry of stakeHistory) {
    if (entry.epoch === epoch) {
      return entry;
    }
  }
  return null;
}

function getStakeAndActivating(
  delegation: StakeAccountDelegation,
  targetEpoch: bigint,
  stakeHistory: readonly StakeHistoryEntry[]
): { effective: bigint; activating: bigint } {
  if (delegation.activationEpoch === U64_MAX) {
    // Bootstrap stakes are immediately active regardless of history or targetEpoch.
    return { effective: delegation.stake, activating: 0n };
  }
  if (delegation.activationEpoch === delegation.deactivationEpoch) {
    // Activated and instantly deactivated; no effective stake regardless of targetEpoch.
    return { effective: 0n, activating: 0n };
  }
  if (targetEpoch === delegation.activationEpoch) {
    return { effective: 0n, activating: delegation.stake };
  }
  if (targetEpoch < delegation.activationEpoch) {
    return { effective: 0n, activating: 0n };
  }

  let currentEpoch = delegation.activationEpoch;
  let entry = getStakeHistoryEntry(currentEpoch, stakeHistory);
  if (entry === null) {
    // Dropped out of StakeHistory (or no history yet), so assume fully effective.
    return { effective: delegation.stake, activating: 0n };
  }

  let currentEffectiveStake = 0n;
  while (entry !== null) {
    currentEpoch++;
    if (entry.activating === 0n) {
      break;
    }

    const remaining = delegation.stake - currentEffectiveStake;
    const weight = Number(remaining) / Number(entry.activating);
    const newlyEffectiveClusterStake =
      Number(entry.effective) * WARMUP_COOLDOWN_RATE;
    const newlyEffectiveStake = BigInt(
      Math.max(1, Math.floor(weight * newlyEffectiveClusterStake))
    );

    currentEffectiveStake += newlyEffectiveStake;
    if (currentEffectiveStake >= delegation.stake) {
      currentEffectiveStake = delegation.stake;
      break;
    }

    if (
      currentEpoch >= targetEpoch ||
      currentEpoch >= delegation.deactivationEpoch
    ) {
      break;
    }

    entry = getStakeHistoryEntry(currentEpoch, stakeHistory);
  }

  return {
    effective: currentEffectiveStake,
    activating: delegation.stake - currentEffectiveStake,
  };
}

export function getStakeActivatingAndDeactivating(
  delegation: StakeAccountDelegation,
  targetEpoch: bigint,
  stakeHistory: readonly StakeHistoryEntry[]
): StakeActivatingAndDeactivating {
  const { effective, activating } = getStakeAndActivating(
    delegation,
    targetEpoch,
    stakeHistory
  );

  if (targetEpoch < delegation.deactivationEpoch) {
    return { effective, activating, deactivating: 0n };
  }
  if (targetEpoch === delegation.deactivationEpoch) {
    return { effective, activating: 0n, deactivating: effective };
  }

  let currentEpoch = delegation.deactivationEpoch;
  let entry = getStakeHistoryEntry(currentEpoch, stakeHistory);
  if (entry === null) {
    return { effective: 0n, activating: 0n, deactivating: 0n };
  }

  let currentEffectiveStake = effective;
  while (entry !== null) {
    currentEpoch++;
    if (entry.deactivating === 0n) {
      break;
    }

    const weight = Number(currentEffectiveStake) / Number(entry.deactivating);
    const newlyNotEffectiveClusterStake =
      Number(entry.effective) * WARMUP_COOLDOWN_RATE;
    const newlyNotEffectiveStake = BigInt(
      Math.max(1, Math.floor(weight * newlyNotEffectiveClusterStake))
    );

    currentEffectiveStake -= newlyNotEffectiveStake;
    if (currentEffectiveStake <= 0n) {
      currentEffectiveStake = 0n;
      break;
    }

    if (currentEpoch >= targetEpoch) {
      break;
    }

    entry = getStakeHistoryEntry(currentEpoch, stakeHistory);
  }

  return {
    effective: currentEffectiveStake,
    activating: 0n,
    deactivating: currentEffectiveStake,
  };
}

export function computeStakeActivation(params: {
  accountLamports: bigint;
  accountData: Uint8Array;
  currentEpoch: bigint;
  stakeHistory: readonly StakeHistoryEntry[];
  decodedAccount?: StakeAccount;
}): StakeActivation {
  const decoded =
    params.decodedAccount ?? StakeAccount.fromAccountData(params.accountData);
  const { state } = decoded;

  if (state.__kind === "Uninitialized" || state.__kind === "RewardsPool") {
    throw new Error(`Unsupported stake account state: ${state.__kind}`);
  }

  const rentExemptReserve = state.meta.rentExemptReserve;
  if (state.__kind === "Initialized") {
    const inactive =
      params.accountLamports > rentExemptReserve
        ? params.accountLamports - rentExemptReserve
        : 0n;
    return {
      status: "inactive",
      active: 0n,
      inactive,
    };
  }

  const { effective, activating, deactivating } =
    getStakeActivatingAndDeactivating(
      state.stake.delegation,
      params.currentEpoch,
      params.stakeHistory
    );

  let status: StakeActivationStatus;
  if (deactivating > 0n) {
    status = "deactivating";
  } else if (activating > 0n) {
    status = "activating";
  } else if (effective > 0n) {
    status = "active";
  } else {
    status = "inactive";
  }

  const reserved = effective + rentExemptReserve;
  const inactive =
    params.accountLamports > reserved ? params.accountLamports - reserved : 0n;

  return {
    status,
    active: effective,
    inactive,
  };
}

export async function getStakeActivation(
  connection: Connection,
  stakePubkey: PublicKey,
  prefetched?: PrefetchedStakeActivationData
): Promise<StakeActivation> {
  const [accountInfo, currentEpoch, stakeHistory] = await Promise.all([
    prefetched?.accountInfo
      ? Promise.resolve(prefetched.accountInfo)
      : connection.getAccountInfo(stakePubkey),
    prefetched?.currentEpoch !== undefined
      ? Promise.resolve(prefetched.currentEpoch)
      : connection.getEpochInfo().then((info) => info.epoch),
    prefetched?.stakeHistory
      ? Promise.resolve(prefetched.stakeHistory)
      : fetchStakeHistory(connection),
  ]);

  if (!accountInfo) {
    throw new Error("Stake account not found");
  }

  return computeStakeActivation({
    accountLamports: accountInfo.lamports,
    accountData: accountInfo.data,
    currentEpoch,
    stakeHistory,
  });
}
