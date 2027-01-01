import { describe, expect, it } from "vitest";
import { formatSlotDurationEstimate } from "@/utils/format";

describe("format utilities", () => {
  it("formats slot duration estimate boundaries and rounding", () => {
    expect(formatSlotDurationEstimate(0)).toBe("Now");
    expect(formatSlotDurationEstimate(-500)).toBe("Now");
    expect(formatSlotDurationEstimate(Number.NaN)).toBe("Now");
    expect(formatSlotDurationEstimate(200)).toBe("< 1s");
    expect(formatSlotDurationEstimate(999)).toBe("< 1s");
    expect(formatSlotDurationEstimate(1_000)).toBe("~1s");
    expect(formatSlotDurationEstimate(42_400)).toBe("~42s");
    expect(formatSlotDurationEstimate(59_600)).toBe("~1m");
    expect(formatSlotDurationEstimate(120_000)).toBe("~2m");
    expect(formatSlotDurationEstimate(134_000)).toBe("~2m 14s");
    expect(formatSlotDurationEstimate(3_600_000)).toBe("~1h");
    expect(formatSlotDurationEstimate(4_320_000)).toBe("~1h 12m");
  });
});
