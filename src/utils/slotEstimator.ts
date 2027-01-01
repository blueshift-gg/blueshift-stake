export const DEFAULT_SLOT_DURATION_MS = 200;
export const MAX_PROJECTION_WINDOW_MS = 60_000;
export const LARGE_RESET_THRESHOLD_SLOTS = 1_000;

export interface SlotAnchor {
  readonly rpcSlot: number;
  readonly anchorSlot: number;
  readonly anchoredAtMs: number;
  readonly slotDurationMs: number;
  readonly maxProjectedSlot: number;
}

const normalizeSlotDurationMs = (slotDurationMs: number): number => {
  if (!Number.isFinite(slotDurationMs) || slotDurationMs <= 0) {
    return DEFAULT_SLOT_DURATION_MS;
  }
  return slotDurationMs;
};

/**
 * Creates an immutable baseline anchor for monotonic, drift-corrected slot projection.
 *
 * When a fresh RPC slot lags slightly behind the locally displayed slot (e.g. skipped slots),
 * we keep `anchorSlot` at the previous displayed slot so the countdown never moves backward;
 * once the authoritative trajectory (`rpcSlot + elapsed / slotDurationMs`) catches up, projection
 * resumes smoothly. Large downward jumps (cluster switches) snap immediately to `rpcSlot`.
 */
export function createSlotAnchor(params: {
  rpcSlot: number;
  slotDurationMs: number;
  nowMs: number;
  previousDisplayedSlot?: number;
}): SlotAnchor {
  const slotDurationMs = normalizeSlotDurationMs(params.slotDurationMs);
  const rpcSlot = Number.isFinite(params.rpcSlot) && params.rpcSlot > 0 ? Math.floor(params.rpcSlot) : 0;

  if (rpcSlot <= 0) {
    return {
      rpcSlot: 0,
      anchorSlot: 0,
      anchoredAtMs: params.nowMs,
      slotDurationMs,
      maxProjectedSlot: 0,
    };
  }

  const maxProjectedSlot = rpcSlot + Math.ceil(MAX_PROJECTION_WINDOW_MS / slotDurationMs);
  const previous =
    typeof params.previousDisplayedSlot === "number" &&
    Number.isFinite(params.previousDisplayedSlot) &&
    params.previousDisplayedSlot > 0
      ? Math.floor(params.previousDisplayedSlot)
      : 0;

  let anchorSlot = rpcSlot;
  if (previous > rpcSlot && previous - rpcSlot < LARGE_RESET_THRESHOLD_SLOTS) {
    anchorSlot = Math.min(previous, maxProjectedSlot);
  }

  return {
    rpcSlot,
    anchorSlot,
    anchoredAtMs: params.nowMs,
    slotDurationMs,
    maxProjectedSlot,
  };
}

/**
 * Projects the current slot from an immutable anchor without ever mutating the baseline.
 */
export function estimateCurrentSlot(anchor: SlotAnchor, nowMs: number): number {
  if (anchor.rpcSlot <= 0) {
    return 0;
  }

  const elapsedMs = Math.max(0, nowMs - anchor.anchoredAtMs);
  const targetSlot = anchor.rpcSlot + Math.floor(elapsedMs / anchor.slotDurationMs);
  const clampedTarget = Math.min(targetSlot, anchor.maxProjectedSlot);

  return Math.max(anchor.anchorSlot, clampedTarget);
}
