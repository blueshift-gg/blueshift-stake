import { describe, expect, it, vi } from "vitest";
import type { Connection } from "@solana/web3.js";
import {
  calculateSlotDurationMs,
  MAX_VALID_SLOT_DURATION_MS,
  MIN_VALID_SLOT_DURATION_MS,
  ValidatorService,
} from "@/server/services/validatorService";
import { DEFAULT_SLOT_DURATION_MS } from "@/utils/slotEstimator";
import {
  TEST_OTHER_STAKER,
  TEST_OTHER_VOTER,
  TEST_STAKER,
  TEST_VOTER,
} from "@/server/utils/__tests__/fixtures";

const IDENTITY_A = TEST_STAKER.toBase58();
const IDENTITY_B = TEST_OTHER_STAKER.toBase58();
const VOTE_KEY = TEST_VOTER.toBase58();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    getEpochInfo: vi.fn(async () => ({
      epoch: 1065n,
      slotIndex: 10n,
      slotsInEpoch: 432_000n,
      absoluteSlot: 460_000_010n,
    })),
    getRecentPerformanceSamples: vi.fn(async () => [
      { numSlots: 300n, samplePeriodSecs: 60 },
    ]),
    getLeaderSchedule: vi.fn(async () => ({})),
    getVoteAccounts: vi.fn(async () => ({ current: [], delinquent: [] })),
    ...overrides,
  } as unknown as Connection;
}

describe("calculateSlotDurationMs", () => {
  it("computes weighted average across multiple samples", () => {
    expect(
      calculateSlotDurationMs([
        { numSlots: 286n, samplePeriodSecs: 60 },
        { numSlots: 285n, samplePeriodSecs: 60 },
      ])
    ).toBe(210.2);
  });

  it("ignores malformed/zero samples and falls back to default 200ms when none are valid", () => {
    expect(calculateSlotDurationMs([])).toBe(DEFAULT_SLOT_DURATION_MS);
    expect(
      calculateSlotDurationMs([
        { numSlots: 0n, samplePeriodSecs: 60 },
        { numSlots: 300n, samplePeriodSecs: 0 },
        { numSlots: 300n, samplePeriodSecs: Number.NaN },
      ])
    ).toBe(DEFAULT_SLOT_DURATION_MS);
    expect(
      calculateSlotDurationMs([
        { numSlots: 0n, samplePeriodSecs: 60 },
        { numSlots: 300n, samplePeriodSecs: 60 },
      ])
    ).toBe(200);
  });

  it("clamps extreme values to [50, 1000]", () => {
    expect(calculateSlotDurationMs([{ numSlots: 10_000n, samplePeriodSecs: 10 }])).toBe(
      MIN_VALID_SLOT_DURATION_MS
    );
    expect(calculateSlotDurationMs([{ numSlots: 10n, samplePeriodSecs: 60 }])).toBe(
      MAX_VALID_SLOT_DURATION_MS
    );
  });
});

describe("ValidatorService", () => {
  it("compensates server latency, returns sorted future leader slots, and caches within 60s", async () => {
    let perfNow = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => perfNow);

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        jsonResponse({
          activated_stake: 123_456.78,
          total_apy: 7.42,
          identity: IDENTITY_A,
        })
      );

    const getEpochInfo = vi.fn(async () => ({
      epoch: 1065n,
      slotIndex: 100n,
      slotsInEpoch: 432_000n,
      absoluteSlot: 460_000_100n,
    }));
    const getRecentPerformanceSamples = vi.fn(async () => [
      { numSlots: 286n, samplePeriodSecs: 60 },
    ]);
    const getLeaderSchedule = vi.fn(async () => {
      // Simulate 450ms post-epochInfo latency (~2 slots at 209.8ms)
      perfNow = 1_450;
      return { [IDENTITY_A]: [98n, 101n, 102n, 200n, 150n] };
    });

    const service = new ValidatorService(
      makeConnection({
        getEpochInfo: getEpochInfo as unknown as Connection["getEpochInfo"],
        getRecentPerformanceSamples:
          getRecentPerformanceSamples as unknown as Connection["getRecentPerformanceSamples"],
        getLeaderSchedule:
          getLeaderSchedule as unknown as Connection["getLeaderSchedule"],
      }),
      TEST_VOTER
    );

    const first = await service.getOurValidatorInfo();
    expect(first).toEqual({
      totalStake: 123_456.78,
      apy: 7.42,
      slotDurationMs: 209.8,
      currentSlot: 460_000_102,
      upcomingLeaderSlots: [460_000_150, 460_000_200],
    });
    expect(getEpochInfo).toHaveBeenCalledWith("processed");
    expect(getLeaderSchedule).toHaveBeenCalledWith(460_000_100n, {
      commitment: "processed",
      identity: IDENTITY_A,
    });

    perfNow = 20_000;
    const second = await service.getOurValidatorInfo();
    expect(second.slotDurationMs).toBe(209.8);
    expect(getRecentPerformanceSamples).toHaveBeenCalledTimes(1);
    expect(getLeaderSchedule).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("invalidates leader schedule on identity rotation and epoch change", async () => {
    let perfNow = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => perfNow);

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse({ activated_stake: 100, total_apy: 5, identity: IDENTITY_A })
      )
      .mockResolvedValueOnce(
        jsonResponse({ activated_stake: 100, total_apy: 5, identity: IDENTITY_B })
      )
      .mockResolvedValueOnce(
        jsonResponse({ activated_stake: 100, total_apy: 5, identity: IDENTITY_B })
      );

    const getEpochInfo = vi
      .fn()
      .mockResolvedValueOnce({
        epoch: 1065n,
        slotIndex: 10n,
        slotsInEpoch: 432_000n,
        absoluteSlot: 460_000_010n,
      })
      .mockResolvedValueOnce({
        epoch: 1065n,
        slotIndex: 20n,
        slotsInEpoch: 432_000n,
        absoluteSlot: 460_000_020n,
      })
      .mockResolvedValueOnce({
        epoch: 1066n,
        slotIndex: 5n,
        slotsInEpoch: 432_000n,
        absoluteSlot: 460_432_005n,
      });

    const getLeaderSchedule = vi
      .fn()
      .mockResolvedValueOnce({ [IDENTITY_A]: [50n] })
      .mockResolvedValueOnce({ [IDENTITY_B]: [80n] })
      .mockResolvedValueOnce({ [IDENTITY_B]: [12n] });

    const service = new ValidatorService(
      makeConnection({
        getEpochInfo: getEpochInfo as unknown as Connection["getEpochInfo"],
        getLeaderSchedule:
          getLeaderSchedule as unknown as Connection["getLeaderSchedule"],
      }),
      TEST_VOTER
    );

    expect((await service.getOurValidatorInfo()).upcomingLeaderSlots).toEqual([
      460_000_050,
    ]);

    perfNow = 65_000;
    expect((await service.getOurValidatorInfo()).upcomingLeaderSlots).toEqual([
      460_000_080,
    ]);
    expect(getLeaderSchedule).toHaveBeenNthCalledWith(2, 460_000_020n, {
      commitment: "processed",
      identity: IDENTITY_B,
    });

    perfNow = 130_000;
    expect((await service.getOurValidatorInfo()).upcomingLeaderSlots).toEqual([
      460_432_012,
    ]);
    expect(getLeaderSchedule).toHaveBeenNthCalledWith(3, 460_432_005n, {
      commitment: "processed",
      identity: IDENTITY_B,
    });
  });

  it("skips retries on HTTP 429 and preserves stale StakeWiz data during 15s backoff", async () => {
    let perfNow = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => perfNow);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse({ activated_stake: 50_000, total_apy: 6.25, identity: IDENTITY_A })
      )
      .mockResolvedValue(new Response("rate limited", { status: 429 }));

    const service = new ValidatorService(makeConnection(), TEST_VOTER);
    expect((await service.getOurValidatorInfo()).apy).toBe(6.25);

    perfNow = 65_000;
    const stale = await service.getOurValidatorInfo();
    expect(stale.apy).toBe(6.25);
    expect(stale.totalStake).toBe(50_000);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    perfNow = 70_000;
    expect((await service.getOurValidatorInfo()).apy).toBe(6.25);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("rejects empty 200 {} StakeWiz payload, falls back to filtered getVoteAccounts, and respects 15s backoff", async () => {
    let perfNow = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => perfNow);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(jsonResponse({}));

    const getVoteAccounts = vi.fn(async () => ({
      current: [
        {
          votePubkey: TEST_OTHER_VOTER.toBase58(),
          nodePubkey: IDENTITY_B,
          activatedStake: 999_000_000_000n,
        },
        {
          votePubkey: VOTE_KEY,
          nodePubkey: IDENTITY_A,
          activatedStake: 12_000_000_000_000n,
        },
      ],
      delinquent: [],
    }));
    const service = new ValidatorService(
      makeConnection({
        getVoteAccounts:
          getVoteAccounts as unknown as Connection["getVoteAccounts"],
        getLeaderSchedule: vi.fn(async () => ({
          [IDENTITY_A]: [150n, 110n, 130n],
        })) as unknown as Connection["getLeaderSchedule"],
      }),
      TEST_VOTER
    );

    const fallback = await service.getOurValidatorInfo();
    expect(fallback.totalStake).toBe(12_000);
    expect(fallback.upcomingLeaderSlots).toEqual([
      460_000_110, 460_000_130, 460_000_150,
    ]);
    expect(getVoteAccounts).toHaveBeenCalledWith({
      commitment: "finalized",
      votePubkey: VOTE_KEY,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    perfNow = 5_000;
    await service.getOurValidatorInfo();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("retries HTTP 408 and coalesces concurrent cold-start calls", async () => {
    vi.useFakeTimers();
    try {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("timeout", { status: 408 }))
        .mockResolvedValueOnce(
          jsonResponse({ activated_stake: 42_000, total_apy: 5.5, identity: IDENTITY_A })
        );
      const getRecentPerformanceSamples = vi.fn(async () => [
        { numSlots: 300n, samplePeriodSecs: 60 },
      ]);

      const service = new ValidatorService(
        makeConnection({
          getRecentPerformanceSamples:
            getRecentPerformanceSamples as unknown as Connection["getRecentPerformanceSamples"],
          getLeaderSchedule: vi.fn(async () => ({
            [IDENTITY_A]: [20n],
          })) as unknown as Connection["getLeaderSchedule"],
        }),
        TEST_VOTER
      );

      const p1 = service.getOurValidatorInfo();
      const p2 = service.getOurValidatorInfo();
      await vi.runAllTimersAsync();
      const [r1, r2] = await Promise.all([p1, p2]);

      expect(r1.totalStake).toBe(42_000);
      expect(r2.totalStake).toBe(42_000);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(getRecentPerformanceSamples).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("propagates getEpochInfo failures instead of returning zeroed stats", async () => {
    const service = new ValidatorService(
      makeConnection({
        getEpochInfo: vi.fn(async () => {
          throw new Error("RPC unavailable");
        }) as unknown as Connection["getEpochInfo"],
      }),
      TEST_VOTER
    );

    await expect(service.getOurValidatorInfo()).rejects.toThrow("RPC unavailable");
  });
});
