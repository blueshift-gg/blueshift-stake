import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Keypair, type Connection } from "@solana/web3.js";
import {
  calculateSlotDurationMs,
  DEFAULT_POST_ALPENGLOW_SLOT_DURATION_MS,
  MAX_VALID_SLOT_DURATION_MS,
  MIN_VALID_SLOT_DURATION_MS,
  ValidatorService,
} from "@/server/services/validatorService";

describe("calculateSlotDurationMs", () => {
  it("computes ~200ms post-Alpenglow slot duration across samples", () => {
    const duration = calculateSlotDurationMs([
      { numSlots: 286n, samplePeriodSecs: 60 },
      { numSlots: 285n, samplePeriodSecs: 60 },
    ]);
    // 120,000 / 571 = 210.157... -> rounded to 210.2
    expect(duration).toBe(210.2);
  });

  it("computes ~400ms pre-Alpenglow slot duration accurately", () => {
    expect(
      calculateSlotDurationMs([{ numSlots: 150, samplePeriodSecs: 60 }])
    ).toBe(400);
  });

  it("skips malformed/zero samples and falls back to 200ms when empty", () => {
    expect(calculateSlotDurationMs([])).toBe(
      DEFAULT_POST_ALPENGLOW_SLOT_DURATION_MS
    );
    expect(
      calculateSlotDurationMs([
        { numSlots: 0n, samplePeriodSecs: 60 },
        { numSlots: 300n, samplePeriodSecs: 0 },
        { numSlots: 300n, samplePeriodSecs: Number.NaN },
      ])
    ).toBe(DEFAULT_POST_ALPENGLOW_SLOT_DURATION_MS);

    expect(
      calculateSlotDurationMs([
        { numSlots: 0n, samplePeriodSecs: 60 },
        { numSlots: 300n, samplePeriodSecs: 60 },
      ])
    ).toBe(200);
  });

  it("clamps extreme values to [50, 1000]", () => {
    expect(
      calculateSlotDurationMs([{ numSlots: 10_000n, samplePeriodSecs: 10 }])
    ).toBe(MIN_VALID_SLOT_DURATION_MS);
    expect(
      calculateSlotDurationMs([{ numSlots: 10n, samplePeriodSecs: 60 }])
    ).toBe(MAX_VALID_SLOT_DURATION_MS);
  });
});

describe("ValidatorService", () => {
  let votePubkey: Keypair;
  let identityPubkey: Keypair;

  beforeAll(async () => {
    votePubkey = await Keypair.generate();
    identityPubkey = await Keypair.generate();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fetches stats via v3 RPCs, caches slotDurationMs, StakeWiz, and (epoch, identity) leaderSchedule, and compensates server latency", async () => {
    let perfNow = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => perfNow);

    const mockFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          activated_stake: 123_456.78,
          total_apy: 7.42,
          identity: identityPubkey.publicKey.toBase58(),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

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
      // Simulate 450ms post-epochInfo RPC latency (~2 slots at 209.8ms)
      perfNow = 1_450;
      return {
        [identityPubkey.publicKey.toBase58()]: [98n, 101n, 102n, 150n, 200n],
      };
    });

    const mockConnection = {
      getEpochInfo,
      getRecentPerformanceSamples,
      getLeaderSchedule,
      getVoteAccounts: vi.fn(),
    } as unknown as Connection;

    const service = new ValidatorService(mockConnection, votePubkey.publicKey);
    const first = await service.getOurValidatorInfo();

    expect(first.totalStake).toBe(123_456.78);
    expect(first.apy).toBe(7.42);
    expect(first.slotDurationMs).toBe(209.8);
    // 450ms / 209.8ms = floor(2.14) = 2 slots compensated
    expect(first.currentSlot).toBe(460_000_102);
    // Slot index 98, 101, 102 are <= compensated slot index 102; only 150 and 200 remain
    expect(first.upcomingLeaderSlots).toEqual([460_000_150, 460_000_200]);

    expect(getEpochInfo).toHaveBeenCalledWith("processed");
    expect(getRecentPerformanceSamples).toHaveBeenCalledTimes(1);
    expect(getLeaderSchedule).toHaveBeenCalledWith(460_000_100n, {
      commitment: "processed",
      identity: identityPubkey.publicKey.toBase58(),
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Second call within 60s reuses cached slotDurationMs, StakeWiz, and (epoch, identity) leaderSchedule
    perfNow = 20_000;
    const second = await service.getOurValidatorInfo();
    expect(second.slotDurationMs).toBe(209.8);
    expect(getRecentPerformanceSamples).toHaveBeenCalledTimes(1);
    expect(getLeaderSchedule).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("refetches leaderSchedule anchored to epochInfo.absoluteSlot on epoch change or identity rotation", async () => {
    const newIdentity = (await Keypair.generate()).publicKey.toBase58();
    const oldIdentity = identityPubkey.publicKey.toBase58();
    let perfNow = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => perfNow);

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ activated_stake: 100, total_apy: 5, identity: oldIdentity }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ activated_stake: 100, total_apy: 5, identity: newIdentity }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ activated_stake: 100, total_apy: 5, identity: newIdentity }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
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
      .mockResolvedValueOnce({ [oldIdentity]: [50n] })
      .mockResolvedValueOnce({ [newIdentity]: [80n] })
      .mockResolvedValueOnce({ [newIdentity]: [12n] });

    const mockConnection = {
      getEpochInfo,
      getRecentPerformanceSamples: vi.fn(async () => [
        { numSlots: 300n, samplePeriodSecs: 60 },
      ]),
      getLeaderSchedule,
      getVoteAccounts: vi.fn(),
    } as unknown as Connection;

    const service = new ValidatorService(mockConnection, votePubkey.publicKey);
    const first = await service.getOurValidatorInfo();
    expect(first.upcomingLeaderSlots).toEqual([460_000_050]);

    // Advance past 60s StakeWiz TTL with rotated identity in same epoch
    perfNow = 65_000;
    const rotated = await service.getOurValidatorInfo();
    expect(rotated.upcomingLeaderSlots).toEqual([460_000_080]);
    expect(getLeaderSchedule).toHaveBeenNthCalledWith(2, 460_000_020n, {
      commitment: "processed",
      identity: newIdentity,
    });

    // Advance past 60s TTL into next epoch with same identity
    perfNow = 130_000;
    const nextEpoch = await service.getOurValidatorInfo();
    expect(nextEpoch.upcomingLeaderSlots).toEqual([460_432_012]);
    expect(getLeaderSchedule).toHaveBeenNthCalledWith(3, 460_432_005n, {
      commitment: "processed",
      identity: newIdentity,
    });
  });

  it("falls back to filtered connection.getVoteAccounts without retrying HTTP 4xx StakeWiz responses", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("rate limited", { status: 429 }));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const mockConnection = {
      getEpochInfo: vi.fn(async () => ({
        epoch: 1065n,
        slotIndex: 10n,
        slotsInEpoch: 432_000n,
        absoluteSlot: 460_000_010n,
      })),
      getRecentPerformanceSamples: vi.fn(async () => [
        { numSlots: 300n, samplePeriodSecs: 60 },
      ]),
      getVoteAccounts: vi.fn(async () => ({
        current: [
          {
            votePubkey: votePubkey.publicKey.toBase58(),
            nodePubkey: identityPubkey.publicKey.toBase58(),
            activatedStake: 50_000_000_000_000n,
          },
        ],
        delinquent: [],
      })),
      getLeaderSchedule: vi.fn(async () => ({
        [identityPubkey.publicKey.toBase58()]: [40n, 41n],
      })),
    } as unknown as Connection;

    const service = new ValidatorService(mockConnection, votePubkey.publicKey);
    const result = await service.getOurValidatorInfo();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result.totalStake).toBe(50_000);
    expect(result.apy).toBe(0);
    expect(result.slotDurationMs).toBe(200);
    expect(result.currentSlot).toBe(460_000_010);
    expect(result.upcomingLeaderSlots).toEqual([460_000_040, 460_000_041]);
    expect(mockConnection.getVoteAccounts).toHaveBeenCalledWith({
      commitment: "finalized",
      votePubkey: votePubkey.publicKey.toBase58(),
    });
  });

  it("preserves stale StakeWiz data with 15s failure backoff and ignores empty 200 responses", async () => {
    let perfNow = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => perfNow);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            activated_stake: 50_000,
            total_apy: 6.25,
            identity: identityPubkey.publicKey.toBase58(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValue(new Response("down", { status: 429 }));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const mockConnection = {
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
      getVoteAccounts: vi.fn(),
    } as unknown as Connection;

    const service = new ValidatorService(mockConnection, votePubkey.publicKey);
    const initial = await service.getOurValidatorInfo();
    expect(initial.apy).toBe(6.25);
    expect(initial.upcomingLeaderSlots).toEqual([]);
    expect(mockConnection.getLeaderSchedule).toHaveBeenCalledTimes(1);

    // Expire 60s StakeWiz TTL -> 429 keeps stale APY/stake and caches empty {} leader schedule
    perfNow = 65_000;
    const stale = await service.getOurValidatorInfo();
    expect(stale.apy).toBe(6.25);
    expect(stale.totalStake).toBe(50_000);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(mockConnection.getLeaderSchedule).toHaveBeenCalledTimes(1);

    // Within 15s backoff window -> skips StakeWiz fetch completely
    perfNow = 70_000;
    const backedOff = await service.getOurValidatorInfo();
    expect(backedOff.apy).toBe(6.25);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Fresh service rejects empty 200 {} from caching and backs off for 15s
    fetchSpy.mockClear();
    fetchSpy.mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const fallbackConn = {
      getEpochInfo: vi.fn(async () => ({
        epoch: 1065n,
        slotIndex: 10n,
        slotsInEpoch: 432_000n,
        absoluteSlot: 460_000_010n,
      })),
      getRecentPerformanceSamples: vi.fn(async () => [
        { numSlots: 300n, samplePeriodSecs: 60 },
      ]),
      getVoteAccounts: vi.fn(async () => ({
        current: [
          {
            votePubkey: "WrongVoteAccount111111111111111111111111111",
            nodePubkey: "WrongNode1111111111111111111111111111111111",
            activatedStake: 999_000_000_000n,
          },
          {
            votePubkey: votePubkey.publicKey.toBase58(),
            nodePubkey: identityPubkey.publicKey.toBase58(),
            activatedStake: 12_000_000_000_000n,
          },
        ],
        delinquent: [],
      })),
      getLeaderSchedule: vi.fn(async () => ({
        [identityPubkey.publicKey.toBase58()]: [150n, 110n, 130n],
      })),
    } as unknown as Connection;

    const emptyService = new ValidatorService(fallbackConn, votePubkey.publicKey);
    const res = await emptyService.getOurValidatorInfo();
    expect(res.totalStake).toBe(12_000);
    expect(res.upcomingLeaderSlots).toEqual([
      460_000_110, 460_000_130, 460_000_150,
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await emptyService.getOurValidatorInfo();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("retries HTTP 408 and coalesces concurrent cold-start calls", async () => {
    vi.useFakeTimers();
    try {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("timeout", { status: 408 }))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              activated_stake: 42_000,
              total_apy: 5.5,
              identity: identityPubkey.publicKey.toBase58(),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      const getRecentPerformanceSamples = vi.fn(async () => [
        { numSlots: 300n, samplePeriodSecs: 60 },
      ]);
      const mockConnection = {
        getEpochInfo: vi.fn(async () => ({
          epoch: 1065n,
          slotIndex: 10n,
          slotsInEpoch: 432_000n,
          absoluteSlot: 460_000_010n,
        })),
        getRecentPerformanceSamples,
        getLeaderSchedule: vi.fn(async () => ({
          [identityPubkey.publicKey.toBase58()]: [20n],
        })),
        getVoteAccounts: vi.fn(),
      } as unknown as Connection;

      const service = new ValidatorService(mockConnection, votePubkey.publicKey);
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
});
