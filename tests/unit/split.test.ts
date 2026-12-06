import { describe, expect, it } from "vitest";
import { shareOf } from "@/lib/split";

describe("shareOf", () => {
  const all = (t: number, n: number) => Array.from({ length: n }, (_, i) => shareOf(t, n, i));
  it("adds back up exactly", () => {
    for (const [t, n] of [[10000, 3], [10000, 7], [1, 4], [99999, 11], [-10000, 3], [0, 5]]) {
      expect(all(t, n).reduce((a, b) => a + b, 0)).toBe(t);
    }
  });
  it("differs by at most a cent", () => {
    const s = all(10000, 7);
    expect(Math.max(...s) - Math.min(...s)).toBeLessThanOrEqual(1);
  });
});
