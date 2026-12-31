import { describe, expect, it } from "vitest";
import {
  createSlotAnchor,
  estimateCurrentSlot,
  LARGE_RESET_THRESHOLD_SLOTS,
  MAX_PROJECTION_WINDOW_MS,
} from "@/utils/slotEstimator";

describe("slotEstimator", () => {
  it("returns 0 when rpcSlot is non-positive", () => {
    const anchor = createSlotAnchor({
      rpcSlot: 0,
      slotDurationMs: 200,
      nowMs: 1_000,
    });
    expect(estimateCurrentSlot(anchor, 5_000)).toBe(0);
  });

  it("projects >100 slots smoothly across a 25s window at 210ms without freezing at 64", () => {
    const anchor = createSlotAnchor({
      rpcSlot: 460_000_000,
      slotDurationMs: 210,
      nowMs: 1_000,
    });

    // After 25,200ms at 210ms/slot => exactly 120 slots ahead
    expect(estimateCurrentSlot(anchor, 26_200)).toBe(460_000_120);
  });

  it("keeps displayed slot monotonic when fresh RPC slot lags slightly behind projection", () => {
    const initial = createSlotAnchor({
      rpcSlot: 10_000,
      slotDurationMs: 200,
      nowMs: 0,
    });
    const displayedBeforeRefresh = estimateCurrentSlot(initial, 10_000); // 10,050

    // Fresh RPC reports 10,042 (8 slots behind due to skipped slots)
    const refreshed = createSlotAnchor({
      rpcSlot: 10_042,
      slotDurationMs: 200,
      nowMs: 10_000,
      previousDisplayedSlot: displayedBeforeRefresh,
    });

    // Immediately holds at 10,050 rather than jumping backward to 10,042
    expect(estimateCurrentSlot(refreshed, 10_000)).toBe(10_050);
    expect(estimateCurrentSlot(refreshed, 11_400)).toBe(10_050); // target is 10,049
    // Once authoritative trajectory catches up (1,800ms -> +9 -> 10,051), resumes advancing
    expect(estimateCurrentSlot(refreshed, 11_800)).toBe(10_051);
  });

  it("snaps immediately on large downward jumps (e.g. cluster switch)", () => {
    const refreshed = createSlotAnchor({
      rpcSlot: 5_000,
      slotDurationMs: 200,
      nowMs: 10_000,
      previousDisplayedSlot: 5_000 + LARGE_RESET_THRESHOLD_SLOTS + 50,
    });

    expect(estimateCurrentSlot(refreshed, 10_000)).toBe(5_000);
  });

  it("clamps offline projection at MAX_PROJECTION_WINDOW_MS", () => {
    const anchor = createSlotAnchor({
      rpcSlot: 1_000,
      slotDurationMs: 200,
      nowMs: 0,
    });

    const maxExpected = 1_000 + Math.ceil(MAX_PROJECTION_WINDOW_MS / 200);
    expect(estimateCurrentSlot(anchor, MAX_PROJECTION_WINDOW_MS * 5)).toBe(
      maxExpected
    );
  });

  it("falls back to default 200ms when slotDurationMs is invalid", () => {
    const anchor = createSlotAnchor({
      rpcSlot: 1_000,
      slotDurationMs: 0,
      nowMs: 0,
    });
    expect(estimateCurrentSlot(anchor, 1_000)).toBe(1_005);
  });
});
