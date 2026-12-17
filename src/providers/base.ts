export interface ReviewRequest {
  instructions: string;
  context: string;
  task?: string;
  focusAreas?: string[];
  /** Language-specific pitfall hints to inject into the prompt (e.g., TypeScript gotchas). */
  languageHints?: string;
  /** Unified git diff of the change: base...working tree. */
  branchDiff?: string;
}

/** The CLIs that review: Codex through `codex exec`, Gemini through `agy`. */
export type Reviewer = "codex" | "gemini";

export const reviewerName: Record<Reviewer, string> = {
  codex: "Codex",
  gemini: "Gemini",
};

/**
 * Compact system prompt for replacement tasks. Non-review deliverables do not
 * carry the review methodology, so this keeps only the essentials: role,
 * grounding/no-fabrication, and upstream/downstream thinking.
 */
const TASK_SYSTEM_PROMPT =
  "You are a staff software engineer. Complete the requested task thoroughly and provide clear, actionable output. "
  + "Ground every claim in the provided code; if something is not present in the context, say so rather than inventing it. "
  + "When relevant, consider whether changes upstream or downstream of the immediate scope would produce a better outcome.";

/**
 * Get the system prompt based on whether a custom task is provided
 */
export function getSystemPrompt(hasTask: boolean): string {
  if (hasTask) {
    return TASK_SYSTEM_PROMPT;
  }

  // The review methodology in <instructions> already carries the phase structure,
  // the diff/pre-existing split and the severity ladder. This nucleus keeps only
  // what the methodology does not state: the role, and the anti-fabrication rules.
  return (
    "You are a staff software engineer performing a code review. "
    + "Follow the review methodology in <instructions>. "
    + "Report only issues you can verify in the provided code. "
    + "Quote the code for [BLOCKING] findings. "
    + "If you suspect an issue but cannot locate confirming code, list it under Questions, "
    + "not as a confirmed finding. "
    + "Search the full provided context before claiming something doesn't exist."
  );
}

/**
 * Build the full prompt for the LLM.
 *
 * Order: content first (code-context, branch-diff), then instructions.
 * LLMs attend better to instructions when the context they apply to has already been read.
 */
export function buildReviewPrompt(request: ReviewRequest): string {
  const parts: string[] = [];

  // 1. Code context (full file contents)
  parts.push("<code-context>");
  parts.push(request.context);
  parts.push("</code-context>");
  parts.push("");

  // 2. Branch diff (when available)
  if (request.branchDiff) {
    parts.push("<branch-diff>");
    parts.push(request.branchDiff);
    parts.push("</branch-diff>");
    parts.push("");
  }

  // 3. Task or instructions
  if (request.task) {
    parts.push("<task>");
    parts.push(request.task);

    if (request.focusAreas && request.focusAreas.length > 0) {
      parts.push("");
      parts.push("## Focus Areas");
      parts.push("");
      for (const area of request.focusAreas) {
        parts.push(`- ${area}`);
      }
    }

    parts.push("</task>");
    parts.push("");
  } else {
    // Default: code review mode
    parts.push("<instructions>");
    parts.push(request.instructions);

    if (request.focusAreas && request.focusAreas.length > 0) {
      parts.push("");
      parts.push("## Specific Focus Areas for This Review");
      parts.push("");
      for (const area of request.focusAreas) {
        parts.push(`- ${area}`);
      }
    }

    parts.push("</instructions>");
    parts.push("");
  }

  // 4. Language-specific hints
  if (request.languageHints) {
    parts.push("<language-hints>");
    parts.push(request.languageHints);
    parts.push("</language-hints>");
    parts.push("");
  }

  return parts.join("\n");
}

/**
 * Neither CLI takes a large bundle in one message (codex exec caps it at
 * 1 MiB; agy keeps only the first ~190 KB), so both read files from a
 * reading list. Codex reads the project; Gemini reads redacted copies in a
 * temp folder. By default agy refuses reads outside that folder and shell
 * commands, and a refusal ends the turn with no output. Asked to list or
 * search, Gemini hands off to a subagent and answers before it returns.
 */
const GROUNDING: Record<Reviewer, string> = {
  codex:
    "Your working directory is the project, in a read-only sandbox. `<code-context>` lists the files most relevant to this change: read them, and anything else you need, from the working tree. Ground your output in code you have read.",
  gemini:
    "Your working directory holds redacted copies of the files `<code-context>` lists, at the paths it gives, and nothing else: the list is complete, and omitted files are not there. Read every one yourself with your file-reading tool, using those relative paths, not through subagents. Long files come in pages: read every page. Do not search the web. Reading anywhere else or running a command is refused, and a refusal ends your turn with no output. Ground your output in what you have read.",
};

/** One self-contained prompt document per reviewer CLI. */
export function composeHandoffPrompt(
  request: ReviewRequest,
  reviewer: Reviewer
): string {
  const hasTask = Boolean(request.task);
  const name = reviewerName[reviewer];
  return [
    hasTask ? "# External Task Handoff" : "# External Review Handoff",
    "",
    hasTask
      ? `You are ${name} completing the task specified below.`
      : `You are ${name} acting as an external reviewer.`,
    "",
    `- ${GROUNDING[reviewer]}`,
    "- This is a read-only task. Do not modify any files.",
    `- Produce the complete ${hasTask ? "deliverable" : "review"} markdown as your final message.`,
    "",
    "<system-instructions>",
    getSystemPrompt(hasTask),
    "</system-instructions>",
    "",
    buildReviewPrompt(request),
  ].join("\n");
}

/** What the write step works from. `drafts` marks a task: merge, don't review. */
export interface WriterInput {
  methodology: string;
  verified: string;
  drafts?: string;
}

const TASK_RULES = [
  "You are Gemini, writing the final deliverable for the task in `<drafts>`. Merge the drafts into one deliverable and apply every correction in `<verified-notes>`.",
  "",
  "- Keep every `file:line` and quoted line of code as the drafts give them, unless a note corrects it.",
  "- Add no claim that neither draft makes.",
  "- Follow *Writing for the Author* in `<methodology>`.",
];

const REVIEW_RULES = [
  "You are Gemini, writing up a code review for two readers: the change's author, and a staff engineer from outside the project who has seen neither the codebase nor the change. Another engineer read the change and checked every finding against the code. `<verified-findings>` holds that engineer's notes: first `## Change`, on what the change is for, how the parts involved work, and what it changes; then the findings.",
  "",
  "Write two sections.",
  "",
  "`## Overview`, for the outside engineer, from the `## Change` notes:",
  "",
  "- What the change is for: the problem and why it matters, in two or three sentences.",
  "- How the parts involved work, at a high level, so a newcomer can follow the rest.",
  "- The main changes, one bullet each: what is added, removed, or connected differently, and in which files. When the way the parts connect has been changed, add a small plain-ASCII diagram.",
  "- What the review found: the verdict, and how many findings at each severity.",
  "",
  "The outside engineer knows none of the project's own terms. Explain each one where it first appears, or describe the thing instead of naming it.",
  "",
  "`## Review`, laid out by *Output Format* in `<methodology>`:",
  "",
  "- Keep each finding's severity, every `file:line`, every quoted line of code, and every fix exactly as given.",
  "- Add no finding, drop no finding, and change no claim. Leave out anything listed as refuted.",
  "- Open the Summary with the verdict.",
  "",
  "Say nothing the notes do not support. Follow *Writing for the Author* in `<methodology>` in both sections.",
];

const tagged = (tag: string, text?: string) =>
  text ? [`<${tag}>`, text, `</${tag}>`, ""] : [];

/**
 * Gemini writes the final document. It runs sealed off from the repo, so it
 * works from facts Claude checked against the code and changes how they
 * read, never what they claim. Task drafts are merged rather than rewritten.
 */
export function composeWriterPrompt({ methodology, verified, drafts }: WriterInput): string {
  return [
    "# Final Write-up",
    "",
    ...(drafts ? TASK_RULES : REVIEW_RULES),
    "",
    "Before you answer, read your draft once as its reader would. Rewrite any sentence that takes a second read or breaks *Writing for the Author*. Change only how it reads, never a claim, a fix, or quoted code.",
    "",
    "Produce the complete markdown as your final message. Use no tools: everything you need is below.",
    "",
    ...tagged("drafts", drafts),
    ...tagged(drafts ? "verified-notes" : "verified-findings", verified),
    ...tagged("methodology", methodology),
  ].join("\n").trimEnd();
}
