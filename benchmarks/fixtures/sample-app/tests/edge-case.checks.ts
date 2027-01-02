import { divide } from "../src/edge-case.ts";

export function runEdgeCaseTests(): string[] {
  const failures: string[] = [];
  const id = "tests/edge-case.checks.ts > divide handles zero divisor";

  try {
    if (divide(10, 0) !== null) {
      failures.push(id);
    }
  } catch (error) {
    void error;
    failures.push(id);
  }

  return failures;
}
