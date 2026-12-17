---
name: second-opinion
description: Get feedback from Gemini or Codex on your current work (0.7.0)
user-invocable: true
---

# Second Opinion Skill

Codex reviews through the local `codex` CLI (ChatGPT plan) and Gemini through the local `agy` CLI. Both get the same methodology. You check every finding against the code, and Gemini writes the final review from the findings you confirmed.

`/second-opinion [gemini|codex|consensus] [focus or task]`. Provider defaults to `consensus` (both reviewers). `openai` is a deprecated alias for `codex`.

## 1. Parse and Classify

1. First word is the provider only if it is `gemini`, `codex`, `consensus`, or `openai`; otherwise use `consensus`.
2. Parse inline `key=value` options (list below).
3. Move explicitly mentioned file paths into `includeFiles`. For paths outside the project set `allowExternalFiles: true` and confirm first: `dryRun: true`, show the user exactly what would be sent, proceed only after confirmation.
4. Classify the remaining text:
   - **Augment** (default): review focus, concerns, audits, verification requests. Pass each point via `focusAreas`; omit `task` so the full review methodology still runs.
   - **Replace** (rare): a non-review deliverable such as docs or a migration guide. Set `task`; task prompts are self-contained, without the review methodology.
   - When uncertain, augment.
5. Derive a descriptive `sessionName`; in augment mode include the focus.

There is no reasoning-effort option: each CLI keeps its configured effort.

## 2. Prepare

Call `mcp__second-opinion__second_opinion` with `provider`, absolute `projectPath`, `sessionName`, plus `focusAreas` or `task` and requested options. It returns `reviewFile`, `verifiedFile`, `egressManifestFile`, `reviewCommand`, and `writeCommand`.

## 3. Review

Run `reviewCommand` as a background Bash task and tell the user it is running, with the models and `contextTokens`. Reviews take several minutes. Wait for the completion notice; do not poll.

The runner saves each reviewer's output and splices it verbatim into `reviewFile`. Never edit `reviewFile`; the runner rebuilds it whole after every step. If the runner reports a failure, report it with its note. If it notes that Gemini skipped some files, tell the user, and treat Gemini's silence on a file as unread, not clean. **Never rerun a step on your own**: agy bills per token. Offer the command instead; a rerun of `reviewCommand` runs only the reviewers that failed.

## 4. Verify

Read the reviews in `reviewFile`. Check every finding against the code yourself:

- **CONFIRMED**: you read the cited line and can name the input or state that triggers the problem. Quote the line.
- **PLAUSIBLE**: the code fits, but the trigger depends on something you cannot see. Say what would confirm it.
- **REFUTED**: quote the line that shows it cannot happen.

Merge duplicates and note which reviewer found each finding. Set its severity by the methodology. Check that every fix names the right `file:line`. Add findings from any `/code-review` run in this session, credited to Claude.

Write `verifiedFile` with the Write tool. Open it with `## Change`, notes for a staff engineer who knows neither the project nor the change: what the change is for and why; how the parts involved work; and the main changes, one bullet each with the files, saying when the way the parts connect has been changed. Gemini writes the Overview from these notes alone, so state facts you have checked in the code. Then give each kept finding its severity, title, verdict, who found it, the backticked `file:line`, quoted code, the failure scenario, and the fix with its anchor. End with `## Refuted`: one line per refuted finding, with the disproving quote. For a task, write notes instead: what each draft gets right or wrong, and the corrections.

## 5. Write

Run `writeCommand` as a background Bash task. Gemini writes the final review into `reviewFile`: an Overview that introduces the change to a staff engineer new to the project, then the review of your verified findings. If the runner lists anchors missing from the write-up, check whether a finding was dropped and tell the user. If the write step fails, `reviewFile` still holds both reviews and `verifiedFile` holds your findings; report that and offer the command.

## 6. Report

Report the review-file path, egress-manifest path, models, file and token counts, the verdict line, and the findings by severity.

## Inline Options

`maxInputTokens` · `includeFiles` (comma-separated) · `allowExternalFiles` · `includeDeps`/`includeDependencies` · `includeTests` · `includeTypes` · `dryRun` · `focusAreas` (comma-separated).
