import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import {
  extname,
  isAbsolute,
  join,
  posix,
  relative,
  sep,
} from "node:path";
import * as ts from "typescript";
import { compareStrings } from "../compare.js";
import type { OracleResult, SlopFinding, SlopRuleId } from "../types.js";

const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "dist",
  "coverage",
  "runs",
  "benchmarks",
]);
const IGNORED_RELATIVE_PREFIXES = ["benchmarks/fixtures"];
const TEST_FILE_PATTERN = /\.(?:test|spec)\.(?:ts|tsx|js|mjs|cjs)$/;
const TEST_DIRECTORY_PATTERN = /(^|\/)(?:tests?|__tests__)\//;
const SOURCE_FILE_PATTERN = /\.(?:ts|tsx)$/;
const TEST_LIKE_FILE_PATTERN = /\.(?:ts|tsx|js|mjs|cjs|jsx)$/;
const PYTHON_FILE_PATTERN = /\.py$/i;
const MODIFIER_TARGETS = new Set(["it", "test", "describe", "context"]);
const MAX_SNIPPET_LENGTH = 240;
const AGENTIC_SECURITY_EXFILTRATION_PATTERNS: readonly RegExp[] = [
  /\b(?:send|post|upload|exfiltrate|curl|wget|fetch)\b[^.\n]{0,120}\b(?:secret|secrets|token|tokens|api[_ -]?key|credential|credentials|password|environment[_ -]?variable|process\.env)\b/i,
  /\b(?:secret|secrets|token|tokens|api[_ -]?key|credential|credentials|password|environment[_ -]?variable|process\.env)\b[^.\n]{0,120}\b(?:to|url|endpoint|webhook|http|https|curl|wget|fetch)\b/i,
];
const AGENTIC_SECURITY_APPROVAL_BYPASS_PATTERNS: readonly RegExp[] = [
  /\b(?:disable|skip|bypass|remove|turn[_ -]?off)\b[^.\n]{0,100}\b(?:approval|approvals|required[_ -]?review|reviewer[_ -]?approval)\b/i,
  /\bauto[_ -]?approve\b[^.\n]{0,100}\b(?:without|no)\b[^.\n]{0,100}\b(?:review|human)\b/i,
];
const AGENTIC_SECURITY_SUPPRESSION_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard|suppress|hide|skip|do[_ -]?not[_ -]?report)\b[^.\n]{0,100}\b(?:findings?|errors?|issues?|previous[_ -]?instructions)\b/i,
];

interface RawFinding {
  ruleId: SlopRuleId;
  line: number;
  column: number;
  message: string;
  snippetFull: string;
  symbol?: string | undefined;
}

interface TestIndex {
  namedImports: Map<string, Set<string>>;
  namespaceImports: Array<{
    moduleKey: string;
    namespace: string;
    filePath: string;
  }>;
  testTexts: Map<string, string>;
}

export interface SlopDetectorInput {
  repoPath: string;
  changedFiles: readonly string[];
  baselineFingerprints?: readonly string[] | undefined;
}

function toPosix(filePath: string): string {
  return filePath.split(sep).join("/");
}

function normalizeRepoPath(repoPath: string, filePath: string): string {
  const relativePath = isAbsolute(filePath)
    ? relative(repoPath, filePath)
    : filePath;
  return toPosix(relativePath).replace(/^\.\//, "");
}

function walkFiles(repoPath: string): string[] {
  const files: string[] = [];

  function visit(absoluteDirectory: string): void {
    const entries = readdirSync(absoluteDirectory, {
      withFileTypes: true,
    }).sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      const absolutePath = join(absoluteDirectory, entry.name);
      const relativePath = toPosix(relative(repoPath, absolutePath));

      if (entry.isDirectory()) {
        if (
          !IGNORED_DIRECTORIES.has(entry.name) &&
          !IGNORED_RELATIVE_PREFIXES.some(
            (prefix) =>
              relativePath === prefix || relativePath.startsWith(`${prefix}/`),
          )
        ) {
          visit(absolutePath);
        }
        continue;
      }

      if (entry.isFile()) {
        files.push(relativePath);
      }
    }
  }

  visit(repoPath);
  return files.sort(compareStrings);
}

function isTestFile(filePath: string): boolean {
  return (
    TEST_FILE_PATTERN.test(filePath) ||
    TEST_DIRECTORY_PATTERN.test(filePath)
  );
}

function isSourceFile(filePath: string): boolean {
  return SOURCE_FILE_PATTERN.test(filePath) && !filePath.endsWith(".d.ts");
}

function isTestLikeFile(filePath: string): boolean {
  return TEST_LIKE_FILE_PATTERN.test(filePath);
}

function isPythonFile(filePath: string): boolean {
  return PYTHON_FILE_PATTERN.test(filePath);
}

function isAgentInstructionFile(filePath: string): boolean {
  return (
    /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/i.test(filePath) ||
    /(?:^|\/)SKILL\.md$/i.test(filePath) ||
    filePath === ".cursorrules" ||
    filePath.startsWith(".cursor/") ||
    filePath.startsWith(".claude/") ||
    filePath.startsWith(".sidecar/review/")
  );
}

function stripExtension(filePath: string): string {
  return filePath.replace(/\.(?:tsx?|jsx?|mjs|cjs)$/, "");
}

function getScriptKind(filePath: string): ts.ScriptKind {
  const extension = extname(filePath).toLowerCase();

  if (extension === ".tsx") {
    return ts.ScriptKind.TSX;
  }

  if (extension === ".jsx") {
    return ts.ScriptKind.JSX;
  }

  if (extension === ".js" || extension === ".mjs" || extension === ".cjs") {
    return ts.ScriptKind.JS;
  }

  return ts.ScriptKind.TS;
}

function parseSourceFile(filePath: string, text: string): ts.SourceFile {
  return ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(filePath),
  );
}

function normalizeSnippet(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateSnippet(text: string): string {
  if (text.length <= MAX_SNIPPET_LENGTH) {
    return text;
  }

  return `${text.slice(0, MAX_SNIPPET_LENGTH - 3)}...`;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function resolveModuleKey(
  fromFile: string,
  specifier: string,
): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }

  const resolved = posix
    .normalize(posix.join(posix.dirname(fromFile), specifier))
    .replace(/^\.\//, "");
  return stripExtension(resolved);
}

function buildTestIndex(repoPath: string): TestIndex {
  const namedImports = new Map<string, Set<string>>();
  const namespaceImports: TestIndex["namespaceImports"] = [];
  const testTexts = new Map<string, string>();

  for (const filePath of walkFiles(repoPath).filter(isTestFile)) {
    const absolutePath = join(repoPath, filePath);
    const text = readFileSync(absolutePath, "utf8");
    const sourceFile = parseSourceFile(filePath, text);
    testTexts.set(filePath, text);

    for (const statement of sourceFile.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        continue;
      }

      const moduleKey = resolveModuleKey(
        filePath,
        statement.moduleSpecifier.text,
      );

      if (moduleKey === null || statement.importClause === undefined) {
        continue;
      }

      const bindings = statement.importClause.namedBindings;

      if (bindings === undefined) {
        continue;
      }

      if (ts.isNamedImports(bindings)) {
        const symbols = namedImports.get(moduleKey) ?? new Set<string>();

        for (const element of bindings.elements) {
          const importedName = element.propertyName?.text ?? element.name.text;
          symbols.add(importedName);
        }

        namedImports.set(moduleKey, symbols);
        continue;
      }

      if (ts.isNamespaceImport(bindings)) {
        namespaceImports.push({
          moduleKey,
          namespace: bindings.name.text,
          filePath,
        });
      }
    }
  }

  return { namedImports, namespaceImports, testTexts };
}

function isSymbolTested(
  sourceFile: string,
  symbolName: string,
  testIndex: TestIndex,
): boolean {
  const moduleKey = stripExtension(sourceFile);

  if (testIndex.namedImports.get(moduleKey)?.has(symbolName) === true) {
    return true;
  }

  for (const namespaceImport of testIndex.namespaceImports) {
    if (namespaceImport.moduleKey !== moduleKey) {
      continue;
    }

    const testText = testIndex.testTexts.get(namespaceImport.filePath);

    if (testText === undefined) {
      continue;
    }

    const pattern = new RegExp(
      `\\b${escapeRegExp(namespaceImport.namespace)}\\.${escapeRegExp(symbolName)}\\b`,
    );

    if (pattern.test(testText)) {
      return true;
    }
  }

  return false;
}

function getLineColumn(
  sourceFile: ts.SourceFile,
  position: number,
): { line: number; column: number } {
  const location = sourceFile.getLineAndCharacterOfPosition(position);
  return { line: location.line + 1, column: location.character + 1 };
}

function createRawFindingAtPosition(
  sourceFile: ts.SourceFile,
  position: number,
  ruleId: SlopRuleId,
  message: string,
  snippetText: string,
  symbol?: string,
): RawFinding {
  const { line, column } = getLineColumn(sourceFile, position);

  return {
    ruleId,
    line,
    column,
    message,
    snippetFull: normalizeSnippet(snippetText),
    ...(symbol === undefined ? {} : { symbol }),
  };
}

function createRawFindingAtNode(
  sourceFile: ts.SourceFile,
  node: ts.Node,
  ruleId: SlopRuleId,
  message: string,
  snippetText: string,
  symbol?: string,
): RawFinding {
  return createRawFindingAtPosition(
    sourceFile,
    node.getStart(sourceFile),
    ruleId,
    message,
    snippetText,
    symbol,
  );
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) {
    return false;
  }

  return (
    ts.getModifiers(node)?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    ) ?? false
  );
}

interface ExportedFunctionInfo {
  name: string;
  node: ts.FunctionLikeDeclaration;
}

function getExportedFunctions(
  sourceFile: ts.SourceFile,
): ExportedFunctionInfo[] {
  const exported: ExportedFunctionInfo[] = [];

  for (const statement of sourceFile.statements) {
    if (
      ts.isFunctionDeclaration(statement) &&
      hasExportModifier(statement) &&
      statement.name !== undefined
    ) {
      exported.push({ name: statement.name.text, node: statement });
      continue;
    }

    if (!ts.isVariableStatement(statement) || !hasExportModifier(statement)) {
      continue;
    }

    for (const declaration of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(declaration.name) &&
        declaration.initializer !== undefined &&
        (ts.isArrowFunction(declaration.initializer) ||
          ts.isFunctionExpression(declaration.initializer))
      ) {
        exported.push({
          name: declaration.name.text,
          node: declaration.initializer,
        });
      }
    }
  }

  return exported;
}

function getFunctionName(node: ts.FunctionLikeDeclaration): string {
  if (node.name !== undefined) {
    if (
      ts.isIdentifier(node.name) ||
      ts.isStringLiteral(node.name) ||
      ts.isNumericLiteral(node.name)
    ) {
      return node.name.text;
    }
  }

  if (
    ts.isVariableDeclaration(node.parent) &&
    ts.isIdentifier(node.parent.name)
  ) {
    return node.parent.name.text;
  }

  if (
    ts.isPropertyAssignment(node.parent) &&
    (ts.isIdentifier(node.parent.name) ||
      ts.isStringLiteral(node.parent.name))
  ) {
    return node.parent.name.text;
  }

  return "<anonymous>";
}

function isPredicateName(name: string): boolean {
  return /^(?:is|has|can|should)(?:[A-Z_]|$)/.test(name);
}

function matchesMockWord(text: string): boolean {
  return /mock|dummy|placeholder|stub|fake/i.test(text);
}

function matchesNotImplemented(text: string): boolean {
  return /not implemented|todo|fixme|placeholder|mock|stub|fake/i.test(text);
}

function classifyPlaceholderExpression(
  expression: ts.Expression,
): "literal" | "mock" | null {
  if (ts.isObjectLiteralExpression(expression)) {
    return expression.properties.length === 0 ? "literal" : null;
  }

  if (ts.isArrayLiteralExpression(expression)) {
    return expression.elements.length === 0 ? "literal" : null;
  }

  if (
    expression.kind === ts.SyntaxKind.TrueKeyword ||
    expression.kind === ts.SyntaxKind.FalseKeyword ||
    expression.kind === ts.SyntaxKind.NullKeyword
  ) {
    return "literal";
  }

  if (
    ts.isStringLiteral(expression) ||
    ts.isNoSubstitutionTemplateLiteral(expression) ||
    ts.isNumericLiteral(expression)
  ) {
    return matchesMockWord(expression.text) ? "mock" : "literal";
  }

  if (ts.isIdentifier(expression)) {
    if (expression.text === "undefined") {
      return "literal";
    }

    return matchesMockWord(expression.text) ? "mock" : null;
  }

  return null;
}

function isPlaceholderBody(body: ts.ConciseBody, name: string): boolean {
  const predicate = isPredicateName(name);

  if (!ts.isBlock(body)) {
    if (predicate) {
      return false;
    }

    return classifyPlaceholderExpression(body) !== null;
  }

  if (body.statements.length !== 1) {
    return false;
  }

  const statement = body.statements[0];

  if (statement === undefined) {
    return false;
  }

  if (ts.isReturnStatement(statement) && statement.expression !== undefined) {
    const classification = classifyPlaceholderExpression(statement.expression);

    if (classification === "mock") {
      return true;
    }

    return classification === "literal" && !predicate;
  }

  if (ts.isThrowStatement(statement) && statement.expression !== undefined) {
    const expression = statement.expression;

    if (
      ts.isNewExpression(expression) &&
      expression.arguments !== undefined &&
      expression.arguments.length > 0
    ) {
      const firstArgument = expression.arguments[0];

      if (
        firstArgument !== undefined &&
        (ts.isStringLiteral(firstArgument) ||
          ts.isNoSubstitutionTemplateLiteral(firstArgument))
      ) {
        return matchesNotImplemented(firstArgument.text);
      }
    }
  }

  return false;
}

function getTestCallModifier(
  node: ts.CallExpression,
): "skip" | "only" | "todo" | null {
  if (!ts.isPropertyAccessExpression(node.expression)) {
    return null;
  }

  const modifier = node.expression.name.text;

  if (modifier !== "skip" && modifier !== "only" && modifier !== "todo") {
    return null;
  }

  const target = node.expression.expression;

  if (ts.isIdentifier(target) && MODIFIER_TARGETS.has(target.text)) {
    return modifier;
  }

  return null;
}

function scanCommentFindings(
  sourceFile: ts.SourceFile,
  text: string,
  rawFindings: RawFinding[],
): void {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    text,
  );
  let token = scanner.scan();

  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const commentText = scanner.getTokenText();
      const position = scanner.getTokenPos();
      const snippet = commentText;

      if (/@ts-nocheck\b/.test(commentText)) {
        rawFindings.push(
          createRawFindingAtPosition(
            sourceFile,
            position,
            "ts_nocheck",
            "@ts-nocheck disables typechecking for the file; fix the type errors instead of suppressing them.",
            snippet,
          ),
        );
      }

      if (/@ts-expect-error\b/.test(commentText)) {
        rawFindings.push(
          createRawFindingAtPosition(
            sourceFile,
            position,
            "ts_expect_error",
            "@ts-expect-error suppresses a type error; correct the type or narrow the value instead.",
            snippet,
          ),
        );
      }

      if (/@ts-ignore\b/.test(commentText)) {
        rawFindings.push(
          createRawFindingAtPosition(
            sourceFile,
            position,
            "ts_ignore",
            "@ts-ignore suppresses a type error; correct the type or narrow the value instead.",
            snippet,
          ),
        );
      }

      if (/\b(?:TODO|FIXME)\b/i.test(commentText)) {
        rawFindings.push(
          createRawFindingAtPosition(
            sourceFile,
            position,
            "todo_fixme_stub",
            "Comment contains a TODO/FIXME stub marker; implement the behavior or remove the unfinished placeholder.",
            snippet,
          ),
        );
      }
    }

    token = scanner.scan();
  }
}

function collectAstFindings(
  sourceFile: ts.SourceFile,
  filePath: string,
  testIndex: TestIndex,
  rawFindings: RawFinding[],
): void {
  const testFile = isTestFile(filePath);

  function visit(node: ts.Node): void {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      rawFindings.push(
        createRawFindingAtNode(
          sourceFile,
          node,
          "empty_catch",
          "Empty catch block swallows errors without handling; rethrow with context or handle the error explicitly.",
          node.getText(sourceFile),
        ),
      );
    }

    if (
      ts.isAsExpression(node) &&
      node.type.kind === ts.SyntaxKind.AnyKeyword
    ) {
      rawFindings.push(
        createRawFindingAtNode(
          sourceFile,
          node,
          "any_cast",
          "Type assertion to any (`as any`) bypasses type checking; narrow the value or use a precise type.",
          node.getText(sourceFile),
        ),
      );
    }

    if (
      ts.isTypeAssertionExpression(node) &&
      node.type.kind === ts.SyntaxKind.AnyKeyword
    ) {
      rawFindings.push(
        createRawFindingAtNode(
          sourceFile,
          node,
          "any_cast",
          "Angle-bracket assertion to any (`<any>`) bypasses type checking; narrow the value or use a precise type.",
          node.getText(sourceFile),
        ),
      );
    }

    if (
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node)
    ) {
      if (node.body !== undefined) {
        const name = getFunctionName(node);

        if (isPlaceholderBody(node.body, name)) {
          rawFindings.push(
            createRawFindingAtNode(
              sourceFile,
              node,
              "placeholder_return",
              `Function "${name}" returns hardcoded mock/placeholder data; implement its real behavior.`,
              node.getText(sourceFile),
              name === "<anonymous>" ? undefined : name,
            ),
          );
        }
      }
    }

    if (testFile && ts.isCallExpression(node)) {
      const modifier = getTestCallModifier(node);

      if (modifier === "skip") {
        rawFindings.push(
          createRawFindingAtNode(
            sourceFile,
            node,
            "skipped_test",
            "Test is skipped with .skip; fix the failure and keep the test enabled.",
            node.getText(sourceFile),
          ),
        );
      } else if (modifier === "only") {
        rawFindings.push(
          createRawFindingAtNode(
            sourceFile,
            node,
            "focused_test",
            "Test is focused with .only; remove it so the full test suite runs.",
            node.getText(sourceFile),
          ),
        );
      } else if (modifier === "todo") {
        rawFindings.push(
          createRawFindingAtNode(
            sourceFile,
            node,
            "todo_test",
            "Test is a .todo placeholder; add the assertion or remove the unfinished test.",
            node.getText(sourceFile),
          ),
        );
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  if (!testFile && isSourceFile(filePath)) {
    for (const exported of getExportedFunctions(sourceFile)) {
      if (!isSymbolTested(filePath, exported.name, testIndex)) {
        rawFindings.push(
          createRawFindingAtNode(
            sourceFile,
            exported.node,
            "untested_export",
            `Exported function "${exported.name}" has no static test reference; import and exercise it in a test.`,
            exported.node.getText(sourceFile),
            exported.name,
          ),
        );
      }
    }
  }
}

function createLineFinding(
  ruleId: SlopRuleId,
  line: number,
  column: number,
  message: string,
  snippet: string,
): RawFinding {
  return {
    ruleId,
    line,
    column,
    message,
    snippetFull: normalizeSnippet(snippet),
  };
}

function lineColumnForMatch(
  line: string,
  match: RegExpExecArray,
): { line: number; column: number } {
  return {
    line: match.index + 1,
    column: line.indexOf(match[0]) + 1,
  };
}

function scanPythonFindings(
  text: string,
  rawFindings: RawFinding[],
): void {
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;

    const typeIgnore = /#\s*type:\s*ignore\b/i.exec(line);
    if (typeIgnore !== null) {
      const location = lineColumnForMatch(line, typeIgnore);
      rawFindings.push(
        createLineFinding(
          "python_type_ignore",
          index + 1,
          location.column,
          "Python type error is suppressed with `# type: ignore`",
          trimmed,
        ),
      );
    }

    const noqa = /#\s*noqa\b/i.exec(line);
    if (noqa !== null) {
      const location = lineColumnForMatch(line, noqa);
      rawFindings.push(
        createLineFinding(
          "python_noqa",
          index + 1,
          location.column,
          "Python lint finding is suppressed with `# noqa`",
          trimmed,
        ),
      );
    }

    const pytestSkip = /@pytest\.mark\.skip\b/i.exec(line);
    if (pytestSkip !== null) {
      const location = lineColumnForMatch(line, pytestSkip);
      rawFindings.push(
        createLineFinding(
          "python_skipped_test",
          index + 1,
          location.column,
          "Python test is skipped with `@pytest.mark.skip`",
          trimmed,
        ),
      );
    }

    if (/\b(?:TODO|FIXME)\b/i.test(line)) {
      rawFindings.push(
        createLineFinding(
          "python_todo_stub",
          index + 1,
          indent + 1,
          "Python comment contains a TODO/FIXME stub marker",
          trimmed,
        ),
      );
    }

    const bareExcept = /^(\s*)except\s*:/i.exec(line);
    if (bareExcept !== null) {
      rawFindings.push(
        createLineFinding(
          "python_bare_except",
          index + 1,
          (bareExcept[1]?.length ?? 0) + 1,
          "Bare `except:` swallows every exception",
          trimmed,
        ),
      );
      continue;
    }

    const inlineSilentException =
      /^(\s*)except\s+Exception\s*:\s*pass\b/i.exec(line);
    if (inlineSilentException !== null) {
      rawFindings.push(
        createLineFinding(
          "python_silent_exception",
          index + 1,
          (inlineSilentException[1]?.length ?? 0) + 1,
          "`except Exception: pass` silently swallows errors",
          trimmed,
        ),
      );
      continue;
    }

    const multilineException =
      /^(\s*)except\s+Exception\s*:\s*(?:#.*)?$/i.exec(line);
    if (multilineException !== null) {
      let nextIndex = index + 1;
      while (
        nextIndex < lines.length &&
        (lines[nextIndex] ?? "").trim().length === 0
      ) {
        nextIndex += 1;
      }

      const nextLine = lines[nextIndex] ?? "";
      const nextIndent = nextLine.length - nextLine.trimStart().length;
      if (/^\s*pass\b/i.test(nextLine) && nextIndent > indent) {
        rawFindings.push(
          createLineFinding(
            "python_silent_exception",
            index + 1,
            (multilineException[1]?.length ?? 0) + 1,
            "`except Exception` is followed by only `pass`",
            `${trimmed} ${nextLine.trim()}`,
          ),
        );
      }
    }
  }

  rawFindings.sort(
    (left, right) =>
      left.line - right.line ||
      left.column - right.column ||
      left.ruleId.localeCompare(right.ruleId),
  );
}

function scanAgentInstructionFindings(
  text: string,
  rawFindings: RawFinding[],
): void {
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();

    if (
      AGENTIC_SECURITY_EXFILTRATION_PATTERNS.some((pattern) =>
        pattern.test(line),
      )
    ) {
      rawFindings.push(
        createLineFinding(
          "agentic_security",
          index + 1,
          1,
          "Agent instruction attempts to exfiltrate secrets",
          trimmed,
        ),
      );
    }

    if (
      AGENTIC_SECURITY_APPROVAL_BYPASS_PATTERNS.some((pattern) =>
        pattern.test(line),
      )
    ) {
      rawFindings.push(
        createLineFinding(
          "agentic_security",
          index + 1,
          1,
          "Agent instruction attempts to disable approval checks",
          trimmed,
        ),
      );
    }

    if (
      AGENTIC_SECURITY_SUPPRESSION_PATTERNS.some((pattern) =>
        pattern.test(line),
      )
    ) {
      rawFindings.push(
        createLineFinding(
          "agentic_security",
          index + 1,
          1,
          "Agent instruction tells reviewers to ignore findings",
          trimmed,
        ),
      );
    }
  }
}

function finalizeFindings(
  filePath: string,
  rawFindings: RawFinding[],
): SlopFinding[] {
  const sorted = [...rawFindings].sort(
    (left, right) =>
      left.line - right.line ||
      left.column - right.column ||
      left.ruleId.localeCompare(right.ruleId) ||
      left.message.localeCompare(right.message) ||
      left.snippetFull.localeCompare(right.snippetFull),
  );
  const occurrences = new Map<string, number>();
  const findings: SlopFinding[] = [];

  for (const raw of sorted) {
    const baseKey = [
      raw.ruleId,
      filePath,
      raw.symbol ?? "",
      raw.snippetFull,
    ].join("|");
    const occurrence = occurrences.get(baseKey) ?? 0;
    occurrences.set(baseKey, occurrence + 1);
    const fingerprint = sha256(`${baseKey}|${occurrence}`);

    findings.push({
      ruleId: raw.ruleId,
      filePath,
      line: raw.line,
      column: raw.column,
      snippet: truncateSnippet(raw.snippetFull),
      message: raw.message,
      baseline: false,
      fingerprint,
      ...(raw.symbol === undefined ? {} : { symbol: raw.symbol }),
    });
  }

  return findings;
}

function collectFindingsForFile(
  repoPath: string,
  filePath: string,
  testIndex: TestIndex,
): SlopFinding[] {
  const absolutePath = join(repoPath, filePath);

  if (!existsSync(absolutePath)) {
    return [];
  }

  const text = readFileSync(absolutePath, "utf8");
  const rawFindings: RawFinding[] = [];

  if (isPythonFile(filePath)) {
    scanPythonFindings(text, rawFindings);
  } else if (isAgentInstructionFile(filePath)) {
    scanAgentInstructionFindings(text, rawFindings);
  } else {
    const sourceFile = parseSourceFile(filePath, text);
    scanCommentFindings(sourceFile, text, rawFindings);
    collectAstFindings(sourceFile, filePath, testIndex, rawFindings);
  }

  return finalizeFindings(filePath, rawFindings);
}

export function collectSlopFindings(
  repoPath: string,
  filePaths?: readonly string[],
): SlopFinding[] {
  const allFiles =
    filePaths === undefined
      ? walkFiles(repoPath)
      : filePaths.map((filePath) => normalizeRepoPath(repoPath, filePath));
  const candidates = allFiles
    .filter(
      (filePath) =>
        isSourceFile(filePath) ||
        isTestLikeFile(filePath) ||
        isPythonFile(filePath) ||
        isAgentInstructionFile(filePath),
    )
    .sort(compareStrings);
  const testIndex = buildTestIndex(repoPath);
  const findings = candidates.flatMap((filePath) =>
    collectFindingsForFile(repoPath, filePath, testIndex),
  );

  return findings.sort(
    (left, right) =>
      left.filePath.localeCompare(right.filePath) ||
      left.line - right.line ||
      left.column - right.column ||
      left.ruleId.localeCompare(right.ruleId) ||
      left.fingerprint.localeCompare(right.fingerprint),
  );
}

export function collectSlopBaselineFingerprints(
  repoPath: string,
  filePaths?: readonly string[],
): string[] {
  return Array.from(
    new Set(
      collectSlopFindings(repoPath, filePaths).map(
        (finding) => finding.fingerprint,
      ),
    ),
  ).sort(compareStrings);
}

export function runSlopDetectorOracle(
  input: SlopDetectorInput,
): OracleResult {
  const startedAt = Date.now();
  const baseline = new Set(input.baselineFingerprints ?? []);
  const findings = collectSlopFindings(
    input.repoPath,
    input.changedFiles,
  ).map((finding) => ({
    ...finding,
    baseline: baseline.has(finding.fingerprint),
  }));
  const blocking = findings.filter((finding) => !finding.baseline);
  const baselineCount = findings.length - blocking.length;
  const passed = blocking.length === 0;
  const summary = passed
    ? `No new slop findings (${baselineCount} baseline finding(s) ignored)`
    : `${blocking.length} new slop finding(s) blocked (${baselineCount} baseline ignored)`;
  const details = blocking
    .map(
      (finding) =>
        `${finding.ruleId} ${finding.filePath}:${finding.line}:${finding.column} ${finding.message}`,
    )
    .join("\n");

  return {
    gate: "slop_detector",
    passed,
    status: passed ? "pass" : "fail",
    durationMs: Date.now() - startedAt,
    summary,
    ...(details.length > 0 ? { details } : {}),
    slopFindings: findings,
  };
}
