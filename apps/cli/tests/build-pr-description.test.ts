import { describe, expect, it } from "vite-plus/test";
import { DateTime, Option } from "effect";
import {
  ChangesFor,
  DraftId,
  ExecutedTestPlan,
  FileStat,
  PlanId,
  RunFinished,
  StepCompleted,
  StepFailed,
  StepId,
  TestPlanStep,
  TestReport,
} from "@expect/shared/models";
import { buildPrDescription } from "../src/utils/build-pr-description";

const makeDateTime = (epochMs: number) => DateTime.makeUnsafe(new Date(epochMs));

const makeStep = (
  overrides: Partial<{
    id: string;
    title: string;
    status: "passed" | "failed" | "skipped" | "pending";
    startedAt: Option.Option<DateTime.Utc>;
    endedAt: Option.Option<DateTime.Utc>;
  }> = {},
): TestPlanStep =>
  new TestPlanStep({
    id: StepId.makeUnsafe(overrides.id ?? "step-01"),
    title: overrides.title ?? "Test step",
    instruction: "Do something",
    expectedOutcome: "Something happens",
    routeHint: Option.none(),
    status: overrides.status ?? "passed",
    summary: Option.none(),
    startedAt: overrides.startedAt ?? Option.some(makeDateTime(0)),
    endedAt: overrides.endedAt ?? Option.some(makeDateTime(5000)),
  });

const makeExecuted = (
  overrides: Partial<{
    instruction: string;
    fileStats: readonly FileStat[];
    steps: readonly TestPlanStep[];
    events: readonly any[];
  }> = {},
): ExecutedTestPlan =>
  new ExecutedTestPlan({
    id: PlanId.makeUnsafe("plan-01") as any,
    changesFor: ChangesFor.makeUnsafe({ _tag: "WorkingTree" }),
    currentBranch: "feat/my-feature",
    diffPreview: "",
    fileStats: (overrides.fileStats as any) ?? [],
    instruction: overrides.instruction ?? "verify the login page works",
    baseUrl: Option.none(),
    isHeadless: true,
    cookieBrowserKeys: [],
    testCoverage: Option.none(),
    title: overrides.instruction ?? "verify the login page works",
    rationale: "Test rationale",
    steps: (overrides.steps as any) ?? [],
    events: (overrides.events as any) ?? [],
  });

const makeReport = (
  overrides: Partial<{
    instruction: string;
    fileStats: readonly FileStat[];
    steps: readonly TestPlanStep[];
    events: readonly any[];
  }> = {},
): { executed: ExecutedTestPlan; report: TestReport } => {
  const executed = makeExecuted(overrides);
  const report = new TestReport({
    ...executed,
    summary: "Test summary",
    screenshotPaths: [],
    pullRequest: Option.none(),
    testCoverageReport: Option.none(),
  });
  return { executed, report };
};

describe("buildPrDescription", () => {
  describe("title", () => {
    it("includes instruction, file count, and step count", () => {
      const steps = [
        makeStep({ id: "s1", title: "Step 1" }),
        makeStep({ id: "s2", title: "Step 2" }),
      ];
      const events = [
        new StepCompleted({ stepId: StepId.makeUnsafe("s1"), summary: "ok" }),
        new StepCompleted({ stepId: StepId.makeUnsafe("s2"), summary: "ok" }),
        new RunFinished({ status: "passed", summary: "done" }),
      ];
      const fileStats = [
        new FileStat({ relativePath: "src/app.ts", added: 10, removed: 2 }),
        new FileStat({ relativePath: "src/lib.ts", added: 5, removed: 0 }),
        new FileStat({ relativePath: "src/util.ts", added: 3, removed: 1 }),
      ];
      const { executed, report } = makeReport({ steps, events, fileStats });
      const result = buildPrDescription(executed, report);

      expect(result.title).toContain("test(expect):");
      expect(result.title).toContain("3 files");
      expect(result.title).toContain("2 steps passed");
    });

    it("shows failed count when steps fail", () => {
      const steps = [
        makeStep({ id: "s1", title: "Step 1" }),
        makeStep({ id: "s2", title: "Step 2" }),
      ];
      const events = [
        new StepCompleted({ stepId: StepId.makeUnsafe("s1"), summary: "ok" }),
        new StepFailed({ stepId: StepId.makeUnsafe("s2"), message: "oops" }),
        new RunFinished({ status: "failed", summary: "done" }),
      ];
      const { executed, report } = makeReport({ steps, events });
      const result = buildPrDescription(executed, report);

      expect(result.title).toContain("1 passed, 1 failed");
    });

    it("truncates long titles to 72 characters", () => {
      const longInstruction =
        "verify that the extremely long user registration flow with email confirmation and password reset works correctly end to end";
      const { executed, report } = makeReport({ instruction: longInstruction });
      const result = buildPrDescription(executed, report);

      expect(result.title.length).toBeLessThanOrEqual(72);
      expect(result.title).toMatch(/…$/);
    });

    it("singular file/step when count is 1", () => {
      const steps = [makeStep({ id: "s1", title: "Step 1" })];
      const events = [
        new StepCompleted({ stepId: StepId.makeUnsafe("s1"), summary: "ok" }),
        new RunFinished({ status: "passed", summary: "done" }),
      ];
      const fileStats = [new FileStat({ relativePath: "src/app.ts", added: 1, removed: 0 })];
      const { executed, report } = makeReport({ steps, events, fileStats });
      const result = buildPrDescription(executed, report);

      expect(result.title).toContain("1 file,");
      expect(result.title).toContain("1 step passed");
    });
  });

  describe("body", () => {
    it("includes file stats section", () => {
      const fileStats = [
        new FileStat({ relativePath: "src/app.ts", added: 10, removed: 2 }),
      ];
      const { executed, report } = makeReport({ fileStats });
      const result = buildPrDescription(executed, report);

      expect(result.body).toContain("## Changes");
      expect(result.body).toContain("src/app.ts");
      expect(result.body).toContain("+10");
      expect(result.body).toContain("-2");
    });

    it("shows 'No file changes' when fileStats is empty", () => {
      const { executed, report } = makeReport({ fileStats: [] });
      const result = buildPrDescription(executed, report);

      expect(result.body).toContain("No file changes");
    });

    it("includes test results table", () => {
      const steps = [
        makeStep({ id: "s1", title: "Check login" }),
        makeStep({ id: "s2", title: "Check logout" }),
      ];
      const events = [
        new StepCompleted({ stepId: StepId.makeUnsafe("s1"), summary: "ok" }),
        new StepFailed({ stepId: StepId.makeUnsafe("s2"), message: "failed" }),
        new RunFinished({ status: "failed", summary: "done" }),
      ];
      const { executed, report } = makeReport({ steps, events });
      const result = buildPrDescription(executed, report);

      expect(result.body).toContain("## Test Results");
      expect(result.body).toContain("Check login");
      expect(result.body).toContain("Check logout");
      expect(result.body).toContain("| Step | Status | Time |");
    });

    it("includes summary section with pass/fail status", () => {
      const steps = [makeStep({ id: "s1", title: "Step 1" })];
      const events = [
        new StepCompleted({ stepId: StepId.makeUnsafe("s1"), summary: "ok" }),
        new RunFinished({ status: "passed", summary: "done" }),
      ];
      const { executed, report } = makeReport({ steps, events });
      const result = buildPrDescription(executed, report);

      expect(result.body).toContain("## Summary");
      expect(result.body).toContain("Passed");
    });
  });
});
