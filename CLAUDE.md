# second-opinion — dev guide

MCP server + `/second-opinion` skill: external reviews from Codex (`codex exec`) and Gemini (`agy`), both local CLIs with their own sign-in. The MCP tool only prepares a review; `src/run.ts` (built to `dist/run.js`) runs the CLIs as background Bash tasks. No model API is called from this code.

Flow and options live in `second-opinion.skill.md` (installed to `~/.claude/commands/second-opinion.md`). Setup and configuration live in `README.md`.

Commands: `npm test` (vitest) · `npm run build` (tsc + installs config).

## Invariants

- No reasoning-effort option anywhere. `codex exec` keeps `model_reasoning_effort` from `~/.codex/config.toml`; agy's effort is part of the model name. Never pass `--effort` to either.
- Reviewer output lands in review files verbatim, never summarized or reformatted. The runner saves each part in the work folder, then rebuilds the review file from `review.template.md` in one pass; nothing splices into the review file in place. Gemini writes the final document (Overview and Review) only from `verified.md`: Claude's notes on the change and the findings Claude checked.
- Both reviewers get a reading list, never the bundle inline: `codex exec` rejects messages over 1 MiB, and agy silently keeps only the first ~190 KB. Codex reads the working tree (read-only sandbox, project as cwd). agy has no read-only mode, so it runs in a temp folder seeded with redacted copies (`gemini.files.json`); by default it refuses reads outside that folder and commands (agy's `permissions.allow` can lift this), and a refusal ends the turn empty.
- agy bills per token: nothing reruns a step automatically.
- OpenAI key patterns in `src/security/redactor.ts` are secret-detection rules, not provider code.
- `templates/second-opinion.md` is the single methodology source. Edit it, then run `npm run gen:template-hashes`; a test fails otherwise. The installer refreshes unmodified copies, preserves customized ones.
- The MCP wire schema derives from zod in `src/tools/review.ts`; a parity test caps its size at 2,433 B.
- Findings are written for the change's author, in plain speech. *Writing for the Author* in the template governs reviewer output and Gemini's write-up alike; triage vocabulary (altitude, rung, reachability) never appears in a finding.
