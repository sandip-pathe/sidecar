import { describe, expect, it } from "vitest";
import { redactValue } from "../src/redact.js";

class CustomBox {
  secret = "fw_box_secret";
}

describe("redactValue", () => {
  it("redacts secrets in strings and nested structures", () => {
    expect(redactValue("token fw_abc123")).toBe("token [REDACTED]");
    expect(redactValue(["sk-xyz", "Bearer token123"])).toEqual([
      "[REDACTED]",
      "Bearer [REDACTED]",
    ]);
    expect(
      redactValue({
        prompt: "key fw_abc123",
        nested: { header: "Authorization: Bearer token123" },
      }),
    ).toEqual({
      prompt: "key [REDACTED]",
      nested: { header: "Authorization: Bearer [REDACTED]" },
    });
  });

  it("keeps primitives, null-prototype objects, and class instances intact", () => {
    expect(redactValue(42)).toBe(42);
    expect(redactValue(true)).toBe(true);
    expect(redactValue(null)).toBeNull();
    expect(redactValue(undefined)).toBeUndefined();

    const bare = Object.assign(Object.create(null) as Record<string, unknown>, {
      token: "fw_bare_secret",
    });
    expect(redactValue(bare)).toEqual({ token: "[REDACTED]" });

    const box = new CustomBox();
    expect(redactValue(box)).toBe(box);
    expect(redactValue(box).secret).toBe("fw_box_secret");
  });
});
