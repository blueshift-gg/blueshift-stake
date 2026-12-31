import { describe, expect, it, vi } from "vitest";
import { formatLamports, formatSlotDurationEstimate } from "@/utils/format";

describe("format utilities", () => {
  describe("formatLamports", () => {
    it("formats number and bigint lamports", () => {
      expect(formatLamports(1_500_000_000, 2)).toBe("1.50");
      expect(formatLamports(12_345_678_000_000_000n, 2)).toBe("12,345,678.00");
      expect(formatLamports(Number.NaN, 2)).toBe("0.00");
    });
  });

  describe("formatSlotDurationEstimate", () => {
    it("formats boundary states", () => {
      expect(formatSlotDurationEstimate(0)).toBe("Now");
      expect(formatSlotDurationEstimate(-500)).toBe("Now");
      expect(formatSlotDurationEstimate(Number.NaN)).toBe("Now");
      expect(formatSlotDurationEstimate(200)).toBe("< 1s");
      expect(formatSlotDurationEstimate(999)).toBe("< 1s");
    });

    it("formats seconds, minutes, and hours cleanly", () => {
      expect(formatSlotDurationEstimate(1_000)).toBe("~1s");
      expect(formatSlotDurationEstimate(42_400)).toBe("~42s");
      expect(formatSlotDurationEstimate(59_600)).toBe("~1m");
      expect(formatSlotDurationEstimate(120_000)).toBe("~2m");
      expect(formatSlotDurationEstimate(134_000)).toBe("~2m 14s");
      expect(formatSlotDurationEstimate(3_600_000)).toBe("~1h");
      expect(formatSlotDurationEstimate(4_320_000)).toBe("~1h 12m");
    });

    it("delegates to Intl.DurationFormat when available", () => {
      const formatSpy = vi.fn(() => "2m 14s");
      const MockDurationFormat = vi.fn(function () {
        return { format: formatSpy };
      });
      const intlWithDuration = Intl as typeof Intl & {
        DurationFormat?: unknown;
      };
      const original = intlWithDuration.DurationFormat;
      intlWithDuration.DurationFormat = MockDurationFormat;

      try {
        expect(formatSlotDurationEstimate(134_000)).toBe("~2m 14s");
        expect(MockDurationFormat).toHaveBeenCalledWith("en-US", {
          style: "narrow",
        });
        expect(formatSpy).toHaveBeenCalledWith({ minutes: 2, seconds: 14 });
      } finally {
        intlWithDuration.DurationFormat = original;
      }
    });
  });
});
