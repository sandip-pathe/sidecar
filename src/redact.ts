const REDACTION_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bfw_[A-Za-z0-9_-]+/gi, replacement: "[REDACTED]" },
  { pattern: /\bsk-[A-Za-z0-9_-]+/gi, replacement: "[REDACTED]" },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, replacement: "Bearer [REDACTED]" },
];

export function redactSecrets(input: string): string {
  let output = input;

  for (const { pattern, replacement } of REDACTION_PATTERNS) {
    output = output.replace(pattern, replacement);
  }

  return output;
}

export function redactValue<T>(value: T): T {
  if (typeof value === "string") {
    return redactSecrets(value) as T;
  }

  if (Array.isArray(value)) {
    return value.map((item: unknown) => redactValue(item)) as T;
  }

  if (value !== null && typeof value === "object") {
    const prototype = Object.getPrototypeOf(value) as unknown;

    if (prototype !== Object.prototype && prototype !== null) {
      return value;
    }

    const output: Record<string, unknown> = {};

    for (const [key, entryValue] of Object.entries(value)) {
      output[key] = redactValue(entryValue);
    }

    return output as T;
  }

  return value;
}
