import type { IssueItem } from "./types.js";

export interface IssueFilterOptions {
  fileFilters?: readonly string[] | undefined;
  ruleFilters?: readonly string[] | undefined;
  issueIdFilters?: readonly string[] | undefined;
}

function normalizeFilterPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

export function filterIssuesForRun(
  issues: readonly IssueItem[],
  options: IssueFilterOptions,
): IssueItem[] {
  const files = (options.fileFilters ?? [])
    .map(normalizeFilterPath)
    .filter((value) => value.length > 0);
  const rules = (options.ruleFilters ?? [])
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0);
  const issueIds = (options.issueIdFilters ?? [])
    .map((value) => value.trim())
    .filter((value) => value.length > 0);

  if (files.length === 0 && rules.length === 0 && issueIds.length === 0) {
    return [...issues];
  }

  return issues.filter((issue) => {
    if (files.length > 0) {
      const filePath = normalizeFilterPath(issue.filePath);
      const matchesFile = files.some(
        (filter) =>
          filePath === filter ||
          filePath.startsWith(`${filter.replace(/\/$/, "")}/`),
      );

      if (!matchesFile) {
        return false;
      }
    }

    if (rules.length > 0 && !rules.includes(issue.ruleId.toLowerCase())) {
      return false;
    }

    if (issueIds.length > 0 && !issueIds.includes(issue.id)) {
      return false;
    }

    return true;
  });
}
