import { describe, expect, it } from "vitest";
import { compareStrings } from "../src/compare.js";

describe("compareStrings", () => {
  it("orders strings by UTF-16 code unit", () => {
    expect(compareStrings("a", "b")).toBe(-1);
    expect(compareStrings("b", "a")).toBe(1);
    expect(compareStrings("a", "a")).toBe(0);
  });

  it("matches the default Array.prototype.sort ordering", () => {
    expect(["b", "a", "A"].sort(compareStrings)).toEqual(["A", "a", "b"]);
  });
});
