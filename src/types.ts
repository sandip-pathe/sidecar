import { z } from "zod";

export const GateNameSchema = z.enum([
  "blast_radius",
  "lint",
  "typecheck",
  "tests",
  "slop_detector",
  "sonarqube",
  "tirion",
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

export const IssueSourceSchema = z.enum(["local", "sonar"]);
export type IssueSource = z.infer<typeof IssueSourceSchema>;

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
  source: IssueSourceSchema.optional(),
  sonarKey: z.string().min(1).optional(),
  severity: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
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
  prUrl: z.string().min(1).optional(),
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

export const WorkerModeSchema = z.enum(["tirion", "api"]);
export type WorkerMode = z.infer<typeof WorkerModeSchema>;

export const TirionRunStatusSchema = z.enum([
  "succeeded",
  "failed",
  "timed_out",
  "unavailable",
  "error",
]);
export type TirionRunStatus = z.infer<typeof TirionRunStatusSchema>;

export const TirionRunResultSchema = z.object({
  workerMode: WorkerModeSchema,
  status: TirionRunStatusSchema,
  command: z.string().min(1),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().nonnegative(),
  timedOut: z.boolean(),
  stdout: z.string(),
  stderr: z.string(),
  promptPreview: z.string(),
  error: z.string().optional(),
});
export type TirionRunResult = z.infer<typeof TirionRunResultSchema>;

export const SonarGateStatusSchema = z.enum([
  "OK",
  "ERROR",
  "NONE",
  "NOT_CONFIGURED",
  "UNAVAILABLE",
]);
export type SonarGateStatus = z.infer<typeof SonarGateStatusSchema>;

export const SonarConditionSchema = z.object({
  metricKey: z.string(),
  comparator: z.string(),
  errorThreshold: z.string(),
  actualValue: z.string(),
  status: z.string(),
});
export type SonarCondition = z.infer<typeof SonarConditionSchema>;

export const SonarQualityGateSchema = z.object({
  configured: z.boolean(),
  status: SonarGateStatusSchema,
  passed: z.boolean(),
  projectKey: z.string().optional(),
  conditions: z.array(SonarConditionSchema),
  fetchedAt: z.string().min(1),
  error: z.string().optional(),
  initialOpenIssues: z.number().int().nonnegative().optional(),
  finalOpenIssues: z.number().int().nonnegative().optional(),
  issueDelta: z.number().int().optional(),
});
export type SonarQualityGate = z.infer<typeof SonarQualityGateSchema>;

export const StepNameSchema = z.enum([
  "scouted",
  "branch_ready",
  "mechanic_fixing",
  "oracles_verifying",
  "sonarqube_gated",
  "committed",
  "quarantined",
  "reported",
]);
export type StepName = z.infer<typeof StepNameSchema>;

export const StepStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
  "skipped",
]);
export type StepStatus = z.infer<typeof StepStatusSchema>;

export const StepRecordSchema = z.object({
  step: StepNameSchema,
  issueId: z.string().optional(),
  status: StepStatusSchema,
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  evidence: z.string().optional(),
});
export type StepRecord = z.infer<typeof StepRecordSchema>;

export const CrashRecoveryEntrySchema = z.object({
  stoppedAt: z.string().min(1),
  resumedAt: z.string().optional(),
  step: StepNameSchema,
  stepIndex: z.number().int().positive(),
  totalSteps: z.number().int().positive(),
  reason: z.string().optional(),
});
export type CrashRecoveryEntry = z.infer<typeof CrashRecoveryEntrySchema>;

export const BranchSnapshotSchema = z.object({
  branch: z.string().min(1),
  baseBranch: z.string().min(1),
  baseCommit: z.string().min(1),
  untrackedBefore: z.array(z.string()),
});
export type BranchSnapshot = z.infer<typeof BranchSnapshotSchema>;

export const IssueProgressStatusSchema = z.enum([
  "pending",
  "branch_ready",
  "mechanic_fixing",
  "oracles_verifying",
  "sonarqube_gated",
  "committed",
  "quarantined",
  "reported",
]);
export type IssueProgressStatus = z.infer<typeof IssueProgressStatusSchema>;

export const IssueProgressSchema = z.object({
  issueId: z.string().min(1),
  status: IssueProgressStatusSchema,
  branch: BranchSnapshotSchema.optional(),
  tirion: TirionRunResultSchema.optional(),
  diffStats: DiffStatsSchema.optional(),
  oracleResults: z.array(OracleResultSchema).optional(),
  flakyTests: z.array(z.string()).optional(),
  sonar: SonarQualityGateSchema.optional(),
  commitSha: z.string().min(1).optional(),
  prUrl: z.string().min(1).optional(),
  quarantine: QuarantineEntrySchema.optional(),
  updatedAt: z.string().min(1),
});
export type IssueProgress = z.infer<typeof IssueProgressSchema>;

export const RunLogPathsSchema = z.object({
  human: z.string().min(1),
  jsonl: z.string().min(1),
});
export type RunLogPaths = z.infer<typeof RunLogPathsSchema>;

export const SettlementIssueSchema = z.object({
  issueId: z.string().min(1),
  status: z.string().min(1),
  reason: z.string().optional(),
});
export type SettlementIssue = z.infer<typeof SettlementIssueSchema>;

export const SettlementSummarySchema = z.object({
  settlementId: z.string().min(1),
  stopReason: z.string().min(1),
  currency: z.enum(["usd", "cycles"]),
  finished: z.array(SettlementIssueSchema),
  notStarted: z.array(SettlementIssueSchema),
  resumable: z.boolean(),
  elapsedHours: z.number().nonnegative(),
  costUsd: z.number().nonnegative(),
  maxHours: z.number().nonnegative().optional(),
  maxCostUsd: z.number().nonnegative().optional(),
  reserveUsd: z.number().nonnegative().optional(),
});
export type SettlementSummary = z.infer<typeof SettlementSummarySchema>;

export const OvernightSummarySchema = z.object({
  startedAt: z.string().min(1),
  endedAt: z.string().min(1),
  hours: z.number().positive(),
  intervalMin: z.number().nonnegative(),
  cycles: z.number().int().nonnegative(),
});
export type OvernightSummary = z.infer<typeof OvernightSummarySchema>;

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
  workerMode: WorkerModeSchema.optional(),
  cyclesRun: z.number().int().nonnegative().optional(),
  sonar: SonarQualityGateSchema.optional(),
  crashRecovery: z.array(CrashRecoveryEntrySchema).optional(),
  flakyTests: z.array(z.string()).optional(),
  needsYou: z.array(z.string()).optional(),
  tirionExecutions: z.array(TirionRunResultSchema).optional(),
  logPaths: RunLogPathsSchema.optional(),
  overnight: OvernightSummarySchema.optional(),
  settlement: SettlementSummarySchema.optional(),
});
export type ShiftState = z.infer<typeof ShiftStateSchema>;

export const RunCheckpointSchema = z.object({
  runId: z.string().min(1),
  shiftId: z.string().min(1),
  repoPath: z.string().min(1),
  startedAt: z.string().min(1),
  updatedAt: z.string().min(1),
  status: z.enum(["running", "stopped", "completed"]),
  workerMode: WorkerModeSchema,
  queue: z.array(IssueItemSchema),
  currentIssueId: z.string().min(1).optional(),
  currentStep: StepNameSchema,
  steps: z.array(StepRecordSchema),
  issueProgress: z.record(z.string(), IssueProgressSchema),
  completedIssueIds: z.array(z.string()),
  quarantinedIssueIds: z.array(z.string()),
  crashRecovery: z.array(CrashRecoveryEntrySchema),
  processedCount: z.number().int().nonnegative(),
  lastError: z.string().optional(),
  sonar: SonarQualityGateSchema.optional(),
  logPaths: RunLogPathsSchema.optional(),
});
export type RunCheckpoint = z.infer<typeof RunCheckpointSchema>;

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
