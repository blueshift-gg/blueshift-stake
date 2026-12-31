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
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const originalAdvance = vi.advanceTimersByTime.bind(vi);
    vi.spyOn(vi, "advanceTimersByTime").mockImplementation((ms) => {
      now += ms;
      return originalAdvance(ms);
    });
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

  it("ticks down dynamically at slotDurationMs and triggers refetch on reaching scheduled slot", async () => {
    const refetch = vi.fn().mockResolvedValue(undefined);
    let currentTime = 0;
    vi.spyOn(performance, "now").mockImplementation(() => currentTime);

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
      currentTime = 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.getByText("~1s")).toBeInTheDocument();
    expect(screen.getByText("5 slots")).toBeInTheDocument();
    expect(refetch).not.toHaveBeenCalled();

    // Advance another 1,000ms -> reached slot 1,010 -> "Now" + 0 slots
    await act(async () => {
      currentTime = 2_000;
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.getByText("Now")).toBeInTheDocument();
    expect(screen.getByText("0 slots")).toBeInTheDocument();

    // After REFRESH_TRIGGER_DELAY_MS (800ms), refetch fires
    await act(async () => {
      currentTime = 2_800;
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(refetch).toHaveBeenCalledTimes(1);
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
