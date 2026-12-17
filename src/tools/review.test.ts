import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { SecondOpinionInputSchema, executeReview } from "./review.js";
import type { Job } from "../run.js";
import { createTempDir, cleanupTempDir, createProjectStructure } from "../test-utils.js";

const mockConfigState = vi.hoisted(() => ({ maxContextTokens: 100000, reviewsDir: "second-opinions" }));

vi.mock("../config.js", () => ({
  loadConfig: () => ({
    codexModel: "gpt-6.3-astra",
    agyModel: "gemini-4-neon-xhigh",
    maxContextTokens: mockConfigState.maxContextTokens,
    reviewsDir: mockConfigState.reviewsDir,
  }),
  loadReviewInstructions: () => "# Review Instructions\nBe constructive.",
  getClaudeProjectsDir: () => "/mock/projects",
}));

beforeEach(() => {
  mockConfigState.maxContextTokens = 100000;
});

/** Narrow options: only the named files, no conversation or discovery. */
const only = (projectPath: string, files: string[]) => ({
  projectPath,
  includeFiles: files,
  includeConversation: false,
  includeDependencies: false,
  includeDependents: false,
  includeTests: false,
  includeTypes: false,
  allowExternalFiles: false,
  dryRun: false,
});

async function prepare(provider: "codex" | "gemini" | "consensus", projectPath: string, extra = {}) {
  const result = await executeReview({ provider, ...only(projectPath, ["src/index.ts"]), ...extra });
  if (result.dryRun) throw new Error("expected a prepared review");
  const job = JSON.parse(
    fs.readFileSync(path.join(path.dirname(result.verifiedFile), "job.json"), "utf-8")
  ) as Job;
  const prompt = (r: string) => fs.readFileSync(path.join(job.workDir, `${r}.prompt.md`), "utf-8");
  const seed = (): Record<string, string> =>
    JSON.parse(fs.readFileSync(path.join(job.workDir, "gemini.files.json"), "utf-8"));
  return { result, job, prompt, seed };
}

describe("SecondOpinionInputSchema", () => {
  it("validates minimal required fields", () => {
    const input = {
      provider: "gemini",
      projectPath: "/test/project",
    };

    const result = SecondOpinionInputSchema.parse(input);

    expect(result.provider).toBe("gemini");
    expect(result.projectPath).toBe("/test/project");
  });

  it("applies default values", () => {
    const input = {
      provider: "openai",
      projectPath: "/test/project",
    };

    const result = SecondOpinionInputSchema.parse(input);

    expect(result.provider).toBe("codex");
    expect(result.includeConversation).toBe(true);
    expect(result.includeDependencies).toBe(true);
    expect(result.includeDependents).toBe(true);
    expect(result.includeTests).toBe(true);
    expect(result.includeTypes).toBe(true);
    // No schema default: an omitted maxInputTokens must fall through to the
    // MAX_CONTEXT_TOKENS config in executeReview, which a zod default here
    // used to shadow.
    expect(result.maxInputTokens).toBeUndefined();
    expect(result.allowExternalFiles).toBe(false);
    expect(result.dryRun).toBe(false);
  });

  it("validates provider enum", () => {
    const validGemini = SecondOpinionInputSchema.safeParse({
      provider: "gemini",
      projectPath: "/test",
    });
    const validCodex = SecondOpinionInputSchema.safeParse({
      provider: "codex",
      projectPath: "/test",
    });
    const validConsensus = SecondOpinionInputSchema.safeParse({
      provider: "consensus",
      projectPath: "/test",
    });
    const validOpenai = SecondOpinionInputSchema.safeParse({
      provider: "openai",
      projectPath: "/test",
    });
    const invalid = SecondOpinionInputSchema.safeParse({
      provider: "invalid",
      projectPath: "/test",
    });

    expect(validGemini.success).toBe(true);
    expect(validCodex.success).toBe(true);
    expect(validConsensus.success).toBe(true);
    expect(validOpenai.success).toBe(true);
    if (validOpenai.success) {
      expect(validOpenai.data.provider).toBe("codex");
    }
    expect(invalid.success).toBe(false);
  });

  it("accepts optional task parameter", () => {
    const input = {
      provider: "gemini",
      projectPath: "/test",
      task: "Analyze security vulnerabilities",
    };

    const result = SecondOpinionInputSchema.parse(input);

    expect(result.task).toBe("Analyze security vulnerabilities");
  });

  it("accepts optional includeFiles array", () => {
    const input = {
      provider: "gemini",
      projectPath: "/test",
      includeFiles: ["src/index.ts", "lib/utils.ts"],
    };

    const result = SecondOpinionInputSchema.parse(input);

    expect(result.includeFiles).toEqual(["src/index.ts", "lib/utils.ts"]);
  });

  it("accepts optional focusAreas array", () => {
    const input = {
      provider: "gemini",
      projectPath: "/test",
      focusAreas: ["Security", "Performance"],
    };

    const result = SecondOpinionInputSchema.parse(input);

    expect(result.focusAreas).toEqual(["Security", "Performance"]);
  });

  it("accepts all optional parameters", () => {
    const input = {
      provider: "codex",
      projectPath: "/test",
      task: "Review code",
      sessionId: "abc-123",
      includeFiles: ["file.ts"],
      allowExternalFiles: true,
      includeConversation: false,
      includeDependencies: false,
      includeDependents: false,
      includeTests: false,
      includeTypes: false,
      maxInputTokens: 50000,
      sessionName: "custom-name",
      focusAreas: ["Errors"],
      dryRun: true,
    };

    const result = SecondOpinionInputSchema.parse(input);

    expect(result.task).toBe("Review code");
    expect(result.allowExternalFiles).toBe(true);
    expect(result.includeConversation).toBe(false);
    expect(result.maxInputTokens).toBe(50000);
    expect(result.dryRun).toBe(true);
  });
});

describe("executeReview - projectPath validation", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("review-validation");
    createProjectStructure(tmpDir, {
      "src/index.ts": "export const main = 1;",
    });
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  it("throws on relative projectPath", async () => {
    await expect(
      executeReview({
        provider: "gemini",
        projectPath: "relative/path",
        includeConversation: false,
        includeDependencies: false,
        includeDependents: false,
        includeTests: false,
        includeTypes: false,
        dryRun: true,
      })
    ).rejects.toThrow("projectPath must be absolute");
  });

  it("rejects the project itself as the reviews folder, even in a dry run", async () => {
    mockConfigState.reviewsDir = ".";
    try {
      await expect(
        executeReview({ provider: "gemini", projectPath: process.cwd(), includeConversation: false, dryRun: true })
      ).rejects.toThrow("not the project itself");
    } finally {
      mockConfigState.reviewsDir = "second-opinions";
    }
  });

  it("throws on path traversal in projectPath", async () => {
    await expect(
      executeReview({
        provider: "gemini",
        projectPath: "/valid/path/../../../etc",
        includeConversation: false,
        includeDependencies: false,
        includeDependents: false,
        includeTests: false,
        includeTypes: false,
        dryRun: true,
      })
    ).rejects.toThrow("path traversal");
  });

  it("throws on non-existent projectPath", async () => {
    await expect(
      executeReview({
        provider: "gemini",
        projectPath: "/nonexistent/project/path",
        includeConversation: false,
        includeDependencies: false,
        includeDependents: false,
        includeTests: false,
        includeTypes: false,
        dryRun: true,
      })
    ).rejects.toThrow("does not exist");
  });

  it("throws when projectPath is a file", async () => {
    await expect(
      executeReview({
        provider: "gemini",
        projectPath: path.join(tmpDir, "src/index.ts"),
        includeConversation: false,
        includeDependencies: false,
        includeDependents: false,
        includeTests: false,
        includeTypes: false,
        dryRun: true,
      })
    ).rejects.toThrow("not a directory");
  });

  it("accepts valid absolute directory path", async () => {
    // This should not throw (validation passes)
    const result = await executeReview({
      provider: "gemini",
      projectPath: tmpDir,
      includeConversation: false,
      includeDependencies: false,
      includeDependents: false,
      includeTests: false,
      includeTypes: false,
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
  });
});

describe("executeReview - dry run mode", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("review-dryrun");
    createProjectStructure(tmpDir, {
      "src/index.ts": "export const main = 1;",
      "src/utils.ts": "export const util = 1;",
    });
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  it("returns dry run result without calling provider", async () => {
    const result = await executeReview({
      provider: "gemini",
      projectPath: tmpDir,
      includeFiles: ["src/index.ts"],
      includeConversation: false,
      includeDependencies: false,
      includeDependents: false,
      includeTests: false,
      includeTypes: false,
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.provider).toBe("gemini");
    expect(result.summary).toBeDefined();
    expect(result.totalTokens).toBeGreaterThan(0);
  });

  it("includes egress summary in dry run", async () => {
    const result = await executeReview({
      provider: "gemini",
      projectPath: tmpDir,
      includeFiles: ["src/index.ts", "src/utils.ts"],
      includeConversation: false,
      includeDependencies: false,
      includeDependents: false,
      includeTests: false,
      includeTypes: false,
      dryRun: true,
    });

    if (!result.dryRun) throw new Error("Expected dry run");

    expect(result.summary.projectFilesSent).toBeGreaterThan(0);
    expect(result.summary.projectFilePaths.length).toBeGreaterThan(0);
  });

  it("does not create output files in dry run", async () => {
    const outputDir = path.join(tmpDir, "second-opinions");

    await executeReview({
      provider: "gemini",
      projectPath: tmpDir,
      includeFiles: ["src/index.ts"],
      includeConversation: false,
      includeDependencies: false,
      includeDependents: false,
      includeTests: false,
      includeTypes: false,
      dryRun: true,
    });

    // Output directory should not be created in dry run
    expect(fs.existsSync(outputDir)).toBe(false);
  });
});

describe("executeReview - prepared review", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("review-prepare");
    createProjectStructure(tmpDir, {
      "src/index.ts": "export const main = 1;",
      "CLAUDE.md": "# Rules\n- Prefer the shortest expression.",
    });
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  it("writes both prompts, a slotted review file, the job, and the egress manifest", async () => {
    const { result, job } = await prepare("consensus", tmpDir, { sessionName: "slots" });

    expect(job.reviewers).toEqual(["codex", "gemini"]);
    expect(job.codexModel).toBe("gpt-6.3-astra");
    expect(job.agyModel).toBe("gemini-4-neon-xhigh");
    expect(result.models).toBe("Codex gpt-6.3-astra + Gemini gemini-4-neon-xhigh; Gemini gemini-4-neon-xhigh writes it up");
    const review = fs.readFileSync(result.reviewFile, "utf-8");
    for (const name of ["review", "verified", "codex", "gemini"]) {
      expect(review).toContain(`<!-- second-opinion:${name} -->`);
    }
    expect(review).toContain(job.timestamp);
    expect(fs.readFileSync(path.join(job.workDir, "review.template.md"), "utf-8")).toBe(review);
    expect(fs.existsSync(result.egressManifestFile)).toBe(true);
    expect(fs.existsSync(result.verifiedFile)).toBe(false);
  });

  it("gives both reviewers a reading list, and Gemini redacted copies to read", async () => {
    const { prompt, seed } = await prepare("consensus", tmpDir, { sessionName: "contents" });

    expect(prompt("codex")).toMatch(/^- src\/index\.ts$/m);
    expect(prompt("codex")).toContain("read-only sandbox");
    expect(prompt("gemini")).toMatch(/^- src\/index\.ts$/m);
    expect(prompt("gemini")).toContain("redacted copies");
    expect(prompt("gemini")).toContain("You are Gemini acting as an external reviewer.");
    for (const r of ["codex", "gemini"]) expect(prompt(r)).not.toContain("export const main = 1;");
    expect(seed()["src/index.ts"]).toBe("export const main = 1;");
  });

  it("sends the project's rule files with the bundle", async () => {
    const { prompt, seed } = await prepare("gemini", tmpDir, { sessionName: "rules" });

    expect(prompt("gemini")).toMatch(/^- CLAUDE\.md/m);
    expect(seed()["CLAUDE.md"]).toContain("Prefer the shortest expression.");
  });

  it("seeds outside files at their own absolute paths, never above the folder", async () => {
    const outside = fs.realpathSync(createTempDir("review-outside"));
    createProjectStructure(outside, { "lib/x.ts": "near", "deep/lib/x.ts": "far" });
    createProjectStructure(tmpDir, { "external/lib/x.ts": "own" });
    const near = path.join(outside, "lib/x.ts");
    const far = path.join(outside, "deep/lib/x.ts");
    const { prompt, seed } = await prepare("gemini", tmpDir, {
      sessionName: "external",
      includeFiles: ["external/lib/x.ts", near, far],
      allowExternalFiles: true,
    });
    cleanupTempDir(outside);

    expect(seed()).toMatchObject({
      "external/lib/x.ts": "own",
      [`.second-opinion/external${near}`]: "near",
      [`.second-opinion/external${far}`]: "far",
    });
    expect(prompt("gemini")).toContain(`- .second-opinion/external${far}`);
    expect(Object.keys(seed()).some((p) => p.split("/").includes(".."))).toBe(false);
  });

  it("lists omitted files at paths inside Gemini's folder", async () => {
    const outside = createTempDir("review-blocked");
    fs.writeFileSync(path.join(outside, "notes.md"), "private");
    createProjectStructure(tmpDir, { ".env": "SECRET=1" });
    const { prompt } = await prepare("gemini", tmpDir, {
      sessionName: "omitted",
      includeFiles: ["src/index.ts", ".env", path.join(outside, "notes.md")],
    });
    cleanupTempDir(outside);

    expect(prompt("gemini")).toMatch(/^- \.env$/m);
    expect(prompt("gemini")).toMatch(/^- \.second-opinion\/external\/\S+\/notes\.md$/m);
    expect(prompt("gemini")).not.toMatch(/^- \.\.\//m);
  });

  it("runs only the named reviewer and maps the openai alias to Codex", async () => {
    const { job } = await prepare(SecondOpinionInputSchema.parse({ provider: "openai", projectPath: tmpDir }).provider as "codex", tmpDir, { sessionName: "alias" });

    expect(job.reviewers).toEqual(["codex"]);
  });

  it("quotes paths in the runner commands", async () => {
    const spaced = createTempDir("review dir $HOME");
    createProjectStructure(spaced, { "src/index.ts": "export const main = 1;" });
    try {
      const { result } = await prepare("codex", spaced, { sessionName: "quoted" });
      const jobFile = path.join(path.dirname(result.verifiedFile), "job.json");

      expect(result.reviewCommand).toMatch(/^node '.+run\.js' review '.+'$/);
      expect(result.reviewCommand).toContain(`'${jobFile}'`);
      expect(result.writeCommand).toContain(" write ");
    } finally {
      cleanupTempDir(spaced);
    }
  });
});

describe("executeReview - Codex prompt limit", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("review-codex-limit");
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: tmpDir });
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: tmpDir });
    createProjectStructure(tmpDir, { "src/index.ts": "export const main = 1;\n".repeat(45_000) });
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  it("refuses a review whose Codex prompt codex exec would reject", async () => {
    await expect(prepare("codex", tmpDir, { maxInputTokens: 2_000_000 })).rejects.toThrow(
      "Lower maxInputTokens"
    );
    expect(fs.existsSync(path.join(tmpDir, "second-opinions"))).toBe(false);
  });
});

describe("executeReview - replacement task prompt", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("review-task-prompt-test");
    createProjectStructure(tmpDir, { "src/index.ts": "export const main = 1;" });
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  it("omits review methodology and language hints from task prompts", async () => {
    const { result, job, prompt } = await prepare("codex", tmpDir, {
      task: "Write a migration guide for these changes.",
      sessionName: "task-prompt",
    });
    const text = prompt("codex");

    expect(job.task).toBe(true);
    expect(text).toContain("Write a migration guide");
    expect(text).toContain("Ground every claim");
    expect(text).toContain("# External Task Handoff");
    expect(text).not.toContain("acting as an external reviewer");
    expect(text).not.toContain("# Review Instructions");
    expect(text).not.toContain("<language-hints>");
    expect(text).not.toContain("Report only issues you can verify");
    expect(fs.readFileSync(result.reviewFile, "utf-8")).toContain("## Result");
  });

  it("keeps methodology and language hints in review prompts", async () => {
    const { prompt } = await prepare("codex", tmpDir, { sessionName: "review-prompt" });
    const text = prompt("codex");

    expect(text).toContain("# Review Instructions");
    expect(text).toContain("<language-hints>");
    expect(text).toContain("Report only issues you can verify");
    expect(text).toContain("# External Review Handoff");
  });
});

describe("executeReview - egress summary", () => {
  let tmpDir: string;
  let externalDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("review-egress");
    externalDir = createTempDir("review-external");

    createProjectStructure(tmpDir, {
      "src/index.ts": "export const main = 1;",
      "src/utils.ts": "export const util = 1;",
    });

    createProjectStructure(externalDir, {
      "lib/helper.ts": "export const helper = 1;",
    });
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
    cleanupTempDir(externalDir);
  });

  it("categorizes project files correctly", async () => {
    const result = await executeReview({
      provider: "gemini",
      projectPath: tmpDir,
      includeFiles: ["src/index.ts", "src/utils.ts"],
      includeConversation: false,
      includeDependencies: false,
      includeDependents: false,
      includeTests: false,
      includeTypes: false,
      dryRun: true,
    });

    if (!result.dryRun) throw new Error("Expected dry run");

    expect(result.summary.projectFilesSent).toBe(2);
    expect(result.summary.externalFilesSent).toBe(0);
  });

  it("categorizes external files correctly", async () => {
    const result = await executeReview({
      provider: "gemini",
      projectPath: tmpDir,
      includeFiles: ["src/index.ts", path.join(externalDir, "lib/helper.ts")],
      allowExternalFiles: true,
      includeConversation: false,
      includeDependencies: false,
      includeDependents: false,
      includeTests: false,
      includeTypes: false,
      dryRun: true,
    });

    if (!result.dryRun) throw new Error("Expected dry run");

    expect(result.summary.projectFilesSent).toBe(1);
    expect(result.summary.externalFilesSent).toBe(1);
    // externalLocations contains parent directories of external files
    // The path may be resolved (e.g., on macOS /var -> /private/var)
    expect(result.summary.externalLocations.length).toBe(1);
    expect(result.summary.externalLocations[0]).toContain("lib");
  });

  it("tracks blocked files in summary", async () => {
    createProjectStructure(tmpDir, {
      ".env": "SECRET=xxx",
    });

    const result = await executeReview({
      provider: "gemini",
      projectPath: tmpDir,
      includeFiles: [".env", "src/index.ts"],
      includeConversation: false,
      includeDependencies: false,
      includeDependents: false,
      includeTests: false,
      includeTypes: false,
      dryRun: true,
    });

    if (!result.dryRun) throw new Error("Expected dry run");

    expect(result.summary.blockedFiles.length).toBeGreaterThan(0);
    expect(result.summary.blockedFiles.some((f) => f.path.includes(".env"))).toBe(true);
  });
});

describe("executeReview - context budget resolution", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("review-budget-test");
    createProjectStructure(tmpDir, {
      // ~2,500 estimated tokens: over a 500-token config cap, well under 100k.
      "src/big.ts": `// filler\n${"const x = 1;\n".repeat(800)}`,
    });
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  it("falls back to MAX_CONTEXT_TOKENS config when maxInputTokens is omitted", async () => {
    // The zod input default (200000) used to shadow this config value.
    mockConfigState.maxContextTokens = 500;

    const result = await executeReview({
      provider: "gemini",
      projectPath: tmpDir,
      includeFiles: ["src/big.ts"],
      includeConversation: false,
      includeDependencies: false,
      includeDependents: false,
      includeTests: false,
      includeTypes: false,
      dryRun: true,
    });

    if (!result.dryRun) throw new Error("expected dry run");
    expect(
      result.summary.blockedFiles.some((f) => f.reason === "budget_exceeded")
    ).toBe(true);
  });

  it("lets explicit maxInputTokens override the config cap", async () => {
    mockConfigState.maxContextTokens = 500;

    const result = await executeReview({
      provider: "gemini",
      projectPath: tmpDir,
      includeFiles: ["src/big.ts"],
      maxInputTokens: 50000,
      includeConversation: false,
      includeDependencies: false,
      includeDependents: false,
      includeTests: false,
      includeTypes: false,
      dryRun: true,
    });

    if (!result.dryRun) throw new Error("expected dry run");
    expect(result.summary.projectFilesSent).toBe(1);
    expect(
      result.summary.blockedFiles.some((f) => f.reason === "budget_exceeded")
    ).toBe(false);
  });
});

describe("executeReview Gemini diff", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("review-gemini-diff");
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: tmpDir });
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: tmpDir });
    createProjectStructure(tmpDir, { "src/index.ts": "export const main = 1;\n" });
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  it("gives Gemini the diff as a file to read first, not inline", async () => {
    const { prompt, seed } = await prepare("gemini", tmpDir, { sessionName: "diff" });

    expect(seed()[".second-opinion/branch.diff"]).toContain("+export const main = 1;");
    expect(prompt("gemini")).toContain("Read these first:\n- .second-opinion/branch.diff: the `<branch-diff>`");
    expect(prompt("gemini")).not.toMatch(/^<branch-diff>$/m);
  });
});
