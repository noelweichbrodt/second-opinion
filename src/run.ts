#!/usr/bin/env node
/**
 * Runs one review's model CLIs outside the MCP call. A review takes minutes,
 * so Claude starts each step as a background Bash task and is notified when
 * it exits.
 *
 *   run.js review <job.json>  Codex and Gemini in parallel. A rerun runs only
 *                             the reviewers without output yet.
 *   run.js write <job.json>   Gemini writes the final review from the
 *                             findings Claude verified (verified.md).
 *
 * Every result is saved in the work folder the moment it arrives, then the
 * review file is rebuilt whole from the untouched template:
 *
 *   review.template.md ─┐
 *   review.out.md ──────┤
 *   verified.md ────────┼── render ──► <stem>.md
 *   codex.out.md ───────┤   (.failed.md stands in until a CLI succeeds)
 *   gemini.out.md ──────┘
 *
 * Prints a short report and exits 0 when the step produced its output.
 */
import { spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import { loadReviewInstructions } from "./config.js";
import {
  composeWriterPrompt,
  reviewerName,
  type Reviewer,
} from "./providers/index.js";

export interface Job {
  projectPath: string;
  reviewFile: string;
  workDir: string;
  /** Identifies the run; a re-prepare under the same name writes a new one. */
  timestamp: string;
  reviewers: Reviewer[];
  task: boolean;
  codexModel: string;
  /** agy slug; unset runs agy's configured model. */
  agyModel?: string;
}

/** Marks the spot in the review template that a part fills. */
export const slot = (name: string) => `<!-- second-opinion:${name} -->`;

export function codexArgs(job: Job, outFile: string): string[] {
  return [
    "exec",
    "-m", job.codexModel,
    // Up to 75% of a 1M window before Codex compacts its context.
    "-c", "model_context_window=1000000",
    "-c", "model_auto_compact_token_limit=750000",
    "-c", 'approval_policy="never"',
    "--sandbox", "read-only",
    "--skip-git-repo-check",
    "--ephemeral",
    "-C", job.projectPath,
    "-o", outFile,
    "-",
  ];
}

export function agyArgs(model?: string): string[] {
  return [
    ...(model ? ["--model", model] : []),
    // accept-edits refuses shell commands and reads or writes outside the
    // temp workspace, unless agy's permissions.allow names them. Slash
    // commands stay off: the prompt carries arbitrary code.
    "--mode", "accept-edits",
    "--disable-slash-commands",
    "--print-timeout", "30m",
    // A prompt can be past argv limits, so it goes in on stdin.
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "-p=",
  ];
}

/**
 * agy compacts well short of Gemini's 1M window by default: a full-size
 * review compacted at 463k tokens. Reviews may fill 75%, as Codex's
 * model_auto_compact_token_limit allows.
 */
export const agyEnv = { AGY_CLI_AUTO_COMPACT_OVERRIDE: "75%" };

interface AgyResult {
  status?: string;
  response?: string;
  error?: string;
  usage?: { input_tokens?: number };
}

/** agy exits 0 even when the turn failed; only its result event says how it ended. */
export function parseAgyResult(stdout: string): AgyResult {
  const line = stdout
    .split("\n")
    .reverse()
    .find((l) => l.startsWith('{"event":"result"'));
  try {
    return line ? JSON.parse(line).result ?? {} : {};
  } catch {
    return {};
  }
}

/** The backticked `file:line` anchors a text cites. */
export const anchors = (text: string) =>
  [...new Set([...text.matchAll(/`([^`\s]+:\d+(?:-\d+)?)`/g)].map((m) => m[1]))];

interface Outcome {
  ok: boolean;
  text: string;
  note: string;
}

const children = new Set<ChildProcess>();
const scratchDirs = new Set<string>();

/** Kills running CLIs and removes their temp folders. */
function stop() {
  for (const child of children) child.kill("SIGKILL");
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
}

/** A temp folder for one CLI run, outside the work folder a re-prepare replaces. */
async function inScratch<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "second-opinion-"));
  scratchDirs.add(dir);
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    scratchDirs.delete(dir);
  }
}

function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; input: string; log: string; env?: Record<string, string> }
): Promise<{ code: number | null; stdout: string; error?: string }> {
  return new Promise((resolve) => {
    const log = fs.openSync(opts.log, "w");
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdio: ["pipe", "pipe", log] });
    fs.closeSync(log);
    children.add(child);
    let stdout = "";
    // Decode across chunks, so a character split between reads stays whole.
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => (stdout += chunk));
    child.on("error", (e) => resolve({ code: null, stdout, error: `${cmd}: ${e.message}` }));
    child.on("close", (code) => {
      children.delete(child);
      resolve({ code, stdout });
    });
    child.stdin?.on("error", () => {}); // EPIPE when the CLI exits early
    child.stdin?.end(opts.input);
  });
}

const read = (job: Job, name: string) => {
  const file = path.join(job.workDir, name);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : undefined;
};

const lastLine = (file: string) =>
  (fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "").trim().split("\n").pop() || "no output";

const codex = (job: Job, prompt: string) =>
  inScratch<Outcome>(async (dir) => {
    const out = path.join(dir, "out.md");
    const log = path.join(job.workDir, "codex.log");
    const r = await run("codex", codexArgs(job, out), { cwd: job.projectPath, input: prompt, log });
    const text = fs.existsSync(out) ? fs.readFileSync(out, "utf-8") : "";
    return r.code === 0 && text.trim()
      ? { ok: true, text, note: job.codexModel }
      : { ok: false, text, note: r.error ?? lastLine(log) };
  });

/**
 * agy keeps about the first 192 KB of a message and drops the rest, still
 * reporting success (measured on agy 1.5.32). Anything larger is refused here.
 */
export const AGY_MAX_BYTES = 180_000;

/** Runs agy in a temp folder holding `seed`: relative path → contents. */
const gemini = async (job: Job, prompt: string, step: string, seed: Record<string, string> = {}): Promise<Outcome> => {
  const input = JSON.stringify({ event: "user", message: { role: "user", content: prompt } }) + "\n";
  const bytes = Buffer.byteLength(input);
  if (bytes > AGY_MAX_BYTES) {
    return { ok: false, text: "", note: `prompt is ${Math.ceil(bytes / 1000)} KB; agy silently cuts messages past about 192 KB` };
  }
  return inScratch(async (workspace) => {
    for (const [rel, text] of Object.entries(seed)) {
      const file = path.join(workspace, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
    const log = path.join(job.workDir, `${step}.log`);
    const r = await run("agy", agyArgs(job.agyModel), { cwd: workspace, input, log, env: agyEnv });
    const result = parseAgyResult(r.stdout);
    const text = result.response ?? "";
    // input_tokens counts each token once across agy's turns, and Gemini
    // counts code denser than chars/4: fewer means files went unread.
    const got = result.usage?.input_tokens;
    const seeded = Object.values(seed).reduce((n, t) => n + t.length, 0);
    const skipped = seeded && got !== undefined && got < (prompt.length + seeded) / 4 ? "; fewer than its prompt and files hold, so it skipped some" : "";
    if (result.status === "SUCCESS" && text.trim()) {
      return { ok: true, text, note: `${job.agyModel ?? "agy default"}, ${got ?? "?"} input tokens${skipped}` };
    }
    // An empty success is how agy ends a turn after refusing a tool call.
    const empty = result.status === "SUCCESS" && `agy returned no answer, as it does after refusing a tool call (log: ${log})`;
    return { ok: false, text, note: r.error ?? result.error ?? (empty || lastLine(log)) };
  });
};

const seconds = (start: number) => `${Math.round((Date.now() - start) / 1000)}s`;

/** False once a re-prepare under the same name has replaced this run's folder. */
const owns = (job: Job) => {
  const current = read(job, "job.json");
  return current !== undefined && (JSON.parse(current) as Job).timestamp === job.timestamp;
};

/** Saves one part and rebuilds the review file, unless a newer run owns the folder. */
function save(job: Job, name: string, text: string): boolean {
  if (!owns(job)) return false;
  fs.writeFileSync(path.join(job.workDir, name), text);
  const part = (slotName: string) =>
    slotName === "verified"
      ? read(job, "verified.md")
      : read(job, `${slotName}.out.md`) ?? read(job, `${slotName}.failed.md`);
  // One pass: text a part brings in is never scanned for slots again.
  const doc = read(job, "review.template.md")!.replace(
    /<!-- second-opinion:(\w+) -->/g,
    (marker, slotName: string) => part(slotName)?.trim() ?? marker
  );
  fs.writeFileSync(job.reviewFile, doc);
  return true;
}

export async function review(job: Job): Promise<boolean> {
  const results = await Promise.all(
    job.reviewers.map(async (reviewer) => {
      if (read(job, `${reviewer}.out.md`)) return { reviewer, ok: true, line: "kept from the earlier run" };
      const start = Date.now();
      // One reviewer's error must not stop the other mid-run.
      const o: Outcome = await Promise.resolve()
        .then(() => reviewer === "codex"
          ? codex(job, read(job, "codex.prompt.md")!)
          : gemini(job, read(job, "gemini.prompt.md")!, "gemini", JSON.parse(read(job, "gemini.files.json") ?? "{}")))
        .catch((e: Error) => ({ ok: false, text: "", note: e.message }));
      save(job, o.ok ? `${reviewer}.out.md` : `${reviewer}.failed.md`,
        o.ok ? o.text : `> **${reviewerName[reviewer]} did not finish:** ${o.note}`);
      return { reviewer, ok: o.ok, line: `${o.note}, ${seconds(start)}` };
    })
  );
  if (!owns(job)) {
    console.log(`second-opinion review: failed\nnewer run: ${job.workDir} belongs to a later review`);
    return false;
  }
  const ok = results.some((r) => r.ok);
  console.log(
    [
      `second-opinion review: ${ok ? "ok" : "failed"}`,
      ...results.map((r) => `${r.reviewer}: ${r.ok ? "ok" : "failed"} (${r.line})`),
      `review file: ${job.reviewFile}`,
      ok ? `next: write ${path.join(job.workDir, "verified.md")}, then run the write step` : "",
    ].filter(Boolean).join("\n")
  );
  return ok;
}

export async function write(job: Job): Promise<boolean> {
  const verified = read(job, "verified.md");
  if (verified === undefined) {
    console.log(`second-opinion write: failed\nmissing: ${path.join(job.workDir, "verified.md")}`);
    return false;
  }
  const drafts = job.task
    ? job.reviewers.map((r) => read(job, `${r}.out.md`)).filter(Boolean).join("\n\n---\n\n")
    : undefined;
  if (drafts === "") {
    console.log("second-opinion write: failed\nno drafts: neither reviewer finished the task");
    return false;
  }
  const start = Date.now();
  const o = await gemini(job, composeWriterPrompt({
    methodology: loadReviewInstructions(job.projectPath),
    verified,
    drafts,
  }), "writer");
  if (!o.ok || !save(job, "review.out.md", o.text)) {
    console.log(`second-opinion write: failed\nwriter: ${o.ok ? `${job.workDir} belongs to a later review` : o.note}`);
    return false;
  }
  // Refuted findings are left out on purpose, so only kept ones are checked.
  const missing = anchors(verified.split(/^## Refuted/m)[0]).filter((a) => !o.text.includes(a));
  console.log(
    [
      `second-opinion write: ok`,
      `writer: ${o.note}, ${seconds(start)}`,
      `anchors missing from the write-up: ${missing.join(", ") || "none"}`,
      `review file: ${job.reviewFile}`,
    ].join("\n")
  );
  return true;
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isMain) {
  const [mode, jobFile] = process.argv.slice(2);
  if (!(mode === "review" || mode === "write") || !jobFile) {
    console.error("usage: run.js review|write <job.json>");
    process.exit(2);
  }
  // agy ignores SIGTERM, so a stopped run kills its children outright.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => {
      stop();
      process.exit(1);
    });
  }
  const step = mode === "review" ? review : write;
  Promise.resolve()
    .then(() => step(JSON.parse(fs.readFileSync(jobFile, "utf-8")) as Job))
    .then(
      (ok) => process.exit(ok ? 0 : 1),
      (e: Error) => {
        stop();
        console.log(`second-opinion ${mode}: failed\n${e.message}`);
        process.exit(1);
      }
    );
}
