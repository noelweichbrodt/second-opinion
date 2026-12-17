import { execSync, spawnSync } from "child_process";
import * as path from "path";

export interface GitChanges {
  staged: string[];
  unstaged: string[];
  untracked: string[];
}

/**
 * Check if a directory is a git repository
 */
export function isGitRepo(projectPath: string): boolean {
  try {
    execSync("git rev-parse --git-dir", {
      cwd: projectPath,
      stdio: "pipe",
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Get all modified files from git
 */
export function getGitChanges(projectPath: string): GitChanges {
  const changes: GitChanges = {
    staged: [],
    unstaged: [],
    untracked: [],
  };

  if (!isGitRepo(projectPath)) {
    return changes;
  }

  try {
    // Staged changes
    const staged = execSync("git diff --cached --name-only", {
      cwd: projectPath,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    changes.staged = staged
      .split("\n")
      .filter(Boolean)
      .map((f) => path.join(projectPath, f));

    // Unstaged changes
    const unstaged = execSync("git diff --name-only", {
      cwd: projectPath,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    changes.unstaged = unstaged
      .split("\n")
      .filter(Boolean)
      .map((f) => path.join(projectPath, f));

    // Untracked files
    const untracked = execSync("git ls-files --others --exclude-standard", {
      cwd: projectPath,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    changes.untracked = untracked
      .split("\n")
      .filter(Boolean)
      .map((f) => path.join(projectPath, f));
  } catch {
    // Git commands failed, return empty
  }

  return changes;
}

/**
 * Get the diff content for a file
 */
export function getFileDiff(
  projectPath: string,
  filePath: string
): string | null {
  if (!isGitRepo(projectPath)) {
    return null;
  }

  try {
    const relativePath = path.relative(projectPath, filePath);
    // Use spawnSync with argument array to prevent command injection
    const result = spawnSync("git", ["diff", "HEAD", "--", relativePath], {
      cwd: projectPath,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (result.error || result.status !== 0) {
      return null;
    }
    return result.stdout || null;
  } catch {
    return null;
  }
}

/**
 * Get all modified files (staged + unstaged + untracked) as a single list.
 */
export function getAllModifiedFiles(projectPath: string): string[] {
  const changes = getGitChanges(projectPath);
  const allFiles = new Set<string>([
    ...changes.staged,
    ...changes.unstaged,
    ...changes.untracked,
  ]);
  return Array.from(allFiles);
}

/**
 * Get the current git branch name.
 * Returns null if not in a git repo or in detached HEAD state.
 */
export function getCurrentBranch(projectPath: string): string | null {
  if (!isGitRepo(projectPath)) {
    return null;
  }
  try {
    const result = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: projectPath,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (result.error || result.status !== 0) {
      return null;
    }
    const branch = result.stdout.trim();
    // Detached HEAD returns "HEAD"
    return branch === "HEAD" ? null : branch;
  } catch {
    return null;
  }
}

/**
 * Get the default branch (main or master) for the repo.
 * Returns null if neither exists.
 */
export function getDefaultBranch(projectPath: string): string | null {
  if (!isGitRepo(projectPath)) {
    return null;
  }
  for (const branch of ["main", "master"]) {
    const result = spawnSync(
      "git",
      ["rev-parse", "--verify", `refs/heads/${branch}`],
      {
        cwd: projectPath,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
      }
    );
    if (!result.error && result.status === 0) {
      return branch;
    }
  }
  return null;
}

/**
 * The change under review as one unified diff: everything since the branch
 * left its base, uncommitted edits and untracked files included. On the base
 * branch, only the uncommitted edits and untracked files. Null outside git or
 * when nothing differs.
 */
export function getBranchDiff(projectPath: string, baseBranch?: string, excludeDir?: string): string | null {
  // `git diff --no-index` exits 1 when the files differ.
  const git = (args: string[], okStatus = 0) => {
    const result = spawnSync("git", args, { cwd: projectPath, encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
    return result.error || (result.status ?? 2) > okStatus ? null : result.stdout;
  };
  const base = baseBranch || getDefaultBranch(projectPath);
  const from = base && getCurrentBranch(projectPath) !== base
      ? git(["merge-base", base, "HEAD"])?.trim() : "HEAD";
  if (!from) return null;
  // Fixed headers (`diff --git a/<path> b/<path>`, renames as delete + add)
  // whatever the user's git config, so every section names its file.
  const format = ["--no-color", "--no-ext-diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"];
  const paths = ["--", ".", ...(excludeDir ? [`:(exclude)${path.relative(projectPath, excludeDir)}`] : [])];
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z", ...paths])?.split("\0").filter(Boolean) ?? [];
  return [
    // --relative: paths from the project folder, even below the repo root.
    git(["diff", ...format, "--relative", from, ...paths]),
    ...untracked.map((file) => git(["diff", ...format, "--no-index", "--", "/dev/null", file], 1)),
  ].join("") || null;
}
