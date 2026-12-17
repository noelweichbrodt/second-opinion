# Second Opinion

Get code reviews from Codex and Gemini while working in Claude Code.

Second Opinion is an MCP server plus a Claude Code skill. It collects the files, conversation, dependencies, tests, types, rule files, and branch diff relevant to your current work. Codex reviews through your local `codex` CLI and Gemini through your local `agy` (Antigravity) CLI, each with its own sign-in. Claude checks every finding against the code. Gemini then writes the final document: an overview that introduces the change to an engineer new to the project, followed by the review of the findings Claude confirmed.

The MCP server calls no model API and needs no API key.

## Requirements

- Node.js 18+
- Claude Code CLI
- Codex CLI, signed in with a ChatGPT plan (`codex login`)
- Antigravity CLI (`agy`), signed in, for Gemini
- [GitHub CLI (`gh`)](https://cli.github.com/), optional, for pull-request context

## Quick Start

```bash
claude mcp add second-opinion -- npx second-opinion-mcp
```

Then run this in Claude Code:

```text
/second-opinion
```

The review appears in `second-opinions/`.

## Providers

| Provider | Reviewers |
|----------|-----------|
| `codex` | Codex alone |
| `gemini` | Gemini alone |
| `consensus` | Codex and Gemini in parallel (the default) |
| `openai` | Deprecated alias for `codex` |

Gemini writes the final review for every provider. So `codex` alone still sends Gemini Claude's notes on the change and the verified findings, with the code they quote, in the write step.

## How a Review Runs

Reviews take minutes, longer than an MCP tool call should block, so the tool only prepares the work. The skill runs each model step as a background task.

```
/second-opinion
  │
  ├─ 1. MCP tool        bundle and redact context; write prompts, job, review file
  │
  ├─ 2. review step     (background)
  │       codex exec ─── project folder, read-only ───┐
  │       agy ────────── temp folder of redacted copies ┤─► each review, verbatim,
  │                                                     │   into the review file
  ├─ 3. Claude          checks every finding against the code
  │                     CONFIRMED / PLAUSIBLE / REFUTED, quoted line ─► verified.md
  │
  └─ 4. write step      (background)
          agy ────────── verified.md + methodology
                         ─► Overview + Review, top of the file
```

1. The `second_opinion` tool writes one work folder, `second-opinions/<name>/`, holding the reviewer prompts, Gemini's redacted files (`gemini.files.json`), `job.json`, and the review template. Beside it go the review file, `<name>.md`, and the `<name>.egress.json` audit manifest. It returns two commands.
2. `reviewCommand` runs the reviewers in parallel. Each result is saved in the work folder as soon as it arrives, and the review file is rebuilt from the template with every output verbatim. A reviewer that fails leaves a note with its last error line in place of its review. Rerunning the command runs only the reviewers that failed.
3. Claude reads both reviews and checks each finding against the code. It merges duplicates, notes which reviewer found what, and writes `verified.md`. The file opens with notes on the change: what it is for, how the parts involved work, and the main changes it makes.
4. `writeCommand` has Gemini write two sections from `verified.md` alone:
   - **Overview**, for a staff engineer who knows neither the project nor the change: what the change is for, how the parts involved work, the main changes (with a small ASCII diagram when the way the parts connect has been changed), and what the review found.
   - **Review**: the verified findings, with every severity, `file:line`, quoted line, and fix kept as given, and refuted findings left out. The runner reports any anchor in `verified.md` that the write-up lacks.

The finished file reads top to bottom: overview, review, the verified findings, then each reviewer's raw output.

### Why each CLI gets what it gets

- **Codex** reads the working tree itself, in a read-only sandbox, from the project folder. `codex exec` rejects a message over 1 MiB of text, so its prompt carries a reading list instead of file contents. The runner asks for a 1M-token window with compaction at 750k. Codex's model catalog lists 872k as `gpt-6.3-astra`'s largest window, so the window Codex actually grants may be smaller.
- **Gemini** reads its context from files too. agy keeps only about the first 192 KB of a message and drops the rest while still reporting success, so the runner refuses a larger prompt rather than send it. Gemini's prompt carries the methodology and a reading list. The runner seeds a temporary folder with redacted copies of the listed files at their project paths (files outside the project go under `.second-opinion/external/` at their absolute paths), plus the conversation, pull request, and diff under `.second-opinion/`. agy has no read-only mode, but by default it refuses reads outside that folder and shell commands, and a refusal ends the turn with no output, so the prompt tells Gemini both. An allow-rule under `permissions.allow` in agy's `settings.json` lifts the refusal for what it names, in every agy run, this one included. If agy reports fewer input tokens than the prompt and files hold, the runner notes that Gemini skipped some; the check catches only large skips, roughly 40% of the material or more. Reading takes several turns, and each turn re-reads the context so far from agy's cache, so a large review costs more than one pass over the bundle.

Neither command passes a reasoning effort. Codex keeps `model_reasoning_effort` from `~/.codex/config.toml`. For agy, effort is part of the model name (`gemini-4-neon-xhigh`).

agy bills per token. The skill never reruns a step on its own; it offers the command instead.

The Codex prompt still carries the conversation and the diff. A budget large enough to push it past 1 MiB is refused before anything runs, with a message to lower `maxInputTokens`.

## Usage

```text
/second-opinion                                  # Codex + Gemini (default)
/second-opinion codex Review this                # Codex only
/second-opinion gemini Review this               # Gemini only
/second-opinion consensus Security audit this    # both, with a focus
```

Custom text normally adds focus points to the standard review methodology:

```text
/second-opinion Evaluate error handling consistency and find swallowed errors
```

For a different deliverable, the skill sends the text as a replacement task. Task prompts are self-contained: the review methodology and language checklists are not sent with them. Gemini merges the drafts into one deliverable, applying Claude's corrections:

```text
/second-opinion codex Write a migration guide for the changes in this session
```

You can also include another file:

```text
/second-opinion The previous review at reviews/initial.md has been addressed. Verify the fixes.
```

## Context Collection

Your session supplies the context:

- **Session files** — files read, edited, or created
- **Conversation** — what you asked Claude to do
- **Dependencies** — files imported by modified code
- **Dependents** — files that import modified code
- **Tests** — related test files
- **Types** — TypeScript/JSDoc type definitions
- **Branch diff** — everything since the branch left its base, uncommitted edits and new untracked files included; on the base branch, the uncommitted edits and untracked files alone. Every file it touches is sent whole as well, except deleted ones
- **Rule files** — the project's `CLAUDE.md`, `AGENTS.md`, and `REVIEW.md`, which reviewers cite when a change breaks a rule
- **Pull request** — PR metadata, comments, reviews, and changed files when `gh` is available

Context is prioritized by category and fitted into the token budget, 450k estimated tokens (characters / 4) by default. That is roughly 70% of a 1M-token window as Gemini counts it: read through agy's file tool, with a line number on every line, 400 KB of TypeScript declarations came to about 163k tokens. By default agy compacts long before 1M (a full-size review compacted at 463k tokens), so review runs set `AGY_CLI_AUTO_COMPACT_OVERRIDE=75%`, the same 75% Codex gets. The diff may take up to 15% of the budget. Explicitly included files come first, followed by session files, git changes, dependencies, dependents, tests, and types. The dry-run result and completed egress manifest show what was included, omitted, or blocked.

## Security

### What Leaves the Project

Both CLIs send their requests under their own sign-in.

- **Gemini** receives, through agy, the redacted bundle for the review, as files it reads in a temporary folder. By default agy will not read outside it; an allow-rule in agy's settings can change that. agy does let Gemini run web searches through its search tool without asking, so the prompt tells Gemini not to search. For the write-up it receives Claude's notes on the change and the verified findings, with the code they quote.
- **Codex** receives the prompt (methodology, conversation, diff, and reading list), then reads files from the project as it reviews. Its sandbox blocks writes, not reads: it can open files outside the bundle, unredacted, including outside the project. Use `gemini` alone when that matters.

The bundle may contain:

- source files from the project and any explicitly approved external files;
- the session conversation — long histories are deterministically distilled (newest turns verbatim, older turns condensed to excerpts, oldest outlined) to fit a budget of 10% of `maxInputTokens`; and
- project-relative file metadata.

It does not include blocked sensitive files, system files, shell history, or unredacted secrets detected by the scanner. Blocked files are left out of the diff too, and the scanner runs over the diff and the conversation as well as the files.

### Sensitive Path Blocking

Sensitive locations and file types are blocked even when explicitly requested, including:

- SSH, AWS, GPG, cloud, and Kubernetes credentials
- git internals and authentication files
- private keys and service-account credentials
- `.env` variants, Terraform state/secrets, and shell history

A symlink is checked by both its own path and the file it points to, so it cannot reach a blocked file. A symlink inside the project that points to an ordinary file outside it is still sent as a project file. External files are blocked by default and require `allowExternalFiles: true`, including files Claude read outside the project during the session.

### Secret Redaction

Second Opinion scans content for API keys, access tokens, JWTs, database URLs, private keys, passwords, basic-auth URLs, and similar secrets. Matches become `[REDACTED:type]`. This is a safety net, not a replacement for secret management.

Every non-dry-run creates an `.egress.json` manifest recording the provider, model, files included, external paths, blocked files, and what each CLI can see. The tool result echoes only counts (files sent, blocked, redactions) plus the manifest path; dry-run results retain the full path-level detail because they are the confirmation surface before anything leaves the machine.

### Output Directory Validation

`REVIEWS_DIR` must be a relative path and may not contain `..` traversal; absolute paths and values that resolve outside the project are rejected before anything is written. Review, prompt, and manifest files therefore always land inside the project.

### Retention

The work folder keeps the prompts, Gemini's redacted copies of the bundled files (`gemini.files.json`), and both raw outputs. agy also saves each run as a conversation (`agy conversations` lists and cleans them). Keep `second-opinions/` in your project's `.gitignore` (this repository already ignores it), and delete work folders you no longer need.

Files in the reviews folder are never picked up as context for a later review, whether they appear as session files, git changes, or in the diff. Name one in `includeFiles` to send it, for example to verify fixes against an earlier review.

## Configuration

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `CODEX_MODEL` | `gpt-6.3-astra` | Model for `codex exec` |
| `AGY_MODEL` | agy's configured model | agy model name, effort included (`gemini-4-neon-xhigh`) |
| `MAX_CONTEXT_TOKENS` | `450000` | Default context-bundle token budget; a per-call `maxInputTokens` overrides it |
| `REVIEWS_DIR` | `second-opinions` | Output directory relative to the project |

`GEMINI_API_KEY`, `GEMINI_MODEL`, `TEMPERATURE`, `MAX_OUTPUT_TOKENS`, and the rate-limit settings were removed with the Gemini API in 0.8.0 and are ignored. `GEMINI_MODEL` was not carried over to `AGY_MODEL` because its API aliases (`gemini-pro-latest`) are not agy model names.

### Config File

Create `~/.config/second-opinion/config.json`:

```json
{
  "codexModel": "gpt-6.3-astra",
  "agyModel": "gemini-4-neon-xhigh",
  "maxContextTokens": 450000,
  "reviewsDir": "second-opinions"
}
```

Environment variables take precedence.

### Custom Review Instructions

Create `~/.config/second-opinion/second-opinion.md` for global instructions, or `second-opinion.md` in a project root for project-specific instructions.

## Tool Parameters

| Parameter | Required | Default | Description |
|-----------|----------|---------|-------------|
| `provider` | Yes | — | `gemini`, `codex`, or `consensus`; deprecated `openai` normalizes to `codex` |
| `projectPath` | Yes | — | Absolute project path |
| `task` | No | — | Replacement-mode task; omit for a standard review |
| `sessionId` | No | latest | Claude Code session ID |
| `sessionName` | No | auto | Output filename stem |
| `includeFiles` | No | — | Additional files or directories |
| `allowExternalFiles` | No | `false` | Permit files outside the project, named or read in the session |
| `dryRun` | No | `false` | Preview egress without preparing or running a review |
| `includeConversation` | No | `true` | Include session conversation context |
| `includeDependencies` | No | `true` | Include imported files |
| `includeDependents` | No | `true` | Include importing files |
| `includeTests` | No | `true` | Include related tests |
| `includeTypes` | No | `true` | Include referenced types |
| `maxInputTokens` | No | `450000` | Context token budget |
| `focusAreas` | No | — | Extra points inside the standard review methodology |

## License

MIT
