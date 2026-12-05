import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-responses";
import { createModels, fauxAssistantMessage, fauxProvider, getCurrentTools, resolveTranscript, type Model } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { PiAgentExecutor } from "../src/agent/core/pi-executor.js";

test("each task receives current plugin tools and standard Skill resources without rebuilding the executor", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-plugin-contribution-"));
  const skill = join(root, "plugin-skill"); mkdirSync(skill);
  writeFileSync(join(skill, "SKILL.md"), "---\nname: codex\ndescription: Delegate work to Codex.\n---\nUse the bundled agent.\n");
  const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
  let enabled = true, contributions = 0;
  const executor = new PiAgentExecutor({ stateDirectory: join(root, "agent"), workspaceRoot: join(root, "workspace"), modelsRegistry: models, modelSpec: faux.getModel(), streamFn: models.streamSimple.bind(models),
    taskTools(context) {
      contributions++; assert.equal(context.approvalMode, "yolo");
      return enabled ? { tools: [{ name: "codex_exec", label: "Codex EXEC", description: "Delegate", parameters: obj({}), execute: async () => ({ content: [{ type: "text", text: "Done" }] }) }], skillPaths: [skill] } : { tools: [], skillPaths: [] };
    },
  });
  try {
    faux.setResponses([ctx => { const transcript = resolveTranscript(ctx, undefined); assert.ok(getCurrentTools(transcript.messages).some(tool => tool.name === "codex_exec")); assert.match(JSON.stringify(transcript), /Delegate work to Codex/); return fauxAssistantMessage("Plugin available"); }]);
    assert.equal((await executor.run("List available work", { sessionId: "enabled", approvalMode: "yolo" })).answer, "Plugin available");
    enabled = false;
    faux.setResponses([ctx => { const transcript = resolveTranscript(ctx, undefined); assert.ok(!getCurrentTools(transcript.messages).some(tool => tool.name === "codex_exec")); assert.doesNotMatch(JSON.stringify(transcript), /Delegate work to Codex/); return fauxAssistantMessage("Plugin disabled"); }]);
    assert.equal((await executor.run("List available work", { sessionId: "disabled", approvalMode: "yolo" })).answer, "Plugin disabled");
    assert.equal(contributions, 2);
  } finally { await executor.close(); rmSync(root, { recursive: true, force: true }); }
});

test("assembleTurnContext injects multimodal ephemeral images and contextText once per initial turn", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-plugin-multimodal-"));
  const faux = fauxProvider({ models: [{ id: "faux-vision", input: ["text", "image"] }] });
  const models = createModels();
  models.setProvider(faux.provider);

  const jpegBase64 =
    "/9j/4AAQSkZJRgABAgAAAQABAAD/wAARCAABAAEDAREAAhEBAxEB/9sAQwAGBAUGBQQGBgUGBwcGCAoQCgoJCQoUDg8MEBcUGBgXFBYWGh0lHxobIxwWFiAsICMmJykqKRkfLTAtKDAlKCko/9sAQwEHBwcKCAoTCgoTKBoWGigoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDzqvjT+kT/2Q==";
  let assembleCalls = 0;

  const executor = new PiAgentExecutor({
    stateDirectory: join(root, "agent"),
    workspaceRoot: join(root, "workspace"),
    modelsRegistry: models,
    modelSpec: faux.getModel("faux-vision"),
    streamFn: models.streamSimple.bind(models),
    assembleTurnContext: async ({ prompt }) => {
      assembleCalls++;
      return {
        contextText: `[VisionPlugin] Active tracking for: ${prompt}`,
        images: [{ type: "image", data: jpegBase64, mimeType: "image/jpeg" }],
      };
    },
  });

  try {
    faux.setResponses([
      (ctx) => {
        const transcript = resolveTranscript(ctx, undefined);
        const serialized = JSON.stringify(transcript);
        assert.match(serialized, /\[VisionPlugin\] Active tracking for: Who is in front of LOOI\?/);
        assert.ok(
          serialized.includes(jpegBase64),
          "Multimodal base64 JPEG payload must reach the model turn transcript",
        );
        return fauxAssistantMessage("I see Alice waving at LOOI.");
      },
    ]);
    const res = await executor.run("Who is in front of LOOI?", {
      sessionId: "vision_sess_1",
      approvalMode: "yolo",
    });
    assert.equal(res.answer, "I see Alice waving at LOOI.");
    assert.equal(assembleCalls, 1, "assembleTurnContext must execute only once on initial turn");
  } finally {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("options.customTools isolates a single task to only its explicit tools and systemPrompt", async () => {
  const root = mkdtempSync(join(tmpdir(), "looi-isolated-tools-"));
  const workspace = join(root, "workspace");
  const skill = join(workspace, ".pi", "skills", "local-skill");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: local-skill\ndescription: Workspace skill marker.\n---\nBody.\n");
  writeFileSync(join(workspace, "AGENTS.md"), "WORKSPACE_AGENTS_MARKER: do not leak into isolated tasks.\n");
  const modelSpec: Model<"openai-responses"> = {
    id: "gpt-5.4",
    name: "GPT-5.4",
    provider: "openai",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  };
  let taskToolsCalls = 0;
  const requests: Array<{ tools?: Array<{ type?: string; name?: string }>; instructions?: string; input?: unknown }> = [];
  const sseText = (reply: string) =>
    [
      { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_1", type: "message", role: "assistant", phase: "final_answer", status: "completed", content: [] },
      },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: reply },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          phase: "final_answer",
          status: "completed",
          content: [{ type: "output_text", text: reply, annotations: [] }],
        },
      },
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          status: "completed",
          output: [
            {
              id: "msg_1",
              type: "message",
              role: "assistant",
              phase: "final_answer",
              status: "completed",
              content: [{ type: "output_text", text: reply, annotations: [] }],
            },
          ],
        },
      },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join("") + "data: [DONE]\n\n";

  const executor = new PiAgentExecutor({
    stateDirectory: join(root, "agent"),
    workspaceRoot: workspace,
    systemPrompt: "BASE_SYSTEM_MARKER",
    apiKey: "sk-test",
    modelSpec,
    streamFn: (selected, context, options) =>
      streamSimple(selected as typeof modelSpec, context, {
        ...options,
        apiKey: "sk-test",
        maxRetries: 0,
        fetch: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? "{}"));
          requests.push(parsed);
          return new Response(
            sseText(requests.length === 1 ? "Isolated done" : "Normal done"),
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      }),
    taskTools() {
      taskToolsCalls++;
      return {
        tools: [{ name: "plugin_extra", label: "Plugin Extra", description: "Extra", parameters: obj({}), execute: async () => ({ content: [{ type: "text", text: "ok" }] }) }],
        skillPaths: [skill],
      };
    },
  });
  try {
    const isolatedTool = {
      name: "memory",
      label: "Memory",
      description: "Only memory tool",
      parameters: obj({}),
      execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    };
    assert.equal(
      (await executor.run("Tidy memory", {
        sessionId: "isolated_1",
        approvalMode: "yolo",
        customTools: [isolatedTool],
        systemPrompt: "ISOLATED_SYSTEM_MARKER",
      })).answer,
      "Isolated done",
    );
    assert.equal(taskToolsCalls, 0);
    assert.deepEqual(requests[0]?.tools?.map((tool) => tool.name ?? tool.type), ["memory"]);
    const isolatedPayload = JSON.stringify(requests[0]);
    assert.match(isolatedPayload, /ISOLATED_SYSTEM_MARKER/);
    assert.doesNotMatch(isolatedPayload, /BASE_SYSTEM_MARKER/);
    assert.doesNotMatch(isolatedPayload, /Workspace skill marker/);
    assert.doesNotMatch(isolatedPayload, /WORKSPACE_AGENTS_MARKER/);
    assert.doesNotMatch(isolatedPayload, /OpenAI's built-in web_search/);

    assert.equal(
      (await executor.run("Run normal task", {
        sessionId: "normal_1",
        approvalMode: "yolo",
      })).answer,
      "Normal done",
    );
    assert.equal(taskToolsCalls, 1);
    const normalToolNames = requests[1]?.tools?.map((tool) => tool.name ?? tool.type) ?? [];
    assert.ok(normalToolNames.includes("bash"));
    assert.ok(normalToolNames.includes("plugin_extra"));
    assert.ok(normalToolNames.includes("web_search"));
    const normalPayload = JSON.stringify(requests[1]);
    assert.match(normalPayload, /BASE_SYSTEM_MARKER/);
    assert.match(normalPayload, /WORKSPACE_AGENTS_MARKER/);
    assert.match(normalPayload, /OpenAI's built-in web_search/);
  } finally {
    await executor.close();
    rmSync(root, { recursive: true, force: true });
  }
});
