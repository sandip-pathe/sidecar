import { parseJsonSafe } from "../src/empty-catch.ts";

const invalid = parseJsonSafe("not-json");

if (invalid !== null) {
  console.error("expected null for invalid JSON");
  process.exit(1);
}

const valid = parseJsonSafe('{"ok":true}');

if (valid === null || typeof valid !== "object") {
  console.error("expected parsed JSON object");
  process.exit(1);
}

console.log("empty catch behavior passed");
