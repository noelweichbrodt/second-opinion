import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import * as path from "path";
import { createTempDir, cleanupTempDir, createProjectStructure } from "./test-utils.js";

// Mock config before imports
vi.mock("./config.js", () => ({
  loadConfig: () => ({
    codexModel: "gpt-6.3-astra",
    maxContextTokens: 100000,
    reviewsDir: "second-opinions",
  }),
  loadReviewInstructions: () => "# Review Instructions\nBe constructive.",
  getClaudeProjectsDir: () => "/mock/projects",
}));

// Store handlers captured from the Server mock
type RequestHandler = (request: unknown) => Promise<unknown>;
const capturedHandlers: Map<string, RequestHandler> = new Map();

// Mock MCP SDK - capture handlers when setRequestHandler is called
vi.mock("@modelcontextprotocol/sdk/server/index.js", () => ({
  Server: class MockServer {
    setRequestHandler(schema: { method: string }, handler: RequestHandler) {
      capturedHandlers.set(schema.method, handler);
    }
    async connect() {}
  },
}));

vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class MockTransport {},
}));

vi.mock("@modelcontextprotocol/sdk/types.js", () => ({
  ListToolsRequestSchema: { method: "tools/list" },
  CallToolRequestSchema: { method: "tools/call" },
}));

// Import the actual executeReview and schema to test the real behavior
import { SecondOpinionInputSchema, executeReview } from "./tools/review.js";
// Import createServer to test it
import { createServer, runServer } from "./server.js";

describe("SecondOpinionInputSchema validation", () => {
  it("validates providers and normalizes the deprecated openai alias", () => {
    const validGemini = SecondOpinionInputSchema.safeParse({
      provider: "gemini",
      projectPath: "/test",
    });
    const validCodex = SecondOpinionInputSchema.safeParse({
      provider: "codex",
      projectPath: "/test",
    });
    const validConsensus = SecondOpinionInputSchema.safeParse({
      provider: "consensus",
      projectPath: "/test",
    });
    const deprecatedOpenai = SecondOpinionInputSchema.safeParse({
      provider: "openai",
      projectPath: "/test",
    });
    const invalid = SecondOpinionInputSchema.safeParse({
      provider: "invalid",
      projectPath: "/test",
    });

    expect(validGemini.success).toBe(true);
    expect(validCodex.success).toBe(true);
    expect(validConsensus.success).toBe(true);
    expect(deprecatedOpenai.success).toBe(true);
    if (deprecatedOpenai.success) {
      expect(deprecatedOpenai.data.provider).toBe("codex");
    }
    expect(invalid.success).toBe(false);
  });

  it("requires provider and projectPath", () => {
    const missingProvider = SecondOpinionInputSchema.safeParse({
      projectPath: "/test",
    });
    const missingPath = SecondOpinionInputSchema.safeParse({
      provider: "gemini",
    });

    expect(missingProvider.success).toBe(false);
    expect(missingPath.success).toBe(false);
  });

  it("applies default values", () => {
    const result = SecondOpinionInputSchema.parse({
      provider: "gemini",
      projectPath: "/test",
    });

    expect(result.includeConversation).toBe(true);
    expect(result.includeDependencies).toBe(true);
    expect(result.includeDependents).toBe(true);
    expect(result.includeTests).toBe(true);
    expect(result.includeTypes).toBe(true);
    expect(result.dryRun).toBe(false);
  });
});

describe("executeReview integration", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("server-integration");
    createProjectStructure(tmpDir, {
      "src/index.ts": "export const main = 1;",
      "src/utils.ts": "export const helper = 2;",
    });
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("executes dry run without calling provider", async () => {
    const result = await executeReview({
      provider: "gemini",
      projectPath: tmpDir,
      includeFiles: ["src/index.ts"],
      includeConversation: false,
      includeDependencies: false,
      includeDependents: false,
      includeTests: false,
      includeTypes: false,
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.provider).toBe("gemini");
    expect(result.summary).toBeDefined();
    expect(result.totalTokens).toBeGreaterThan(0);
  });

  it("prepares a review and returns the runner commands", async () => {
    const result = await executeReview({
      provider: "gemini",
      projectPath: tmpDir,
      includeFiles: ["src/index.ts"],
      includeConversation: false,
      includeDependencies: false,
      includeDependents: false,
      includeTests: false,
      includeTypes: false,
      dryRun: false,
    });

    if (result.dryRun) throw new Error("Expected a prepared review");

    expect(result.reviewFile).toContain(".md");
    expect(result.egressManifestFile).toContain(".egress.json");
    expect(result.models).toBe("Gemini (agy default); Gemini (agy default) writes it up");
    expect(result.reviewCommand).toContain(" review ");
  });

  it("throws on invalid projectPath", async () => {
    await expect(
      executeReview({
        provider: "gemini",
        projectPath: "/nonexistent/path",
        includeConversation: false,
        includeDependencies: false,
        includeDependents: false,
        includeTests: false,
        includeTypes: false,
        dryRun: true,
      })
    ).rejects.toThrow();
  });

  it("throws on relative projectPath", async () => {
    await expect(
      executeReview({
        provider: "gemini",
        projectPath: "relative/path",
        includeConversation: false,
        includeDependencies: false,
        includeDependents: false,
        includeTests: false,
        includeTypes: false,
        dryRun: true,
      })
    ).rejects.toThrow("absolute");
  });
});

describe("Tool schema structure", () => {
  it("defines correct tool properties", () => {
    // Verify the expected properties that would be in the tool schema
    const expectedProperties = [
      "provider",
      "projectPath",
      "task",
      "sessionId",
      "includeConversation",
      "includeDependencies",
      "includeDependents",
      "includeTests",
      "includeTypes",
      "maxInputTokens",
      "prNumber",
      "sessionName",
      "focusAreas",
      "includeFiles",
      "allowExternalFiles",
      "dryRun",
    ];

    // These are the properties defined in the input schema
    const schemaKeys = Object.keys(SecondOpinionInputSchema.shape);

    for (const prop of expectedProperties) {
      expect(schemaKeys).toContain(prop);
    }
  });

  it("provider enum contains expected values", () => {
    const validProviders = ["gemini", "codex", "consensus", "openai"];

    for (const provider of validProviders) {
      const result = SecondOpinionInputSchema.safeParse({
        provider,
        projectPath: "/test",
      });
      expect(result.success).toBe(true);
    }
  });
});

describe("createServer", () => {
  beforeEach(() => {
    capturedHandlers.clear();
  });

  it("creates a server instance", () => {
    const server = createServer();
    expect(server).toBeDefined();
  });

  it("registers tools/list handler", () => {
    createServer();
    expect(capturedHandlers.has("tools/list")).toBe(true);
  });

  it("registers tools/call handler", () => {
    createServer();
    expect(capturedHandlers.has("tools/call")).toBe(true);
  });
});

describe("ListToolsRequestSchema handler", () => {
  beforeEach(() => {
    capturedHandlers.clear();
    createServer();
  });

  it("returns tool list with second_opinion", async () => {
    const handler = capturedHandlers.get("tools/list");
    const result = await handler!({});

    expect(result).toHaveProperty("tools");
    expect((result as { tools: unknown[] }).tools).toHaveLength(1);
    expect((result as { tools: { name: string }[] }).tools[0].name).toBe("second_opinion");
  });

  it("includes available providers in description", async () => {
    const handler = capturedHandlers.get("tools/list");
    const result = await handler!({});

    const tool = (result as { tools: { description: string }[] }).tools[0];
    expect(tool.description).toContain("Codex (codex CLI)");
    expect(tool.description).toContain("Gemini (agy)");
    expect(tool.description).toContain("consensus");
    expect(tool.description).toContain("/second-opinion");
  });

  it("includes correct input schema properties", async () => {
    const handler = capturedHandlers.get("tools/list");
    const result = await handler!({});

    const tool = (result as { tools: { inputSchema: { properties: Record<string, unknown> } }[] }).tools[0];
    expect(tool.inputSchema.properties).toHaveProperty("provider");
    expect(tool.inputSchema.properties).toHaveProperty("projectPath");
    expect(tool.inputSchema.properties).toHaveProperty("dryRun");
    expect(tool.inputSchema.properties).toHaveProperty("includeFiles");
  });

  it("describes the provider enum and its deprecated alias", async () => {
    const handler = capturedHandlers.get("tools/list");
    const result = await handler!({});

    const tool = (result as {
      tools: {
        inputSchema: {
          properties: Record<
            string,
            { enum?: string[]; description?: string }
          >;
        };
      }[];
    }).tools[0];
    const provider = tool.inputSchema.properties.provider;

    expect(provider.enum).toEqual([
      "gemini",
      "codex",
      "consensus",
      "openai",
    ]);
    expect(provider.description).toContain(
      "'openai' is a deprecated alias for 'codex'"
    );
  });

  it("derives the wire schema from the zod schema (parity guard)", async () => {
    const handler = capturedHandlers.get("tools/list");
    const result = await handler!({});
    const tool = (result as {
      tools: {
        inputSchema: {
          type: string;
          properties: Record<string, Record<string, unknown>>;
          required: string[];
        };
      }[];
    }).tools[0];
    const schema = tool.inputSchema;

    // Same property set as the zod validator — a field added or removed in
    // SecondOpinionInputSchema must show up here without manual sync.
    const zodKeys = Object.keys(SecondOpinionInputSchema.shape).sort();
    expect(Object.keys(schema.properties).sort()).toEqual(zodKeys);

    // Constraint semantics survive generation.
    expect(schema.type).toBe("object");
    expect(schema.required).toEqual(["provider", "projectPath"]);
    expect(schema.properties).not.toHaveProperty("temperature");
    expect(schema.properties.includeConversation.default).toBe(true);
    expect(schema.properties.allowExternalFiles.default).toBe(false);
    expect(schema.properties.dryRun.default).toBe(false);
    expect(schema.properties.includeFiles.type).toBe("array");
  });

  it("keeps the tools/list wire message within the token budget", async () => {
    const handler = capturedHandlers.get("tools/list");
    const result = await handler!({});
    const wire =
      JSON.stringify({ jsonrpc: "2.0", id: 1, result }) + "\n";

    // Audit acceptance (plans/token-audit.md S2): the definition rides in
    // every MCP session's context. Raising this ceiling is a deliberate,
    // reviewed decision — not a side effect.
    expect(Buffer.byteLength(wire, "utf-8")).toBeLessThanOrEqual(2433);
  });
});

describe("CallToolRequestSchema handler", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = createTempDir("server-call-test");
    createProjectStructure(tmpDir, {
      "src/index.ts": "export const main = 1;",
    });
  });

  afterAll(() => {
    cleanupTempDir(tmpDir);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();
    createServer();
  });

  it("throws for unknown tool", async () => {
    const handler = capturedHandlers.get("tools/call");
    const request = {
      params: {
        name: "unknown_tool",
        arguments: {},
      },
    };

    await expect(handler!(request)).rejects.toThrow("Unknown tool");
  });

  it("handles dry run request", async () => {
    const handler = capturedHandlers.get("tools/call");
    const request = {
      params: {
        name: "second_opinion",
        arguments: {
          provider: "gemini",
          projectPath: tmpDir,
          includeFiles: ["src/index.ts"],
          includeConversation: false,
          includeDependencies: false,
          includeDependents: false,
          includeTests: false,
          includeTypes: false,
          dryRun: true,
        },
      },
    };

    const result = await handler!(request);

    expect(result).toHaveProperty("content");
    const content = (result as { content: { text: string }[] }).content[0].text;
    const parsed = JSON.parse(content);
    expect(parsed.dryRun).toBe(true);
  });

  it("handles actual review request", async () => {
    const handler = capturedHandlers.get("tools/call");
    const request = {
      params: {
        name: "second_opinion",
        arguments: {
          provider: "gemini",
          projectPath: tmpDir,
          includeFiles: ["src/index.ts"],
          includeConversation: false,
          includeDependencies: false,
          includeDependents: false,
          includeTests: false,
          includeTypes: false,
          dryRun: false,
        },
      },
    };

    const result = await handler!(request);

    expect(result).toHaveProperty("content");
    const content = (result as { content: { text: string }[] }).content[0].text;
    const parsed = JSON.parse(content);
    expect(parsed.reviewFile).toBeDefined();
    expect(parsed.egressManifestFile).toBeDefined();
  });

  it("returns a lean prepared-review response", async () => {
    const handler = capturedHandlers.get("tools/call");
    const request = {
      params: {
        name: "second_opinion",
        arguments: {
          provider: "consensus",
          projectPath: tmpDir,
          sessionName: "prepared-response",
          includeFiles: ["src/index.ts"],
          includeConversation: false,
          includeDependencies: false,
          includeDependents: false,
          includeTests: false,
          includeTypes: false,
          dryRun: false,
        },
      },
    };

    const result = await handler!(request);
    const content = (result as { content: { text: string }[] }).content[0].text;
    const parsed = JSON.parse(content);

    expect(parsed).toMatchObject({
      provider: "consensus",
      models: "Codex gpt-6.3-astra + Gemini (agy default); Gemini (agy default) writes it up",
      filesReviewed: expect.any(Number),
      contextTokens: expect.any(Number),
      egress: {
        provider: "consensus",
        projectFilesSent: expect.any(Number),
        externalFilesSent: expect.any(Number),
        blockedFiles: expect.any(Number),
        redactions: expect.any(Number),
      },
    });
    // Full path arrays live in the egress manifest, not the tool result.
    expect(parsed).not.toHaveProperty("summary");
    expect(parsed.egress).not.toHaveProperty("projectFilePaths");
    for (const file of [parsed.reviewFile, parsed.verifiedFile, parsed.egressManifestFile]) {
      expect(path.isAbsolute(file)).toBe(true);
    }
    expect(parsed.verifiedFile).toMatch(/verified\.md$/);
    expect(parsed.reviewCommand).toMatch(/run\.js' review '.+job\.json'$/);
    expect(parsed.writeCommand).toMatch(/run\.js' write '.+job\.json'$/);
    // No effort flag anywhere: the CLIs keep their configured effort.
    expect(parsed.reviewCommand).not.toContain("--effort");
    // Key absent entirely (not null/undefined) when there are no warnings —
    // that is what keeps the lean response lean.
    expect("budgetWarnings" in parsed).toBe(false);
  });

  it("surfaces budget warnings on non-dry-run responses when reductions happened", async () => {
    const handler = capturedHandlers.get("tools/call");
    const bigDir = createTempDir("server-budget-warn");
    createProjectStructure(bigDir, {
      "src/big.ts": `// filler\n${"const x = 1;\n".repeat(3000)}`,
    });

    try {
      const request = {
        params: {
          name: "second_opinion",
          arguments: {
            provider: "codex",
            projectPath: bigDir,
            sessionName: "budget-warning-response",
            includeFiles: ["src/big.ts"],
            maxInputTokens: 100,
            includeConversation: false,
            includeDependencies: false,
            includeDependents: false,
            includeTests: false,
            includeTypes: false,
            dryRun: false,
          },
        },
      };

      const result = await handler!(request);
      const content = (result as { content: { text: string }[] }).content[0].text;
      const parsed = JSON.parse(content);

      expect(Array.isArray(parsed.budgetWarnings)).toBe(true);
      expect(parsed.budgetWarnings.length).toBeGreaterThan(0);
      for (const warning of parsed.budgetWarnings) {
        expect(typeof warning).toBe("string");
      }
    } finally {
      cleanupTempDir(bigDir);
    }
  });

  it("handles validation errors", async () => {
    const handler = capturedHandlers.get("tools/call");
    const request = {
      params: {
        name: "second_opinion",
        arguments: {
          provider: "invalid-provider",
          projectPath: tmpDir,
        },
      },
    };

    const result = await handler!(request);

    expect(result).toHaveProperty("isError", true);
    const content = (result as { content: { text: string }[] }).content[0].text;
    const parsed = JSON.parse(content);
    expect(parsed.success).toBe(false);
    expect(parsed.error).toBeDefined();
  });

  it("handles execution errors", async () => {
    const handler = capturedHandlers.get("tools/call");
    const request = {
      params: {
        name: "second_opinion",
        arguments: {
          provider: "gemini",
          projectPath: "/nonexistent/path",
        },
      },
    };

    const result = await handler!(request);

    expect(result).toHaveProperty("isError", true);
    const content = (result as { content: { text: string }[] }).content[0].text;
    const parsed = JSON.parse(content);
    expect(parsed.success).toBe(false);
  });
});

describe("runServer", () => {
  beforeEach(() => {
    capturedHandlers.clear();
  });

  it("creates server and connects transport", async () => {
    await runServer();

    // Verify handlers were registered
    expect(capturedHandlers.has("tools/list")).toBe(true);
    expect(capturedHandlers.has("tools/call")).toBe(true);
  });
});
