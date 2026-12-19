import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

export function getBenchmarkTools(): {
  tsxLoaderUrl: string;
  tsc: string;
  eslint: string;
  fixtureEslintConfig: string;
} {
  const tsxLoaderUrl = pathToFileURL(require.resolve("tsx")).href;
  const tsc = require.resolve("typescript/bin/tsc");
  const eslintPackagePath = require.resolve("eslint/package.json");
  const eslint = join(dirname(eslintPackagePath), "bin", "eslint.js");
  const fixtureEslintConfig = join(
    process.cwd(),
    "benchmarks",
    "bench",
    "fixture-eslint.config.mjs",
  );

  return { tsxLoaderUrl, tsc, eslint, fixtureEslintConfig };
}

export function buildFixtureCommands(): {
  typecheck: string;
  lint: string;
  test: string;
  regression: string;
  emptyCatchCheck: string;
  typeErrorCheck: string;
  unusedVarCheck: string;
} {
  const { tsxLoaderUrl, tsc, eslint, fixtureEslintConfig } =
    getBenchmarkTools();

  return {
    typecheck: `node "${tsc}" -p tsconfig.json --noEmit`,
    lint: `node "${eslint}" --config "${fixtureEslintConfig}" .`,
    test: `node --import "${tsxLoaderUrl}" scripts/test.ts`,
    regression: `node --import "${tsxLoaderUrl}" scripts/regression.ts`,
    emptyCatchCheck: `node --import "${tsxLoaderUrl}" checks/check-empty-catch.ts`,
    typeErrorCheck:
      `node "${tsc}" --noEmit --strict --target ES2022 --module NodeNext --moduleResolution NodeNext src/type-error.ts`,
    unusedVarCheck: `node "${eslint}" --config "${fixtureEslintConfig}" src/unused-var.ts`,
  };
}
