import { Config, Effect, Match, Option, Schema, Stream } from "effect";
import { type ChangesFor, CiResultOutput, CiStepResult, PullRequest } from "@expect/shared/models";
import { Executor, ExecutedTestPlan, Reporter, Github, Git, TestReport } from "@expect/supervisor";
import { buildPrDescription } from "./build-pr-description";
import { Analytics } from "@expect/shared/observability";
import type { AgentBackend } from "@expect/agent";
import { ExpectTimeoutError } from "expect-sdk/effect";
import { VERSION, CI_HEARTBEAT_INTERVAL_MS } from "../constants";
import { layerCli } from "../layers";
import { playSound } from "./play-sound";
import { stripUndefinedRequirement } from "./strip-undefined-requirement";
import { extractCloseArtifacts } from "./extract-close-artifacts";
import { RrVideo } from "@expect/browser";
import { createCiReporter } from "./ci-reporter";
import { writeGhaOutputs, writeGhaStepSummary } from "./gha-output";
import { getStepElapsedMs, getTotalElapsedMs } from "./step-elapsed";
import { formatElapsedTime } from "./format-elapsed-time";

const COMMENT_MARKER = "<!-- expect-ci-result -->";

interface HeadlessRunOptions {
  changesFor: ChangesFor;
  instruction: string;
  agent: AgentBackend;
  verbose: boolean;
  headed: boolean;
  ci: boolean;
  noCookies: boolean;
  noPr: boolean;
  timeoutMs: Option.Option<number>;
  output: "text" | "json";
  baseUrl?: string;
}

export const runHeadless = (options: HeadlessRunOptions) =>
  Effect.runPromise(
    stripUndefinedRequirement(
      Effect.scoped(
        Effect.gen(function* () {
          const executor = yield* Executor;
          const reporter = yield* Reporter;
          const analytics = yield* Analytics;

          const sessionStartedAt = Date.now();
          yield* analytics.capture("session:started", {
            mode: "headless",
            skip_planning: false,
            browser_headed: options.headed,
          });

          const isGitHubActions =
            (yield* Config.string("GITHUB_ACTIONS").pipe(Config.withDefault(""))) !== "";
          const isJsonOutput = options.output === "json";

          const timeoutMs = Option.getOrUndefined(options.timeoutMs);
          const ciReporter = createCiReporter({
            version: VERSION,
            agent: options.agent,
            timeoutMs,
            isGitHubActions,
          });

          if (!isJsonOutput) {
            ciReporter.header();
            ciReporter.groupOpen();
          }

          const runStartedAt = Date.now();
          let lastOutputAt = Date.now();

          if (options.ci && !isJsonOutput) {
            yield* Effect.acquireRelease(
              Effect.sync(() =>
                setInterval(() => {
                  const now = Date.now();
                  if (now - lastOutputAt >= CI_HEARTBEAT_INTERVAL_MS) {
                    ciReporter.heartbeat(now - runStartedAt);
                    lastOutputAt = now;
                  }
                }, CI_HEARTBEAT_INTERVAL_MS),
              ),
              (interval) => Effect.sync(() => clearInterval(interval)),
            );
          }

          yield* analytics.capture("run:started", { plan_id: "direct" });
          const seenEvents = new Set<string>();
          const printNewEvents = (executed: ExecutedTestPlan) => {
            if (isJsonOutput) return;
            for (const event of executed.events) {
              if (seenEvents.has(event.id)) continue;
              seenEvents.add(event.id);
              lastOutputAt = Date.now();
              switch (event._tag) {
                case "RunStarted":
                  ciReporter.planTitle(event.plan.title, Option.getOrUndefined(event.plan.baseUrl));
                  break;
                case "StepStarted":
                  ciReporter.stepStarted(event.title);
                  break;
                case "StepCompleted": {
                  const step = executed.steps.find((step) => step.id === event.stepId);
                  const elapsed = step ? getStepElapsedMs(step) : undefined;
                  ciReporter.stepCompleted(event.summary, elapsed);
                  break;
                }
                case "StepFailed": {
                  const failedStep = executed.steps.find((step) => step.id === event.stepId);
                  const failedTitle = failedStep?.title ?? event.stepId;
                  const failedElapsed = failedStep ? getStepElapsedMs(failedStep) : undefined;
                  ciReporter.stepFailed(failedTitle, event.message, failedElapsed);
                  break;
                }
                case "StepSkipped": {
                  const skippedStep = executed.steps.find((step) => step.id === event.stepId);
                  const skippedTitle = skippedStep?.title ?? event.stepId;
                  ciReporter.stepSkipped(skippedTitle, event.reason);
                  break;
                }
              }
            }
          };

          const executeStream = executor
            .execute({
              changesFor: options.changesFor,
              instruction: options.instruction,
              isHeadless: !options.headed,
              cookieBrowserKeys: [],
              baseUrl: options.baseUrl,
            })
            .pipe(
              Stream.tap((executed) => Effect.sync(() => printNewEvents(executed))),
              Stream.runLast,
              Effect.map((option) =>
                Option.getOrElse(
                  option,
                  () =>
                    new ExecutedTestPlan({
                      id: "" as never,
                      changesFor: options.changesFor,
                      currentBranch: "",
                      diffPreview: "",
                      fileStats: [],
                      instruction: options.instruction,
                      baseUrl: undefined as never,
                      isHeadless: !options.headed,
                      cookieBrowserKeys: [],
                      testCoverage: Option.none(),
                      title: options.instruction,
                      rationale: "Direct execution",
                      steps: [],
                      events: [],
                    }),
                )
                  .finalizeTextBlock()
                  .synthesizeRunFinished(),
              ),
            );

          const executeWithTimeout =
            timeoutMs !== undefined
              ? executeStream.pipe(
                  Effect.timeoutOrElse({
                    duration: `${timeoutMs} millis`,
                    onTimeout: () => Effect.fail(new ExpectTimeoutError({ timeoutMs })),
                  }),
                )
              : executeStream;

          const finalExecuted = yield* executeWithTimeout.pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                if (!isJsonOutput) ciReporter.groupClose();
              }),
            ),
            Effect.catchTag("ExpectTimeoutError", (error) => {
              if (isJsonOutput) {
                const resultOutput = new CiResultOutput({
                  version: VERSION,
                  status: "failed" as const,
                  title: options.instruction,
                  duration_ms: error.timeoutMs,
                  steps: [],
                  artifacts: {},
                  summary: `Timed out after ${formatElapsedTime(error.timeoutMs)}`,
                });
                const jsonString = JSON.stringify(
                  Schema.encodeSync(CiResultOutput)(resultOutput),
                  undefined,
                  2,
                );
                process.stdout.write(jsonString + "\n");
              } else {
                ciReporter.timeoutError(error.timeoutMs);
              }
              return Effect.sync(() => process.exit(1));
            }),
          );

          printNewEvents(finalExecuted);

          if (!isJsonOutput) {
            ciReporter.groupClose();
          }

          const report = yield* reporter.report(finalExecuted);

          const updatedReport = yield* Effect.gen(function* () {
            if (options.noPr) {
              yield* Effect.logInfo("PR creation skipped", { reason: "--no-pr flag" });
              return report;
            }

            const currentBranch = finalExecuted.currentBranch;
            if (!currentBranch) return report;

            const mainBranch = Match.value(finalExecuted.changesFor).pipe(
              Match.tagsExhaustive({
                Branch: ({ mainBranch }) => mainBranch,
                Changes: ({ mainBranch }) => mainBranch,
                WorkingTree: () => undefined,
                Commit: () => undefined,
              }),
            );

            if (!mainBranch) {
              yield* Effect.logInfo("PR creation skipped", {
                reason: "no base branch for WorkingTree/Commit mode",
              });
              return report;
            }

            if (currentBranch === mainBranch) {
              yield* Effect.logInfo("PR creation skipped", { reason: "on base branch" });
              return report;
            }

            const github = yield* Github;
            const cwd = process.cwd();

            yield* Effect.logInfo("Looking up existing PR", { currentBranch });
            const existingPr = yield* github.findPullRequest(cwd, {
              _tag: "Branch",
              branchName: currentBranch,
            });

            if (Option.isSome(existingPr)) {
              yield* Effect.logInfo("Existing PR found, skipping creation", {
                prNumber: existingPr.value.number,
                prUrl: existingPr.value.url,
              });
              return new TestReport({ ...report, pullRequest: existingPr });
            }

            if (report.status !== "passed") {
              yield* Effect.logInfo("PR creation skipped", { reason: "tests failed" });
              return report;
            }

            const git = yield* Git;
            yield* Effect.logInfo("Pushing branch to remote", { currentBranch });
            yield* git.pushBranch(currentBranch);

            const { title, body } = buildPrDescription(finalExecuted, report);
            yield* Effect.logInfo("Creating pull request", { title, baseBranch: mainBranch });
            const prUrl = yield* github.createPullRequest(cwd, {
              title,
              body,
              base: mainBranch,
            });

            const pathSegments = new URL(prUrl).pathname.split("/").filter(Boolean);
            const prNumber = parseInt(pathSegments[pathSegments.length - 1] ?? "0", 10);
            if (Number.isNaN(prNumber)) {
              yield* Effect.logWarning("Could not parse PR number from URL", { prUrl });
            }
            const pullRequest = new PullRequest({
              number: Number.isNaN(prNumber) ? 0 : prNumber,
              url: prUrl,
              title,
              headRefName: currentBranch,
            });

            if (!isJsonOutput) {
              process.stdout.write(`\nPull request created: ${prUrl}\n`);
            }

            yield* Effect.logInfo("Pull request created", {
              prNumber: pullRequest.number,
              prUrl,
            });
            return new TestReport({ ...report, pullRequest: Option.some(pullRequest) });
          }).pipe(
            Effect.provide(Github.layer),
            Effect.catchTag("GitError", (error) => {
              if (!isJsonOutput) {
                const branch = finalExecuted.currentBranch || "unknown";
                process.stderr.write(
                  `Warning: Failed to push branch '${branch}' to remote: ${error.message}. Push manually with \`git push -u origin ${branch}\`.\n`,
                );
              }
              return Effect.succeed(report);
            }),
            Effect.catchTag("GitHubCommandError", (error) => {
              if (!isJsonOutput) {
                const cause = String(error.cause);
                const message = cause.includes("ENOENT")
                  ? "GitHub CLI (gh) is not installed. Install it from https://cli.github.com to enable auto PR creation."
                  : cause.includes("not logged in")
                    ? "Not authenticated with GitHub CLI. Run `gh auth login` to enable auto PR creation."
                    : `PR creation failed: ${error.message}`;
                process.stderr.write(`Warning: ${message}\n`);
              }
              return Effect.succeed(report);
            }),
          );

          const statuses = updatedReport.stepStatuses;
          const passedCount = updatedReport.steps.filter(
            (step) => statuses.get(step.id)?.status === "passed",
          ).length;
          const failedCount = updatedReport.steps.filter(
            (step) => statuses.get(step.id)?.status === "failed",
          ).length;
          const skippedCount = updatedReport.steps.filter(
            (step) => statuses.get(step.id)?.status === "skipped",
          ).length;
          const totalDurationMs = getTotalElapsedMs(updatedReport.steps);

          yield* analytics.capture("run:completed", {
            plan_id: finalExecuted.id ?? "direct",
            passed: passedCount,
            failed: failedCount,
            step_count: finalExecuted.steps.length,
            file_count: 0,
            duration_ms: Date.now() - runStartedAt,
          });

          yield* analytics.capture("session:ended", {
            session_ms: Date.now() - sessionStartedAt,
          });
          yield* analytics.flush;

          const artifacts = extractCloseArtifacts(finalExecuted.events);

          let generatedVideoPath: string | undefined;
          if (artifacts.replaySessionPath && artifacts.replaySessionPath.endsWith(".ndjson")) {
            const latestJsonPath = artifacts.replaySessionPath.replace(/\.ndjson$/, "-latest.json");
            const videoOutputPath = artifacts.replaySessionPath.replace(/\.ndjson$/, ".mp4");
            const rrvideo = yield* RrVideo;
            generatedVideoPath = yield* rrvideo
              .convert({
                inputPath: latestJsonPath,
                outputPath: videoOutputPath,
                skipInactive: true,
                speed: 1,
              })
              .pipe(
                Effect.catchTag("RrVideoConvertError", (error) =>
                  Effect.sync(() => {
                    if (!isJsonOutput) {
                      process.stderr.write(`Warning: video generation failed: ${error.message}\n`);
                    }
                    return undefined;
                  }),
                ),
              );
          }

          const effectiveVideoPath = generatedVideoPath ?? artifacts.videoPath;

          if (!isJsonOutput) {
            ciReporter.summary(
              passedCount,
              failedCount,
              skippedCount,
              updatedReport.steps.length,
              totalDurationMs,
            );
            ciReporter.artifacts(
              effectiveVideoPath,
              artifacts.localReplayUrl,
              artifacts.screenshotPaths,
            );
            for (const screenshotPath of artifacts.screenshotPaths) {
              process.stdout.write(`Screenshot: ${screenshotPath}\n`);
            }
          }

          if (isGitHubActions) {
            yield* writeGhaOutputs(updatedReport.status, effectiveVideoPath, artifacts.replayPath);
            yield* writeGhaStepSummary(
              updatedReport.toPlainText,
              updatedReport.status,
              effectiveVideoPath,
              artifacts.replayPath,
            );

            yield* Effect.gen(function* () {
              const github = yield* Github;
              const cwd = process.cwd();
              const currentBranch = finalExecuted.currentBranch;
              if (!currentBranch) return;

              const pullRequest = Option.isSome(updatedReport.pullRequest)
                ? updatedReport.pullRequest
                : yield* github.findPullRequest(cwd, {
                    _tag: "Branch",
                    branchName: currentBranch,
                  });
              if (Option.isNone(pullRequest)) return;

              const statusEmoji = updatedReport.status === "passed" ? "\u2705" : "\u274c";
              const statusLabel = updatedReport.status === "passed" ? "Passed" : "Failed";
              const escapeTableCell = (text: string) =>
                text.replace(/\|/g, "\\|").replace(/\n/g, " ");
              const stepRows = updatedReport.steps
                .map((step) => {
                  const entry = statuses.get(step.id);
                  const stepStatus = entry?.status ?? "not-run";
                  const stepIcon =
                    stepStatus === "passed"
                      ? "\u2713"
                      : stepStatus === "failed"
                        ? "\u2717"
                        : stepStatus === "skipped"
                          ? "\u2192"
                          : "\u2013";
                  const stepSummary = entry?.summary ?? "";
                  const stepTime = getStepElapsedMs(step);
                  const timeLabel = stepTime !== undefined ? formatElapsedTime(stepTime) : "-";
                  const statusCell =
                    stepStatus === "failed"
                      ? `${stepIcon} ${escapeTableCell(stepSummary)}`
                      : stepIcon;
                  return `| ${escapeTableCell(step.title)} | ${statusCell} | ${timeLabel} |`;
                })
                .join("\n");

              const videoSection = effectiveVideoPath
                ? `\n**Video:** see workflow artifacts\n`
                : "";

              const maxBacktickRun = (updatedReport.toPlainText.match(/`+/g) ?? []).reduce(
                (max, run) => Math.max(max, run.length),
                2,
              );
              const fence = "`".repeat(maxBacktickRun + 1);

              const commentBody = [
                COMMENT_MARKER,
                `## expect test results`,
                "",
                `**${statusEmoji} ${statusLabel}** \u2014 ${updatedReport.steps.length} step${updatedReport.steps.length === 1 ? "" : "s"} in ${formatElapsedTime(totalDurationMs)}`,
                "",
                "| Step | Status | Time |",
                "|------|--------|------|",
                stepRows,
                videoSection,
                "<details><summary>Full output</summary>",
                "",
                fence,
                updatedReport.toPlainText,
                fence,
                "",
                "</details>",
              ].join("\n");

              yield* github.upsertComment(cwd, pullRequest.value, COMMENT_MARKER, commentBody);
            }).pipe(
              Effect.provide(Github.layer),
              Effect.catchTag("GitHubCommandError", (error) =>
                Effect.logWarning("PR comment failed", { error: error.message }),
              ),
            );
          }

          if (isJsonOutput) {
            const stepResults = updatedReport.steps.map((step) => {
              const entry = statuses.get(step.id);
              const stepStatus = entry?.status ?? ("not-run" as const);
              const elapsed = getStepElapsedMs(step);
              return new CiStepResult({
                title: step.title,
                status: stepStatus,
                ...(elapsed !== undefined ? { duration_ms: elapsed } : {}),
                ...(stepStatus === "failed" && entry?.summary ? { error: entry.summary } : {}),
              });
            });

            const summaryParts = [`${passedCount} passed`, `${failedCount} failed`];
            if (skippedCount > 0) summaryParts.push(`${skippedCount} skipped`);
            const summaryText = `${summaryParts.join(", ")} out of ${updatedReport.steps.length} step${updatedReport.steps.length === 1 ? "" : "s"}`;

            const resultOutput = new CiResultOutput({
              version: VERSION,
              status: updatedReport.status,
              title: updatedReport.title,
              duration_ms: totalDurationMs,
              steps: stepResults,
              artifacts: {
                ...(effectiveVideoPath ? { video: effectiveVideoPath } : {}),
                ...(artifacts.replayPath ? { replay: artifacts.replayPath } : {}),
                ...(artifacts.screenshotPaths.length > 0
                  ? { screenshots: [...artifacts.screenshotPaths] }
                  : {}),
              },
              summary: summaryText,
            });

            const jsonString = JSON.stringify(
              Schema.encodeSync(CiResultOutput)(resultOutput),
              undefined,
              2,
            );
            process.stdout.write(jsonString + "\n");
          }

          yield* Effect.promise(() => playSound());
          return updatedReport.status;
        }).pipe(Effect.provide(layerCli({ verbose: options.verbose, agent: options.agent }))),
      ),
    ),
  ).then((status) => {
    process.exit(status === "passed" ? 0 : 1);
  });
