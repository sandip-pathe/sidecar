import { formatName } from "../src/unused-var.ts";
import { summarizeRecord } from "../src/refactor-target.ts";

if (formatName("  ada  ") !== "ada") {
  console.error("regression failed: formatName");
  process.exit(1);
}

if (summarizeRecord({ name: "x", count: 2 }) !== "x:2") {
  console.error("regression failed: summarizeRecord");
  process.exit(1);
}

console.log("regression checks passed");
