import { z } from "zod";

export const GateNameSchema = z.enum([
  "blast_radius",
  "lint",
  "typecheck",
  "tests",
  "slop_detector",
]);
export type GateName = z.infer<typeof GateNameSchema>;

export const OracleStatusSchema = z.enum([
  "pass",
  "fail",
  "timeout",
  "error",
  "skipped_no_runner",
]);
export type OracleStatus = z.infer<typeof OracleStatusSchema>;

export const IssueCategorySchema = z.enum([
  "lint",
  "typecheck",
  "test",
  "security",
  "dead-code",
  "slop",
]);
export type IssueCategory = z.infer<typeof IssueCategorySchema>;

export const IssueStatusSchema = z.enum([
  "pending",
  "in_progress",
  "fixed",
  "quarantined",
]);
export type IssueStatus = z.infer<typeof IssueStatusSchema>;

export const IssueItemSchema = z.object({
  id: z.string().min(1),
  filePath: z.string().min(1),
  line: z.number().int().nonnegative(),
  category: IssueCategorySchema,
  ruleId: z.string().min(1),
  message: z.string(),
  status: IssueStatusSchema,
  fingerprint: z.string().optional(),
  symbol: z.string().optional(),
});
export type IssueItem = z.infer<typeof IssueItemSchema>;

export const SlopRuleIdSchema = z.enum([
  "empty_catch",
  "any_cast",
  "ts_ignore",
  "ts_nocheck",
  "ts_expect_error",
  "placeholder_return",
  "todo_fixme_stub",
  "skipped_test",
  "focused_test",
  "todo_test",
  "untested_export",
  "agentic_security",
  "python_bare_except",
  "python_silent_exception",
  "python_type_ignore",
  "python_noqa",
  "python_skipped_test",
  "python_todo_stub",
]);
export type SlopRuleId = z.infer<typeof SlopRuleIdSchema>;

export const SlopFindingSchema = z.object({
  ruleId: SlopRuleIdSchema,
  filePath: z.string().min(1),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  snippet: z.string(),
  message: z.string(),
  baseline: z.boolean(),
  fingerprint: z.string().min(1),
  symbol: z.string().optional(),
});
export type SlopFinding = z.infer<typeof SlopFindingSchema>;

export const SlopIncidentSourceSchema = z.enum([
  "proposal",
  "baseline_llm",
  "repo_baseline",
]);
export type SlopIncidentSource = z.infer<typeof SlopIncidentSourceSchema>;

export const SlopIncidentSchema = z.object({
  issueId: z.string().min(1),
  attempt: z.number().int().nonnegative(),
  source: SlopIncidentSourceSchema,
  findings: z.array(SlopFindingSchema),
  blocked: z.boolean(),
});
export type SlopIncident = z.infer<typeof SlopIncidentSchema>;

export const PatchEditSchema = z.union([
  z.object({
    path: z.string().min(1),
    search: z.string().min(1),
    replace: z.string(),
  }),
  z.object({
    path: z.string().min(1),
    content: z.string(),
  }),
]);
export type PatchEdit = z.infer<typeof PatchEditSchema>;

export const PatchProposalSchema = z.object({
  summary: z.string().min(1),
  edits: z.array(PatchEditSchema).min(1),
  rationale: z.string().min(1),
});
export type PatchProposal = z.infer<typeof PatchProposalSchema>;

export const ProposerUsageSchema = z.object({
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().optional(),
});
export type ProposerUsage = z.infer<typeof ProposerUsageSchema>;

export const OracleResultSchema = z.object({
  gate: GateNameSchema,
  passed: z.boolean(),
  status: OracleStatusSchema,
  durationMs: z.number().nonnegative(),
  summary: z.string(),
  details: z.string().optional(),
  command: z.string().optional(),
  exitCode: z.number().int().nullable().optional(),
  slopFindings: z.array(SlopFindingSchema).optional(),
});
export type OracleResult = z.infer<typeof OracleResultSchema>;

export const DiffFileStatSchema = z.object({
  path: z.string().min(1),
  linesAdded: z.number().int().nonnegative(),
  linesDeleted: z.number().int().nonnegative(),
  binary: z.boolean(),
});
export type DiffFileStat = z.infer<typeof DiffFileStatSchema>;

export const DiffStatsSchema = z.object({
  filesChanged: z.number().int().nonnegative(),
  linesAdded: z.number().int().nonnegative(),
  linesDeleted: z.number().int().nonnegative(),
  files: z.array(DiffFileStatSchema),
});
export type DiffStats = z.infer<typeof DiffStatsSchema>;

export const DiagnosticFindingSchema = z.object({
  filePath: z.string().min(1),
  line: z.number().int().positive(),
  column: z.number().int().positive().optional(),
  ruleId: z.string().min(1),
  message: z.string().min(1),
});
export type DiagnosticFinding = z.infer<typeof DiagnosticFindingSchema>;

export const QuarantineEntrySchema = z.object({
  issueId: z.string().min(1),
  filePath: z.string().min(1),
  attempts: z.number().int().positive(),
  failedGates: z.array(GateNameSchema).min(1),
  reason: z.string().min(1),
  proposedDiffStats: DiffStatsSchema,
  rollbackConfirmed: z.boolean(),
  slopIncidents: z.array(SlopIncidentSchema).optional(),
});
export type QuarantineEntry = z.infer<typeof QuarantineEntrySchema>;

export const MemoryLessonSchema = z.object({
  id: z.string().min(1),
  scope: z.string().min(1),
  lesson: z.string().min(1),
  hits: z.number().int().nonnegative(),
  filePath: z.string().min(1).optional(),
  symbol: z.string().min(1).optional(),
});
export type MemoryLesson = z.infer<typeof MemoryLessonSchema>;

export const BaselineSnapshotSchema = z.object({
  failingTests: z.array(z.string()),
  slopFingerprints: z.array(z.string()),
  typecheckDiagnostics: z.array(DiagnosticFindingSchema),
  lintDiagnostics: z.array(DiagnosticFindingSchema),
  capturedAt: z.string().min(1),
});
export type BaselineSnapshot = z.infer<typeof BaselineSnapshotSchema>;

export const FixedBranchSchema = z.object({
  issueId: z.string().min(1),
  branch: z.string().min(1),
  commitSha: z.string().min(1),
  filesChanged: z.number().int().nonnegative(),
  diffStats: DiffStatsSchema.optional(),
  costUsd: z.number().nonnegative(),
  latencyMs: z.number().nonnegative(),
  oracleResults: z.array(OracleResultSchema),
});
export type FixedBranch = z.infer<typeof FixedBranchSchema>;

export const ShiftTotalsSchema = z.object({
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  memoryHits: z.number().int().nonnegative(),
  slopBlocked: z.number().int().nonnegative(),
});
export type ShiftTotals = z.infer<typeof ShiftTotalsSchema>;

export const ShiftStateSchema = z.object({
  shiftId: z.string().min(1),
  repoPath: z.string().min(1),
  startedAt: z.string().min(1),
  updatedAt: z.string().min(1),
  model: z.string().min(1),
  issues: z.array(IssueItemSchema),
  baseline: BaselineSnapshotSchema,
  fixedBranches: z.array(FixedBranchSchema),
  slopCaught: z.array(SlopIncidentSchema),
  quarantined: z.array(QuarantineEntrySchema),
  totals: ShiftTotalsSchema,
});
export type ShiftState = z.infer<typeof ShiftStateSchema>;

export const CompactLLMContextSchema = z.object({
  diff: z.string(),
  logTail: z.string(),
  importedContext: z.string(),
  repoFiles: z.array(z.string()).optional(),
  truncated: z.boolean(),
});
export type CompactLLMContext = z.infer<typeof CompactLLMContextSchema>;

export const ModelTierSchema = z.enum(["fast", "strong"]);
export type ModelTier = z.infer<typeof ModelTierSchema>;

export const ModelTaskSchema = z.enum([
  "pr_summary",
  "risk_triage",
  "flake_classification",
  "rule_matching",
  "code_review",
  "patch_generation",
  "ci_fix",
]);
export type ModelTask = z.infer<typeof ModelTaskSchema>;

export const ModelUsageRecordSchema = z.object({
  task: ModelTaskSchema,
  tier: ModelTierSchema,
  modelId: z.string().min(1),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  latencyMs: z.number().nonnegative(),
  timestamp: z.string().min(1),
});
export type ModelUsageRecord = z.infer<typeof ModelUsageRecordSchema>;

export const CostLedgerSnapshotSchema = z.object({
  records: z.array(ModelUsageRecordSchema),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
});
export type CostLedgerSnapshot = z.infer<typeof CostLedgerSnapshotSchema>;

export const RiskLevelSchema = z.enum(["Low", "Medium", "High"]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const RiskTriageSchema = z.object({
  risk: RiskLevelSchema,
  reasons: z.array(z.string().min(1)),
});
export type RiskTriage = z.infer<typeof RiskTriageSchema>;

export const FlakeClassificationSchema = z.enum([
  "flaky",
  "real_failure",
  "infra_error",
]);
export type FlakeClassification = z.infer<typeof FlakeClassificationSchema>;

export const RuleMatchSchema = z.object({
  findingFingerprint: z.string().min(1),
  severity: z.enum(["blocker", "important", "minor"]),
  rationale: z.string().min(1),
});
export type RuleMatch = z.infer<typeof RuleMatchSchema>;

export const CodeReviewFindingSchema = z.object({
  ruleId: z.string().min(1),
  filePath: z.string().min(1),
  line: z.number().int().positive(),
  message: z.string().min(1),
  severity: z.enum(["blocker", "important", "minor"]),
});
export type CodeReviewFinding = z.infer<typeof CodeReviewFindingSchema>;

export const GitHubStatusOutputSchema = z.object({
  processedStatus: z.enum(["pass", "infra_error"]),
  reviewVerdict: z.enum(["approve", "request_changes", "comment"]),
  autoMergeEligible: z.boolean(),
});
export type GitHubStatusOutput = z.infer<typeof GitHubStatusOutputSchema>;
