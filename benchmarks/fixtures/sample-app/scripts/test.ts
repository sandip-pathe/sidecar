import { runEdgeCaseTests } from "../tests/edge-case.checks.ts";

const failures = runEdgeCaseTests();

if (failures.length > 0) {
  for (const failure of failures) {
    console.log(`FAIL ${failure}`);
  }

  process.exit(1);
}

console.log("fixture tests passed");
