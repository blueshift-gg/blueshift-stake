import { PublicKey, StakeProgram, type AccountInfo } from "@solana/web3.js";
import type { StakeHistoryEntry } from "@/server/utils/stakeActivation";

export const U64_MAX = 18446744073709551615n;
export const TEST_RENT = 2_282_880n;
export const ONE_SOL = 1_000_000_000n;

function makeTestPubkey(seedByte: number): PublicKey {
  const bytes = new Uint8Array(32);
  bytes.fill(seedByte);
  return new PublicKey(bytes);
}

export const TEST_STAKER = makeTestPubkey(1);
export const TEST_OTHER_STAKER = makeTestPubkey(2);
export const TEST_VOTER = makeTestPubkey(3);
export const TEST_OTHER_VOTER = makeTestPubkey(4);
export const TEST_STAKE_A = makeTestPubkey(5);
export const TEST_STAKE_B = makeTestPubkey(6);
export const TEST_STAKE_C = makeTestPubkey(7);
export const TEST_CUSTODIAN = makeTestPubkey(8);

export function encodeStakeHistory(
  entries: readonly StakeHistoryEntry[]
): Uint8Array {
  const bytes = new Uint8Array(8 + entries.length * 32);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(0, BigInt(entries.length), true);

  entries.forEach((entry, index) => {
    const offset = 8 + index * 32;
    view.setBigUint64(offset, entry.epoch, true);
    view.setBigUint64(offset + 8, entry.effective, true);
    view.setBigUint64(offset + 16, entry.activating, true);
    view.setBigUint64(offset + 24, entry.deactivating, true);
  });

  return bytes;
}

function writeMeta(
  bytes: Uint8Array,
  view: DataView,
  params: {
    staker: PublicKey;
    withdrawer: PublicKey;
    rentExemptReserve?: bigint;
    lockupEpoch?: bigint;
    lockupUnixTimestamp?: bigint;
    custodian?: PublicKey;
  }
): void {
  view.setBigUint64(4, params.rentExemptReserve ?? TEST_RENT, true);
  bytes.set(params.staker.toBytes(), 12);
  bytes.set(params.withdrawer.toBytes(), 44);
  view.setBigUint64(76, params.lockupUnixTimestamp ?? 0n, true);
  view.setBigUint64(84, params.lockupEpoch ?? 0n, true);
  bytes.set((params.custodian ?? PublicKey.default).toBytes(), 92);
}

export function encodeUninitializedStakeAccount(): Uint8Array {
  const bytes = new Uint8Array(StakeProgram.space);
  new DataView(bytes.buffer).setUint32(0, 0, true);
  return bytes;
}

export function encodeInitializedStakeAccount(params: {
  staker: PublicKey;
  withdrawer: PublicKey;
  rentExemptReserve?: bigint;
  lockupEpoch?: bigint;
  lockupUnixTimestamp?: bigint;
  custodian?: PublicKey;
}): Uint8Array {
  const bytes = new Uint8Array(StakeProgram.space);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 1, true);
  writeMeta(bytes, view, params);
  return bytes;
}

export function encodeDelegatedStakeAccount(params: {
  staker: PublicKey;
  withdrawer: PublicKey;
  voter: PublicKey;
  stake: bigint;
  activationEpoch: bigint;
  deactivationEpoch?: bigint;
  creditsObserved?: bigint;
  rentExemptReserve?: bigint;
  lockupEpoch?: bigint;
  lockupUnixTimestamp?: bigint;
  custodian?: PublicKey;
}): Uint8Array {
  const bytes = new Uint8Array(StakeProgram.space);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 2, true);
  writeMeta(bytes, view, params);

  bytes.set(params.voter.toBytes(), 124);
  view.setBigUint64(156, params.stake, true);
  view.setBigUint64(164, params.activationEpoch, true);
  view.setBigUint64(172, params.deactivationEpoch ?? U64_MAX, true);
  // bytes 180..188 are reserved (zero-initialized)
  view.setBigUint64(188, params.creditsObserved ?? 100n, true);
  // byte 196 is stakeFlags (zero-initialized)

  return bytes;
}

export function makeAccountInfo(
  data: Uint8Array,
  lamports: bigint,
  owner: PublicKey = StakeProgram.programId
): AccountInfo<Uint8Array> {
  return {
    executable: false,
    owner,
    lamports,
    data,
    rentEpoch: 0n,
  };
}
