import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import { createTempDir, cleanupTempDir } from "./test-utils.js";
import {
  type Job,
  AGY_MAX_BYTES,
  anchors,
  agyArgs,
  parseAgyResult,
  review,
  slot,
  write,
} from "./run.js";

vi.mock("./config.js", () => ({
  loadReviewInstructions: () => "# Review Instructions\n## Writing for the Author",
}));

// Stand-ins for the CLIs: each records how it was called, then answers the
// way FAKE_CODEX / FAKE_AGY say.
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
const dir = process.env.FAKE_DIR;
fs.appendFileSync(dir + "/calls", "codex\\n");
fs.writeFileSync(dir + "/codex.argv.json", JSON.stringify(args));
fs.writeFileSync(dir + "/codex.stdin", fs.readFileSync(0, "utf-8"));
if (process.env.FAKE_CODEX === "sleep") {
  fs.writeFileSync(dir + "/codex.pid", String(process.pid));
  setTimeout(() => {}, 60000);
  return;
}
if (process.env.FAKE_CODEX === "fail") {
  console.error("codex header\\nERROR: model not found");
  process.exit(1);
}
const marker = process.env.FAKE_CODEX === "marker" ? "\\nThe template uses <!-- second-opinion:gemini --> as a slot." : "";
fs.writeFileSync(args[args.indexOf("-o") + 1], "## Codex findings\\n- \`src/a.ts:3\` drops the error" + marker + "\\n");
`;

const FAKE_AGY = `#!/usr/bin/env node
const fs = require("fs");
const dir = process.env.FAKE_DIR;
const prompt = JSON.parse(fs.readFileSync(0, "utf-8")).message.content;
const step = prompt.startsWith("# Final Write-up") ? "writer" : "gemini";
fs.appendFileSync(dir + "/calls", step + "\\n");
fs.writeFileSync(dir + "/agy." + step + ".argv.json", JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(dir + "/agy." + step + ".cwd", process.cwd());
fs.writeFileSync(dir + "/agy." + step + ".compact", process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? "");
fs.writeFileSync(dir + "/agy." + step + ".prompt", prompt);
const files = Object.fromEntries(fs.readdirSync(".", { recursive: true })
  .filter((f) => fs.statSync(f).isFile()).map((f) => [f, fs.readFileSync(f, "utf-8")]));
fs.writeFileSync(dir + "/agy." + step + ".files.json", JSON.stringify(files));
const mode = process.env.FAKE_AGY || "ok";
const read = mode === "skim" ? 0 : Object.values(files).join("").length;
const response = mode === "dashes" ? "—".repeat(300000)
  : step === "writer" ? "## Overview\\nFix one bug first. See \`src/a.ts:3\`." : "## Gemini findings";
console.log(JSON.stringify({ event: "init" }));
console.log(JSON.stringify({ event: "result", result: mode === "refused"
  ? (console.error("jetski: no output produced — re-run with --dangerously-skip-permissions"), { status: "SUCCESS", response: "" })
  : mode === "error"
  ? { status: "ERROR", response: "", error: "quota exhausted" }
  : { status: "SUCCESS", response, usage: { input_tokens: Math.ceil((prompt.length + read) / 3.5) } } }));
`;

describe("runner", () => {
  let root: string;
  let job: Job;
  let logs: string[];
  const originalPath = process.env.PATH;

  const doc = () => fs.readFileSync(job.reviewFile, "utf-8");
  const fake = (name: string) => fs.readFileSync(path.join(root, "fake", name), "utf-8");
  const calls = () => fake("calls").trim().split("\n");
  const report = () => logs.join("\n");
  const work = (name: string, text: string) => fs.writeFileSync(path.join(job.workDir, name), text);

  beforeEach(() => {
    root = createTempDir("runner");
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(root, "fake"));
    fs.writeFileSync(path.join(bin, "codex"), FAKE_CODEX, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "agy"), FAKE_AGY, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
    process.env.FAKE_DIR = path.join(root, "fake");
    delete process.env.FAKE_CODEX;
    delete process.env.FAKE_AGY;

    const projectPath = path.join(root, "project");
    const workDir = path.join(projectPath, "second-opinions", "fix.consensus.review");
    fs.mkdirSync(workDir, { recursive: true });
    job = {
      projectPath,
      reviewFile: `${workDir}.md`,
      workDir,
      timestamp: "2026-12-16T00:00:00.000Z",
      reviewers: ["codex", "gemini"],
      task: false,
      codexModel: "gpt-6.3-astra",
    };
    work("job.json", JSON.stringify(job));
    work("codex.prompt.md", "# Codex prompt");
    work("gemini.prompt.md", "# Gemini prompt\n" + "x".repeat(4000));
    work("review.template.md", ["# Review", slot("review"), slot("verified"), slot("codex"), slot("gemini")].join("\n\n"));
    logs = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void logs.push(line));
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    vi.restoreAllMocks();
    cleanupTempDir(root);
  });

  describe("review", () => {
    it("runs both CLIs and splices their output verbatim", async () => {
      expect(await review(job)).toBe(true);

      expect(doc()).toContain("## Codex findings\n- `src/a.ts:3` drops the error");
      expect(doc()).toContain("## Gemini findings");
      expect(doc()).toContain(slot("review"));
      expect(doc()).not.toContain(slot("codex"));
      expect(fake("codex.stdin")).toBe("# Codex prompt");
      expect(fake("agy.gemini.prompt")).toContain("# Gemini prompt");
      expect(report()).toMatch(/codex: ok \(gpt-6\.3-astra/);
    });

    it("runs Codex read-only in the project and agy in a temp folder of seeded files", async () => {
      const seed = { "src/a.ts": "export const a = 1;\n", ".second-opinion/branch.diff": "+a\n" };
      work("gemini.files.json", JSON.stringify(seed));

      await review(job);

      const codex: string[] = JSON.parse(fake("codex.argv.json"));
      const at = (flag: string) => codex[codex.indexOf(flag) + 1];
      expect(at("-C")).toBe(job.projectPath);
      expect(at("--sandbox")).toBe("read-only");
      // Codex writes its answer outside the work folder; the runner copies it in.
      expect(at("-o").startsWith(job.workDir)).toBe(false);
      expect(fs.existsSync(at("-o"))).toBe(false);
      expect(codex.join(" ")).not.toContain("effort");
      expect(JSON.parse(fake("agy.gemini.argv.json"))).toEqual(agyArgs());
      expect(fake("agy.gemini.compact")).toBe("75%");
      const cwd = fake("agy.gemini.cwd");
      expect(cwd.startsWith(job.projectPath)).toBe(false);
      expect(fs.existsSync(cwd)).toBe(false);
      expect(JSON.parse(fake("agy.gemini.files.json"))).toEqual(seed);
      expect(report()).not.toContain("skipped");
    });

    it("lets Codex finish when Gemini's setup throws", async () => {
      work("gemini.files.json", "{not json");

      expect(await review(job)).toBe(true);

      expect(doc()).toContain("## Codex findings");
      expect(doc()).toMatch(/Gemini did not finish:\*\* .*JSON/);
    });

    it("explains an empty answer in its own words, not agy's advice", async () => {
      process.env.FAKE_AGY = "refused";

      await review(job);

      expect(doc()).toContain("Gemini did not finish:** agy returned no answer, as it does after refusing a tool call");
      expect(doc()).not.toContain("dangerously");
    });

    it("notes when Gemini reports fewer input tokens than its files hold", async () => {
      process.env.FAKE_AGY = "skim";
      work("gemini.files.json", JSON.stringify({ "src/a.ts": "x".repeat(400_000) }));

      await review(job);

      expect(report()).toMatch(/gemini: ok \(.*so it skipped some/);
    });

    it("keeps a slot marker inside a reviewer's output as written", async () => {
      process.env.FAKE_CODEX = "marker";

      await review(job);

      expect(doc()).toContain("The template uses <!-- second-opinion:gemini --> as a slot.");
      expect(doc().split("## Gemini findings")).toHaveLength(2);
    });

    it("keeps Codex's review when agy reports an error with exit 0", async () => {
      process.env.FAKE_AGY = "error";

      expect(await review(job)).toBe(true);

      expect(doc()).toContain("## Codex findings");
      expect(doc()).toContain("> **Gemini did not finish:** quota exhausted");
      expect(report()).toContain("gemini: failed (quota exhausted");
    });

    it("notes a failed Codex run with its last stderr line", async () => {
      process.env.FAKE_CODEX = "fail";

      expect(await review(job)).toBe(true);

      expect(doc()).toContain("> **Codex did not finish:** ERROR: model not found");
    });

    it("reruns only the reviewer that failed, and fills its section", async () => {
      process.env.FAKE_AGY = "error";
      await review(job);
      delete process.env.FAKE_AGY;

      expect(await review(job)).toBe(true);

      expect(calls()).toEqual(expect.arrayContaining(["codex", "gemini"]));
      expect(calls().filter((c) => c === "codex")).toHaveLength(1);
      expect(calls().filter((c) => c === "gemini")).toHaveLength(2);
      expect(doc()).toContain("## Gemini findings");
      expect(doc()).not.toContain("did not finish");
      expect(report()).toContain("codex: ok (kept from the earlier run)");
    });

    it("fails when no reviewer finishes", async () => {
      process.env.FAKE_CODEX = "fail";
      process.env.FAKE_AGY = "error";

      expect(await review(job)).toBe(false);
      expect(report()).toMatch(/^second-opinion review: failed/);
    });

    it("refuses a Gemini prompt agy would cut, without running agy", async () => {
      work("gemini.prompt.md", "x".repeat(AGY_MAX_BYTES));

      await review(job);

      expect(doc()).toMatch(/Gemini did not finish:\*\* prompt is \d+ KB; agy silently cuts/);
      expect(calls()).toEqual(["codex"]);
    });

    it("decodes agy's output whole, even when a character spans two reads", async () => {
      process.env.FAKE_AGY = "dashes";

      await review(job);

      expect(doc()).not.toContain("�");
      expect(doc()).toContain("—".repeat(300000));
    });

    it("writes nothing into a folder a newer run has taken over", async () => {
      work("job.json", JSON.stringify({ ...job, timestamp: "2026-12-17T00:00:00.000Z" }));

      expect(await review(job)).toBe(false);
      expect(fs.existsSync(job.reviewFile)).toBe(false);
      expect(fs.existsSync(path.join(job.workDir, "codex.out.md"))).toBe(false);
    });

    it("reports a missing CLI instead of throwing", async () => {
      process.env.PATH = path.join(root, "empty");
      job.reviewers = ["codex"];

      expect(await review(job)).toBe(false);
      expect(doc()).toContain("Codex did not finish:** codex: spawn codex ENOENT");
    });
  });

  describe("stop", () => {
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
      expect(check()).toBe(true);
    };
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    it("keeps finished output, kills running CLIs, and removes temp folders", async () => {
      process.env.FAKE_CODEX = "sleep";
      const jobFile = path.join(job.workDir, "job.json");
      const runner = spawn(process.execPath, ["--import", "tsx", path.resolve("src/run.ts"), "review", jobFile], {
        env: process.env,
        stdio: "ignore",
      });
      const exited = new Promise<number | null>((resolve) => runner.on("exit", resolve));
      const pidFile = path.join(root, "fake", "codex.pid");
      await until(() => fs.existsSync(pidFile) && fs.existsSync(path.join(job.workDir, "gemini.out.md")));

      runner.kill("SIGTERM");

      expect(await exited).toBe(1);
      expect(doc()).toContain("## Gemini findings");
      const codex: string[] = JSON.parse(fake("codex.argv.json"));
      expect(fs.existsSync(path.dirname(codex[codex.indexOf("-o") + 1]))).toBe(false);
      await until(() => !alive(Number(fs.readFileSync(pidFile, "utf-8"))));
    }, 20000);
  });

  describe("write", () => {
    const verified = [
      "## Change\nFix the cart total.",
      "### 1. Error dropped\n`src/a.ts:3`, CONFIRMED\n\n`src/b.ts:9`, CONFIRMED",
      "## Refuted\n- `src/c.ts:1` cannot be null: `return x ?? 0`",
    ].join("\n\n");

    it("refuses to run before the findings are verified", async () => {
      expect(await write(job)).toBe(false);
      expect(report()).toContain("missing: ");
    });

    it("has Gemini write the overview and review from Claude's notes", async () => {
      work("gemini.files.json", JSON.stringify({ "src/a.ts": "export const a = 1;" }));
      await review(job);
      work("verified.md", verified);

      expect(await write(job)).toBe(true);

      const prompt = fake("agy.writer.prompt");
      expect(prompt).toContain(`<verified-findings>\n${verified}\n</verified-findings>`);
      expect(prompt).toContain("## Writing for the Author");
      expect(prompt).not.toContain("<drafts>");
      // The writer gets nothing to read but its prompt.
      expect(JSON.parse(fake("agy.writer.files.json"))).toEqual({});
      expect(doc()).toContain("## Overview\nFix one bug first.");
      expect(doc()).toContain(verified);
      expect(doc()).toContain("## Codex findings");
      expect(doc()).not.toContain("<!-- second-opinion:");
      // Refuted anchors are left out on purpose and not reported.
      expect(report()).toContain("anchors missing from the write-up: src/b.ts:9\n");
    });

    it("replaces the write-up on a rerun", async () => {
      work("verified.md", verified);
      await write(job);
      work("verified.md", "## Change\nRevised.");

      await write(job);

      expect(doc()).toContain("## Change\nRevised.");
      expect(doc().split("## Overview")).toHaveLength(2);
    });

    it("merges the drafts for a task", async () => {
      job.task = true;
      work("verified.md", "Codex's draft is right about the schema.");
      work("codex.out.md", "Codex draft");
      work("gemini.out.md", "Gemini draft");

      await write(job);

      expect(fake("agy.writer.prompt")).toContain("<drafts>\nCodex draft\n\n---\n\nGemini draft\n</drafts>");
    });

    it("refuses a task write-up when neither reviewer left a draft", async () => {
      job.task = true;
      work("verified.md", "Notes.");

      expect(await write(job)).toBe(false);
      expect(report()).toContain("no drafts");
      expect(fs.existsSync(path.join(root, "fake", "calls"))).toBe(false);
    });

    it("leaves the review file untouched when the writer fails", async () => {
      await review(job);
      process.env.FAKE_AGY = "error";
      work("verified.md", verified);
      const before = doc();

      expect(await write(job)).toBe(false);
      expect(doc()).toBe(before);
    });
  });
});

describe("parseAgyResult", () => {
  it("reads the last result event and ignores other lines", () => {
    const stdout = '{"event":"init"}\nnoise\n{"event":"result","result":{"status":"SUCCESS","response":"hi"}}\n';
    expect(parseAgyResult(stdout)).toEqual({ status: "SUCCESS", response: "hi" });
  });

  it("returns nothing for output without a result", () => {
    expect(parseAgyResult('{"event":"result"')).toEqual({});
    expect(parseAgyResult("")).toEqual({});
  });
});

describe("agyArgs", () => {
  it("passes a model only when one is set and never an effort", () => {
    expect(agyArgs()).not.toContain("--model");
    expect(agyArgs("gemini-4-neon-xhigh").slice(0, 2)).toEqual(["--model", "gemini-4-neon-xhigh"]);
    expect(agyArgs("m").join(" ")).not.toContain("effort");
  });
});

describe("anchors", () => {
  it("collects unique backticked file:line anchors", () => {
    expect(anchors("`a.ts:3` and `b/c.py:10-12`, again `a.ts:3`, not `foo` or a.ts:4")).toEqual([
      "a.ts:3",
      "b/c.py:10-12",
    ]);
  });
});
