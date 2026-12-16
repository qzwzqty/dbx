import { describe, expect, it } from "vitest";
import { middleEllipsisKeepingTail, middleEllipsisToWidth } from "@/lib/tabs/middleEllipsisToWidth";

/** A deterministic stand-in for canvas text measurement: 1px per character. */
const measure = (text: string) => Array.from(text).length;

describe("middleEllipsisToWidth", () => {
  it("leaves text that already fits untouched", () => {
    expect(middleEllipsisToWidth("add_dimension", 20, measure)).toBe("add_dimension");
  });

  // Regression: a label whose width equals the available width is a fit, not an
  // overflow. Eliding it produced `HM…S` for `HMCS` and `A…A` for `AAA`.
  it("keeps text that fits exactly", () => {
    expect(middleEllipsisToWidth("HMCS", 4, measure)).toBe("HMCS");
    expect(middleEllipsisToWidth("AAA", 3, measure)).toBe("AAA");
    expect(middleEllipsisToWidth("A", 1, measure)).toBe("A");
  });

  it("keeps both ends and puts the ellipsis in the middle", () => {
    const result = middleEllipsisToWidth("add_process_continuous_aggregate_policy", 20, measure);
    expect(result.length).toBeLessThanOrEqual(20);
    expect(result).toContain("…");
    expect(result.startsWith("add_proce")).toBe(true);
    expect(result.endsWith("policy")).toBe(true);
  });

  it("keeps as much text as the width allows", () => {
    // 10 columns: one ellipsis + 9 characters, split 5/4.
    expect(middleEllipsisToWidth("abcdefghijklmnop", 10, measure)).toBe("abcde…mnop");
  });

  it("falls back to the ellipsis alone when nothing else fits", () => {
    expect(middleEllipsisToWidth("abcdefghij", 1, measure)).toBe("…");
  });

  it("does not widen an empty budget", () => {
    expect(middleEllipsisToWidth("abcdefghij", 0, measure)).toBe("abcdefghij");
  });
});

describe("middleEllipsisKeepingTail", () => {
  it("elides the object name but keeps the (DDL) marker", () => {
    const result = middleEllipsisKeepingTail("add_process_continuous_aggregate_policy (DDL)", 24, measure);
    expect(result.length).toBeLessThanOrEqual(24);
    expect(result.endsWith(" (DDL)")).toBe(true);
    expect(result).toContain("…");
  });

  it("leaves a title without the marker to the plain middle ellipsis", () => {
    expect(middleEllipsisKeepingTail("add_dimension", 40, measure)).toBe("add_dimension");
  });
});
