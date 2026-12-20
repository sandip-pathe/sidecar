import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import process from "node:process";

const cliEntrypoint = "dist/src/cli.js";

if (!existsSync(cliEntrypoint)) {
  process.stderr.write(`Build output missing: ${cliEntrypoint}\n`);
  process.exit(1);
}

mkdirSync("dist", { recursive: true });
writeFileSync(
  "dist/cli.js",
  '#!/usr/bin/env node\nimport "./src/cli.js";\n',
  "utf8",
);
