// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../../../../../messages/en/core.json";

const mockUseQuery = vi.fn();

vi.mock("@/utils/trpc", () => ({
  trpc: {
    validator: {
      stats: {
        useQuery: (...args: unknown[]) => mockUseQuery(...args),
      },
    },
  },
}));

import NetworkStats from "../NetworkStats";

function renderNetworkStats() {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <NetworkStats />
    </NextIntlClientProvider>
  );
}

describe("NetworkStats", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("refetches 800ms after reaching target leader slot with cancelRefetch: false and caps retries at 3", async () => {
    const refetch = vi.fn().mockResolvedValue(undefined);
    mockUseQuery.mockReturnValue({
      data: {
        totalStake: 50_000,
        apy: 6.5,
        currentSlot: 1_000,
        slotDurationMs: 200,
        upcomingLeaderSlots: [1_010],
      },
      status: "success",
      fetchStatus: "idle",
      refetch,
    });

    renderNetworkStats();

    // Advance to target slot (10 * 200ms = 2,000ms) -> reached "Now" without refetch yet
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText("Now")).toBeInTheDocument();
    expect(refetch).not.toHaveBeenCalled();

    // Initial refetch at +800ms
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(refetch).toHaveBeenCalledWith({ cancelRefetch: false });

    // Up to 3 retries every 2,000ms (4 calls total)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(refetch).toHaveBeenCalledTimes(4);

    // Stops firing after MAX_SLOT_REFRESH_RETRIES
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(refetch).toHaveBeenCalledTimes(4);
  });

  it("suppresses post-slot refetch retries while query is in error state", async () => {
    const refetch = vi.fn().mockResolvedValue(undefined);
    mockUseQuery.mockReturnValue({
      data: {
        totalStake: 50_000,
        apy: 6.5,
        currentSlot: 1_010,
        slotDurationMs: 200,
        upcomingLeaderSlots: [1_010],
      },
      status: "error",
      fetchStatus: "idle",
      refetch,
    });

    renderNetworkStats();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(refetch).not.toHaveBeenCalled();
  });

  it("suppresses post-slot refetch retries when document is hidden", async () => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const refetch = vi.fn().mockResolvedValue(undefined);
    mockUseQuery.mockReturnValue({
      data: {
        totalStake: 50_000,
        apy: 6.5,
        currentSlot: 1_010,
        slotDurationMs: 200,
        upcomingLeaderSlots: [1_010],
      },
      status: "success",
      fetchStatus: "idle",
      refetch,
    });

    renderNetworkStats();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(refetch).not.toHaveBeenCalled();
  });
});
