import { z } from "zod";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { fileURLToPath } from "url";

export const ConfigSchema = z.object({
  /** Codex model for `codex exec`. */
  codexModel: z.string().default("gpt-6.3-astra"),
  /**
   * agy model slug; effort is part of the slug (gemini-4-neon-xhigh). Unset
   * runs agy's configured model. Not GEMINI_MODEL: that held Gemini API
   * aliases, which agy rejects.
   */
  agyModel: z.string().optional(),
  /**
   * Bundle budget in chars/4 tokens. Gemini counts code ~15% denser, so the
   * default lands near 70% of a 1M window.
   */
  maxContextTokens: z.number().default(450000),
  reviewsDir: z.string().default("second-opinions"),
});

export type Config = z.infer<typeof ConfigSchema>;

export function getConfigDir(): string {
  return path.join(os.homedir(), ".config", "second-opinion");
}

export function getClaudeProjectsDir(): string {
  return path.join(os.homedir(), ".claude", "projects");
}

export function loadConfig(): Config {
  const configDir = getConfigDir();
  const configPath = path.join(configDir, "config.json");

  let fileConfig: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    } catch (error) {
      console.error(
        `Warning: Invalid JSON in config file ${configPath}. Using defaults.`,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  const config = ConfigSchema.parse({
    codexModel: process.env.CODEX_MODEL || fileConfig.codexModel,
    agyModel: process.env.AGY_MODEL || fileConfig.agyModel,
    maxContextTokens: process.env.MAX_CONTEXT_TOKENS
      ? parseInt(process.env.MAX_CONTEXT_TOKENS)
      : fileConfig.maxContextTokens,
    reviewsDir: process.env.REVIEWS_DIR || fileConfig.reviewsDir,
  });

  return config;
}

/**
 * Path to the canonical methodology template that ships inside the package.
 * Resolves from both src/ (dev, tests) and dist/ (built) because each sits one
 * level below the package root.
 */
export function getPackagedTemplatePath(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(moduleDir, "..", "templates", "second-opinion.md");
}

export function loadReviewInstructions(projectPath?: string): string {
  const configDir = getConfigDir();

  // Check project-local first
  if (projectPath) {
    const projectInstructions = path.join(projectPath, "second-opinion.md");
    if (fs.existsSync(projectInstructions)) {
      return fs.readFileSync(projectInstructions, "utf-8");
    }
  }

  // Fall back to global
  const globalInstructions = path.join(configDir, "second-opinion.md");
  if (fs.existsSync(globalInstructions)) {
    return fs.readFileSync(globalInstructions, "utf-8");
  }

  // Fall back to the packaged canonical template. A second, abbreviated copy
  // of the methodology used to live here and drifted; the packaged file is
  // the single source of truth.
  const packagedTemplate = getPackagedTemplatePath();
  if (fs.existsSync(packagedTemplate)) {
    return fs.readFileSync(packagedTemplate, "utf-8");
  }

  throw new Error(
    `Review methodology not found. Checked project (${
      projectPath ? path.join(projectPath, "second-opinion.md") : "n/a"
    }), global (${globalInstructions}), and packaged (${packagedTemplate}). ` +
      "Reinstall second-opinion-mcp or run scripts/install-config.js."
  );
}
