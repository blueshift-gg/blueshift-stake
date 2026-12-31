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

vi.mock("next/image", () => ({
  default: (props: React.ImgHTMLAttributes<HTMLImageElement>) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img {...props} alt={props.alt ?? ""} />
  ),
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
    vi.restoreAllMocks();
  });

  it("renders validator stats with estimated time, slot count, and target slot badge", () => {
    mockUseQuery.mockReturnValue({
      data: {
        totalStake: 123_456,
        apy: 7.42,
        currentSlot: 460_000_000,
        slotDurationMs: 200,
        upcomingLeaderSlots: [460_000_100, 460_000_200],
      },
      status: "success",
      fetchStatus: "idle",
      refetch: vi.fn(),
    });

    renderNetworkStats();

    expect(screen.getByText("123,456")).toBeInTheDocument();
    expect(screen.getByText("7.42%")).toBeInTheDocument();
    // 100 slots * 200ms = 20s
    expect(screen.getByText("~20s")).toBeInTheDocument();
    expect(screen.getByText("100 slots")).toBeInTheDocument();
    expect(screen.getByText("460,000,100")).toBeInTheDocument();
  });

  it("ticks down dynamically at slotDurationMs, triggers refetch at 800ms, and retries every 2s while stuck", async () => {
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
    expect(screen.getByText("~2s")).toBeInTheDocument();
    expect(screen.getByText("10 slots")).toBeInTheDocument();

    // Advance 1,000ms -> 5 slots passed -> 5 slots (1s) remaining
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.getByText("~1s")).toBeInTheDocument();
    expect(screen.getByText("5 slots")).toBeInTheDocument();
    expect(refetch).not.toHaveBeenCalled();

    // Advance another 1,000ms -> reached slot 1,010 -> "Now" + 0 slots
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.getByText("Now")).toBeInTheDocument();
    expect(screen.getByText("0 slots")).toBeInTheDocument();

    // After REFRESH_TRIGGER_DELAY_MS (800ms), initial refetch fires without canceling slow fetches
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(refetch).toHaveBeenCalledWith({ cancelRefetch: false });

    // Retries fire every REFRESH_RETRY_DELAY_MS (2,000ms) up to MAX_SLOT_REFRESH_RETRIES (3)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(refetch).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(refetch).toHaveBeenCalledTimes(4);

    // After hitting MAX_SLOT_REFRESH_RETRIES, polling stops firing 2s retries
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(refetch).toHaveBeenCalledTimes(4);
  });

  it("does not trigger post-slot retries while validator query is in error state", async () => {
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

  it("shows TBD when there are no upcoming leader slots in the current epoch", () => {
    mockUseQuery.mockReturnValue({
      data: {
        totalStake: 50_000,
        apy: 6.5,
        currentSlot: 1_000,
        slotDurationMs: 200,
        upcomingLeaderSlots: [],
      },
      status: "success",
      fetchStatus: "idle",
      refetch: vi.fn(),
    });

    renderNetworkStats();
    expect(screen.getAllByText("TBD").length).toBeGreaterThanOrEqual(1);
  });
});
