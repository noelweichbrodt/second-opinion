import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { execSync } from "child_process";
import {
  isGitRepo,
  getFileDiff,
  getCurrentBranch,
  getDefaultBranch,
  getBranchDiff,
} from "./git.js";
import {
  createTempDir,
  cleanupTempDir,
  createProjectStructure,
  initGitRepo,
  gitCommit,
} from "../test-utils.js";

describe("isGitRepo", () => {
  let tmpDir: string;
  let gitDir: string;
  let nonGitDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("git-repo");
    gitDir = path.join(tmpDir, "git-project");
    nonGitDir = path.join(tmpDir, "non-git-project");

    fs.mkdirSync(gitDir, { recursive: true });
    fs.mkdirSync(nonGitDir, { recursive: true });

    initGitRepo(gitDir);
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  it("returns true for git repositories", () => {
    expect(isGitRepo(gitDir)).toBe(true);
  });

  it("returns false for non-git directories", () => {
    expect(isGitRepo(nonGitDir)).toBe(false);
  });

  it("returns false for non-existent directories", () => {
    expect(isGitRepo("/non/existent/path")).toBe(false);
  });
});

describe("getFileDiff", () => {
  let tmpDir: string;
  let projectDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("git-diff");
    projectDir = path.join(tmpDir, "project");

    createProjectStructure(projectDir, {
      "src/index.ts": "export const main = 1;",
    });

    initGitRepo(projectDir);
    gitCommit(projectDir, "Initial commit");

    // Modify the file
    fs.writeFileSync(
      path.join(projectDir, "src/index.ts"),
      "export const main = 2;\nexport const extra = 3;"
    );
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  it("returns diff for modified file", () => {
    const diff = getFileDiff(
      projectDir,
      path.join(projectDir, "src/index.ts")
    );

    expect(diff).not.toBeNull();
    expect(diff).toContain("-export const main = 1;");
    expect(diff).toContain("+export const main = 2;");
  });

  it("returns null for non-existent file", () => {
    const diff = getFileDiff(
      projectDir,
      path.join(projectDir, "src/nonexistent.ts")
    );

    // File doesn't exist in working tree, so diff returns empty/null
    expect(diff === null || diff === "").toBe(true);
  });

  it("returns null for non-git directory", () => {
    const nonGitDir = path.join(tmpDir, "non-git");
    fs.mkdirSync(nonGitDir, { recursive: true });

    const diff = getFileDiff(nonGitDir, path.join(nonGitDir, "file.ts"));

    expect(diff).toBeNull();
  });
});

describe("getCurrentBranch", () => {
  let tmpDir: string;
  let projectDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("git-current-branch");
    projectDir = path.join(tmpDir, "project");

    createProjectStructure(projectDir, {
      "src/index.ts": "export const main = 1;",
    });

    initGitRepo(projectDir);
    gitCommit(projectDir, "Initial commit");
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  it("returns the current branch name", () => {
    const branch = getCurrentBranch(projectDir);
    // Default branch after git init is typically main or master
    expect(branch).toBeTruthy();
    expect(typeof branch).toBe("string");
  });

  it("returns null for non-git directory", () => {
    const nonGitDir = path.join(tmpDir, "non-git");
    fs.mkdirSync(nonGitDir, { recursive: true });

    expect(getCurrentBranch(nonGitDir)).toBeNull();
  });
});

describe("getDefaultBranch", () => {
  let tmpDir: string;
  let projectDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("git-default-branch");
    projectDir = path.join(tmpDir, "project");

    createProjectStructure(projectDir, {
      "src/index.ts": "export const main = 1;",
    });

    initGitRepo(projectDir);
    // Create initial commit on main branch — uses static command, safe in tests
    execSync("git checkout -b main", { cwd: projectDir, stdio: "pipe" });
    gitCommit(projectDir, "Initial commit");
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  it("returns 'main' when main branch exists", () => {
    expect(getDefaultBranch(projectDir)).toBe("main");
  });

  it("returns null for non-git directory", () => {
    const nonGitDir = path.join(tmpDir, "non-git");
    fs.mkdirSync(nonGitDir, { recursive: true });

    expect(getDefaultBranch(nonGitDir)).toBeNull();
  });
});

describe("getBranchDiff - project below the repo root", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("git-subdir-diff");
    createProjectStructure(tmpDir, { "packages/app/src/x.ts": "export const x = 1;", "other/y.ts": "y" });
    initGitRepo(tmpDir);
    // Static git commands for test setup — no user input, safe
    execSync("git checkout -b main", { cwd: tmpDir, stdio: "pipe" });
    gitCommit(tmpDir, "Initial commit");
    fs.writeFileSync(path.join(tmpDir, "packages/app/src/x.ts"), "export const x = 2;");
    fs.writeFileSync(path.join(tmpDir, "other/y.ts"), "changed");
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  it("names files from the project folder and leaves out the rest of the repo", () => {
    const diff = getBranchDiff(path.join(tmpDir, "packages/app"))!;

    expect(diff).toContain("diff --git a/src/x.ts b/src/x.ts");
    expect(diff).not.toContain("packages/app");
    expect(diff).not.toContain("other/y.ts");
  });
});

describe("getBranchDiff", () => {
  let tmpDir: string;
  let projectDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("git-branch-diff");
    projectDir = path.join(tmpDir, "project");

    createProjectStructure(projectDir, {
      "src/index.ts": "export const main = 1;",
      "src/utils.ts": "export const util = 1;",
    });

    initGitRepo(projectDir);
    // Static git commands for test setup — no user input, safe
    execSync("git checkout -b main", { cwd: projectDir, stdio: "pipe" });
    gitCommit(projectDir, "Initial commit");

    // Create a feature branch and make changes
    execSync("git checkout -b feature-branch", { cwd: projectDir, stdio: "pipe" });
    fs.writeFileSync(
      path.join(projectDir, "src/index.ts"),
      "export const main = 2;\nexport const added = true;"
    );
    gitCommit(projectDir, "Feature changes");
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  it("returns diff when on a feature branch", () => {
    const diff = getBranchDiff(projectDir);

    expect(diff).not.toBeNull();
    expect(diff).toContain("-export const main = 1;");
    expect(diff).toContain("+export const main = 2;");
    expect(diff).toContain("+export const added = true;");
  });

  it("returns diff with explicit baseBranch", () => {
    const diff = getBranchDiff(projectDir, "main");

    expect(diff).not.toBeNull();
    expect(diff).toContain("-export const main = 1;");
  });

  it("includes uncommitted edits on a feature branch", () => {
    const utils = path.join(projectDir, "src/utils.ts");
    fs.writeFileSync(utils, "export const util = 2;");
    try {
      const diff = getBranchDiff(projectDir);
      expect(diff).toContain("+export const main = 2;");
      expect(diff).toContain("+export const util = 2;");
    } finally {
      fs.writeFileSync(utils, "export const util = 1;");
    }
  });

  it("returns only uncommitted edits on the default branch", () => {
    // Static git commands for test setup — no user input, safe
    execSync("git checkout main", { cwd: projectDir, stdio: "pipe" });
    const utils = path.join(projectDir, "src/utils.ts");
    try {
      expect(getBranchDiff(projectDir)).toBeNull();
      fs.writeFileSync(utils, "export const util = 3;");
      const diff = getBranchDiff(projectDir);
      expect(diff).toContain("+export const util = 3;");
      expect(diff).not.toContain("export const main = 2;");
    } finally {
      fs.writeFileSync(utils, "export const util = 1;");
      execSync("git checkout feature-branch", { cwd: projectDir, stdio: "pipe" });
    }
  });

  it("includes untracked files as additions, skipping ignored ones", () => {
    const added = path.join(projectDir, "src/new.ts");
    const ignore = path.join(projectDir, ".git/info/exclude");
    fs.writeFileSync(added, "export const fresh = 1;\n");
    fs.writeFileSync(path.join(projectDir, "src/skip.log"), "noise\n");
    fs.appendFileSync(ignore, "*.log\n");
    try {
      const diff = getBranchDiff(projectDir);
      expect(diff).toContain("+++ b/src/new.ts");
      expect(diff).toContain("+export const fresh = 1;");
      expect(diff).toContain("+export const main = 2;");
      expect(diff).not.toContain("noise");
    } finally {
      fs.rmSync(added);
      fs.rmSync(path.join(projectDir, "src/skip.log"));
    }
  });

  it("returns null for non-git directory", () => {
    const nonGitDir = path.join(tmpDir, "non-git");
    fs.mkdirSync(nonGitDir, { recursive: true });

    expect(getBranchDiff(nonGitDir)).toBeNull();
  });
});
