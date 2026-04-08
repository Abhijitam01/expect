import type { ExecutedTestPlan, TestReport } from "@expect/shared/models";
import { formatFileStats } from "@expect/shared/models";
import { formatElapsedTime } from "./format-elapsed-time";
import { getStepElapsedMs, getTotalElapsedMs } from "./step-elapsed";

const MAX_TITLE_LENGTH = 72;

const truncateTitle = (title: string): string =>
  title.length <= MAX_TITLE_LENGTH ? title : `${title.slice(0, MAX_TITLE_LENGTH - 1)}…`;

export const buildPrDescription = (
  executed: ExecutedTestPlan,
  report: TestReport,
): { title: string; body: string } => {
  const statuses = report.stepStatuses;
  const passedCount = report.steps.filter(
    (step) => statuses.get(step.id)?.status === "passed",
  ).length;
  const failedCount = report.steps.filter(
    (step) => statuses.get(step.id)?.status === "failed",
  ).length;

  const fileCount = executed.fileStats.length;
  const stepSummary =
    failedCount > 0
      ? `${passedCount} passed, ${failedCount} failed`
      : `${passedCount} step${passedCount === 1 ? "" : "s"} passed`;

  const rawTitle = `test(expect): ${executed.instruction} [${fileCount} file${fileCount === 1 ? "" : "s"}, ${stepSummary}]`;
  const title = truncateTitle(rawTitle);

  const fileStatsSection =
    executed.fileStats.length > 0
      ? `## Changes\n\n\`\`\`\n${formatFileStats(executed.fileStats)}\n\`\`\``
      : "## Changes\n\nNo file changes";

  const totalElapsedMs = getTotalElapsedMs(report.steps);
  const stepRows = report.steps
    .map((step) => {
      const entry = statuses.get(step.id);
      const stepStatus = entry?.status ?? "not-run";
      const icon =
        stepStatus === "passed"
          ? "\u2713"
          : stepStatus === "failed"
            ? "\u2717"
            : stepStatus === "skipped"
              ? "\u2192"
              : "\u2013";
      const elapsed = getStepElapsedMs(step);
      const timeLabel = elapsed !== undefined ? formatElapsedTime(elapsed) : "-";
      const escapeCell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");
      return `| ${escapeCell(step.title)} | ${icon} | ${timeLabel} |`;
    })
    .join("\n");

  const testResultsSection = [
    "## Test Results",
    "",
    "| Step | Status | Time |",
    "|------|--------|------|",
    stepRows,
  ].join("\n");

  const statusEmoji = report.status === "passed" ? "\u2705" : "\u274c";
  const statusLabel = report.status === "passed" ? "Passed" : "Failed";
  const summarySection = `## Summary\n\n**${statusEmoji} ${statusLabel}** — ${report.steps.length} step${report.steps.length === 1 ? "" : "s"} in ${formatElapsedTime(totalElapsedMs)}`;

  const body = [fileStatsSection, "", testResultsSection, "", summarySection].join("\n");

  return { title, body };
};
