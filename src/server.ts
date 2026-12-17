import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  SecondOpinionInputSchema,
  executeReview,
  EgressSummary,
} from "./tools/review.js";

/**
 * The wire inputSchema is derived from the zod schema so validation and the
 * advertised contract cannot drift. This definition rides in every MCP
 * session's context — keep it lean.
 */
export function buildToolInputSchema(): Record<string, unknown> {
  const schema = zodToJsonSchema(SecondOpinionInputSchema, {
    $refStrategy: "none",
  }) as Record<string, unknown>;
  // Converter metadata the MCP wire contract doesn't need. (Zod strips
  // unknown keys rather than rejecting them, so additionalProperties:false
  // would also misstate the validator's behavior.)
  delete schema.$schema;
  delete schema.additionalProperties;
  return schema;
}

/**
 * Compact egress echo for non-dry-run responses. The full path lists live in
 * the egress manifest file; re-serializing them into every tool result cost
 * ~2k tokens per call. Dry runs keep the complete detail — that preview is
 * the user-consent surface.
 */
function leanEgress(summary: EgressSummary) {
  return {
    provider: summary.provider,
    projectFilesSent: summary.projectFilesSent,
    externalFilesSent: summary.externalFilesSent,
    blockedFiles: summary.blockedFiles.length,
    redactions: summary.redactions?.totalCount ?? 0,
    prNumber: summary.prContext?.prNumber,
  };
}

/** Non-dry-run responses are serialized compactly; dry runs stay pretty. */
function textResult(payload: unknown, pretty = false) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, pretty ? 2 : undefined),
      },
    ],
  };
}

/**
 * Budget reductions the caller must be able to act on ("raise
 * maxInputTokens") — message strings only, and only when present, so the
 * lean-response goal (I1) is preserved.
 */
function leanWarnings(warnings: { message: string }[]): string[] | undefined {
  return warnings.length > 0 ? warnings.map((w) => w.message) : undefined;
}

export function createServer(): Server {
  const server = new Server(
    {
      name: "second-opinion",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  // List available tools
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "second_opinion",
        description:
          "External review by Codex (codex CLI), Gemini (agy), or both (consensus). " +
          "Bundles context; writes prompts, a review file, and an egress manifest; returns the review and write commands. Complete via /second-opinion.",
        inputSchema: buildToolInputSchema(),
      },
    ],
  }));

  // Handle tool calls
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name !== "second_opinion") {
      throw new Error(`Unknown tool: ${request.params.name}`);
    }

    try {
      // Validate input
      const input = SecondOpinionInputSchema.parse(request.params.arguments);

      // Execute the review
      const result = await executeReview(input);

      // Dry run keeps full egress detail (paths, blocked files, warnings):
      // it is the confirmation surface before content leaves the machine.
      if (result.dryRun) {
        return textResult(
          {
            dryRun: true,
            provider: result.provider,
            summary: result.summary,
            totalTokens: result.totalTokens,
            budgetWarnings: result.budgetWarnings,
            message: result.message,
            prDetectionFailure: result.prDetectionFailure,
          },
          true
        );
      }

      return textResult({
        provider: result.provider,
        models: result.models,
        reviewFile: result.reviewFile,
        verifiedFile: result.verifiedFile,
        egressManifestFile: result.egressManifestFile,
        reviewCommand: result.reviewCommand,
        writeCommand: result.writeCommand,
        filesReviewed: result.filesReviewed,
        contextTokens: result.contextTokens,
        egress: leanEgress(result.summary),
        budgetWarnings: leanWarnings(result.budgetWarnings),
        prDetectionFailure: result.prDetectionFailure,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ success: false, error: message }),
          },
        ],
        isError: true,
      };
    }
  });

  return server;
}

export async function runServer(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
