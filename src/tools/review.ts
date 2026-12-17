import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { z } from "zod";
import { loadConfig, loadReviewInstructions } from "../config.js";
import {
  bundleContext,
  formatBundleAsMarkdown,
  ContextBundle,
  BudgetWarning,
} from "../context/index.js";
import { isWithinProject } from "../context/imports.js";
import {
  ProviderName,
  Reviewer,
  composeHandoffPrompt,
  reviewerName,
  reviewersFor,
} from "../providers/index.js";
import {
  writeReview,
  writeWorkFiles,
  writeEgressManifest,
  deriveSessionName,
  validateReviewsDir,
  ReviewMetadata,
  EgressSummary,
} from "../output/writer.js";
import { type Job, slot } from "../run.js";
import {
  detectDominantLanguage,
  getLanguageHints,
} from "../utils/language.js";

/**
 * Validate that a project path is safe to use
 */
function validateProjectPath(projectPath: string): void {
  // Must be absolute
  if (!path.isAbsolute(projectPath)) {
    throw new Error(`projectPath must be absolute, got: ${projectPath}`);
  }

  // Normalize and check for traversal
  const normalized = path.normalize(projectPath);
  if (normalized !== projectPath && projectPath.includes("..")) {
    throw new Error(`projectPath contains path traversal: ${projectPath}`);
  }

  // Must exist
  if (!fs.existsSync(normalized)) {
    throw new Error(`projectPath does not exist: ${normalized}`);
  }

  // Must be a directory
  const stat = fs.statSync(normalized);
  if (!stat.isDirectory()) {
    throw new Error(`projectPath is not a directory: ${normalized}`);
  }
}

export const SecondOpinionInputSchema = z.object({
  // Required
  provider: z
    .enum(["gemini", "codex", "consensus", "openai"])
    .transform(
      (provider): ProviderName => provider === "openai" ? "codex" : provider
    )
    .describe(
      "codex = Codex CLI; gemini = agy; consensus = both; 'openai' is a deprecated alias for 'codex'"
    ),
  projectPath: z.string().describe("Absolute project path"),

  // Task specification
  task: z
    .string()
    .optional()
    .describe("Replacement deliverable; omit for a standard code review"),

  // Context options
  sessionId: z
    .string()
    .optional()
    .describe("Session ID (default: most recent)"),
  includeFiles: z
    .array(z.string())
    .optional()
    .describe("Additional files/folders (~ and relative paths ok)"),
  allowExternalFiles: z
    .boolean()
    .default(false)
    .describe("Permit includeFiles paths outside the project"),
  includeConversation: z
    .boolean()
    .default(true)
    .describe("Include Claude session conversation"),

  // Smart context options
  includeDependencies: z
    .boolean()
    .default(true)
    .describe("Include imported dependencies"),
  includeDependents: z
    .boolean()
    .default(true)
    .describe("Include dependent files"),
  includeTests: z.boolean().default(true).describe("Include related tests"),
  includeTypes: z
    .boolean()
    .default(true)
    .describe("Include type definitions"),
  maxInputTokens: z
    .number()
    .optional()
    .describe("Max context tokens (default MAX_CONTEXT_TOKENS, 450000)"),

  // PR options
  prNumber: z
    .number()
    .optional()
    .describe("PR number (default: auto-detect from branch)"),

  // Output options
  sessionName: z.string().optional().describe("Output filename stem"),
  focusAreas: z
    .array(z.string())
    .optional()
    .describe("Review focus areas"),
  dryRun: z
    .boolean()
    .default(false)
    .describe("Preview the egress bundle without running any reviewer"),
});

export type SecondOpinionInput = z.infer<typeof SecondOpinionInputSchema>;

// Re-export for consumers
export type { EgressSummary } from "../output/writer.js";

export interface SecondOpinionDryRunOutput {
  dryRun: true;
  provider: ProviderName;
  summary: EgressSummary;
  totalTokens: number;
  /** Warnings about important files being omitted due to budget */
  budgetWarnings: BudgetWarning[];
  /** Human-readable message about the dry run status */
  message: string;
  /** Present when PR detection failed (e.g. gh not installed) */
  prDetectionFailure?: { reason: string; message: string };
}

/** A prepared review: files written, reviewer and writer commands to run. */
export interface SecondOpinionOutput {
  dryRun?: false;
  provider: ProviderName;
  models: string;
  reviewFile: string;
  /** Where Claude writes the findings it verified, before the write step. */
  verifiedFile: string;
  egressManifestFile: string;
  reviewCommand: string;
  writeCommand: string;
  filesReviewed: number;
  contextTokens: number;
  summary: EgressSummary;
  /** Budget reductions (omitted files, distilled conversation) the caller should know about. */
  budgetWarnings: BudgetWarning[];
  /** Present when PR detection failed (e.g. gh not installed) */
  prDetectionFailure?: { reason: string; message: string };
}

export type SecondOpinionResult = SecondOpinionOutput | SecondOpinionDryRunOutput;

/** `codex exec` rejects a single message longer than this. */
const CODEX_MAX_CHARS = 1024 * 1024;

/**
 * agy keeps only the start of a long message, so Gemini reads its context as
 * files the runner seeds into its temp folder: redacted copies at their
 * project paths, plus the conversation, PR, and diff under `.second-opinion/`.
 * A file outside the project goes under `.second-opinion/external/` at its
 * absolute path, so no two files share a key and no path leaves the folder.
 */
function geminiContext(bundle: ContextBundle, root: string) {
  const material = [
    ["conversation.md", bundle.conversationContext, "the conversation"],
    ["pull-request.md", bundle.prContext, "the pull request"],
    ["branch.diff", bundle.branchDiff, "the `<branch-diff>`"],
  ].filter(([, text]) => text).map(([name, text, label]) => [`.second-opinion/${name}`, text!, label!]);
  const at = (p: string) => {
    const rel = path.relative(root, p);
    return path.join(root, rel.split(path.sep)[0] === ".." ? path.join(".second-opinion", "external", p) : rel);
  };
  const files = bundle.files.map((f) => ({ ...f, path: at(f.path) }));
  const omittedFiles = bundle.omittedFiles.map((f) => ({ ...f, path: at(f.path) }));
  return {
    seed: Object.fromEntries([...material, ...files.map((f) => [path.relative(root, f.path), f.content])]),
    list: [
      ...(material.length ? ["Read these first:", ...material.map(([p, , label]) => `- ${p}: ${label}`), ""] : []),
      formatBundleAsMarkdown({ ...bundle, files, omittedFiles, conversationContext: "", prContext: undefined }, root),
    ].join("\n"),
  };
}

/** Rule files Claude's and Codex's own reviewers check changes against. */
const RULE_FILES = ["CLAUDE.md", "AGENTS.md", "REVIEW.md"];

/**
 * Build egress summary from bundle, categorizing files as project vs external
 */
function buildEgressSummary(
  bundle: ContextBundle,
  projectPath: string,
  provider: ProviderName
): EgressSummary {
  const projectFilePaths = bundle.files
    .filter((f) => isWithinProject(f.path, projectPath))
    .map((f) => f.path);
  const externalFilePaths = bundle.files
    .filter((f) => !isWithinProject(f.path, projectPath))
    .map((f) => f.path);

  const { redactionStats, prMetadata } = bundle;

  return {
    projectFilesSent: projectFilePaths.length,
    projectFilePaths,
    externalFilesSent: externalFilePaths.length,
    externalFilePaths,
    externalLocations: [...new Set(externalFilePaths.map((p) => path.dirname(p)))],
    blockedFiles: bundle.omittedFiles.map((f) => ({ path: f.path, reason: f.reason })),
    provider,
    redactions:
      redactionStats.totalCount > 0
        ? { totalCount: redactionStats.totalCount, types: redactionStats.types }
        : undefined,
    prContext: prMetadata
      ? {
          prNumber: prMetadata.number,
          prUrl: prMetadata.url,
          commentsIncluded: prMetadata.commentsCount,
          reviewsIncluded: prMetadata.reviewsCount,
        }
      : undefined,
  };
}

/** POSIX single quotes: the commands run through Bash, and paths may hold spaces or `$`. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** The runner command for one step; Claude runs it as a background Bash task. */
function runnerCommand(step: "review" | "write", jobFile: string): string {
  const runner = fileURLToPath(new URL("../run.js", import.meta.url));
  return ["node", shellQuote(runner), step, shellQuote(jobFile)].join(" ");
}

/**
 * The review file: slots the runner and the write step fill, in reading
 * order. A review's write-up brings its own Overview and Review headings.
 */
function skeleton(reviewers: Reviewer[], hasTask: boolean): string {
  return [
    ...(hasTask ? ["## Result", ""] : []),
    slot("review"),
    "",
    "## Verified Findings",
    "",
    slot("verified"),
    "",
    ...reviewers.flatMap((r) => [`## ${reviewerName[r]} Review`, "", slot(r), ""]),
  ].join("\n");
}

export async function executeReview(
  input: SecondOpinionInput
): Promise<SecondOpinionResult> {
  validateProjectPath(input.projectPath);
  const config = loadConfig();
  // Before bundling: the reviews folder is excluded from context, so a bad
  // value must fail here, dry runs included.
  validateReviewsDir(config.reviewsDir);
  const ruleFiles = RULE_FILES.filter((f) =>
    fs.existsSync(path.join(input.projectPath, f))
  );

  const bundle = await bundleContext({
    projectPath: input.projectPath,
    sessionId: input.sessionId,
    includeFiles: [...ruleFiles, ...(input.includeFiles ?? [])],
    allowExternalFiles: input.allowExternalFiles,
    includeConversation: input.includeConversation,
    includeDependencies: input.includeDependencies,
    includeDependents: input.includeDependents,
    includeTests: input.includeTests,
    includeTypes: input.includeTypes,
    maxTokens: input.maxInputTokens ?? config.maxContextTokens,
    prNumber: input.prNumber,
    excludeDir: path.join(input.projectPath, config.reviewsDir),
  });
  const summary = buildEgressSummary(bundle, input.projectPath, input.provider);

  if (input.dryRun) {
    const warnings = bundle.budgetWarnings.length;
    return {
      dryRun: true,
      provider: input.provider,
      summary,
      totalTokens: bundle.totalTokens,
      budgetWarnings: bundle.budgetWarnings,
      message: warnings
        ? `⚠️ ${warnings} budget warning(s) - some important files will be omitted`
        : "Ready to send",
      prDetectionFailure: bundle.prDetectionFailure,
    };
  }

  // Replacement tasks get a self-contained prompt: the methodology and
  // language pitfall hints are review apparatus.
  const dominantLang = input.task
    ? null
    : detectDominantLanguage(bundle.files.map((f) => f.path));
  const request = {
    instructions: input.task ? "" : loadReviewInstructions(input.projectPath),
    task: input.task,
    focusAreas: input.focusAreas,
    languageHints: (dominantLang && getLanguageHints(dominantLang)) || undefined,
    branchDiff: bundle.branchDiff,
  };
  const reviewers = reviewersFor(input.provider);
  const gemini = config.agyModel ?? "(agy default)";
  const models = `${reviewers
    .map((r) => `${reviewerName[r]} ${r === "codex" ? config.codexModel : gemini}`)
    .join(" + ")}; Gemini ${gemini} writes it up`;
  const metadata: ReviewMetadata = {
    sessionName:
      input.sessionName ||
      deriveSessionName(bundle.conversationContext, "code-review"),
    provider: input.provider,
    model: models,
    timestamp: new Date().toISOString(),
    filesReviewed: bundle.files.map((f) => f.path),
    task: input.task,
  };

  // Some file paths are resolved and some are not; listing real paths against
  // the real root keeps a symlinked project's list project-relative.
  const real = (p: string) => (fs.existsSync(p) ? fs.realpathSync(p) : p);
  const root = real(input.projectPath);
  const listed = {
    ...bundle,
    files: bundle.files.map((f) => ({ ...f, path: real(f.path) })),
    omittedFiles: bundle.omittedFiles.map((f) => ({ ...f, path: real(f.path) })),
  };
  const geminiInput = geminiContext(listed, root);
  const prompts: Record<string, string> = Object.fromEntries(
    reviewers.map((r) => [
      `${r}.prompt.md`,
      composeHandoffPrompt(
        r === "codex"
          ? { ...request, context: formatBundleAsMarkdown(listed, root) }
          : { ...request, context: geminiInput.list, branchDiff: undefined },
        r
      ),
    ])
  );
  if (reviewers.includes("gemini")) prompts["gemini.files.json"] = JSON.stringify(geminiInput.seed);
  if ((prompts["codex.prompt.md"]?.length ?? 0) > CODEX_MAX_CHARS) {
    throw new Error(
      `The Codex prompt is over ${CODEX_MAX_CHARS} characters, the most codex exec accepts. Lower maxInputTokens, or leave out the conversation.`
    );
  }
  const workDir = writeWorkFiles(input.projectPath, config.reviewsDir, metadata, prompts);
  const reviewFile = writeReview(
    input.projectPath,
    config.reviewsDir,
    metadata,
    skeleton(reviewers, Boolean(input.task))
  );
  fs.copyFileSync(reviewFile, path.join(workDir, "review.template.md"));
  const egressManifestFile = writeEgressManifest(
    input.projectPath,
    config.reviewsDir,
    metadata,
    summary
  );
  const job: Job = {
    projectPath: input.projectPath,
    reviewFile,
    workDir,
    timestamp: metadata.timestamp,
    reviewers,
    task: Boolean(input.task),
    codexModel: config.codexModel,
    agyModel: config.agyModel,
  };
  const jobFile = path.join(workDir, "job.json");
  fs.writeFileSync(jobFile, JSON.stringify(job, null, 2));

  return {
    provider: input.provider,
    models,
    reviewFile,
    verifiedFile: path.join(workDir, "verified.md"),
    egressManifestFile,
    reviewCommand: runnerCommand("review", jobFile),
    writeCommand: runnerCommand("write", jobFile),
    filesReviewed: bundle.files.length,
    contextTokens: bundle.totalTokens,
    summary,
    budgetWarnings: bundle.budgetWarnings,
    prDetectionFailure: bundle.prDetectionFailure,
  };
}
