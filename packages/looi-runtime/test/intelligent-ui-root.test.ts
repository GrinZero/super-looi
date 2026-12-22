import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { ensureBaselineActiveTools, markSessionExplicitToolPolicy } from "../src/agent/core/pi-session.js";

function makeTool(name: string): AgentTool<any> {
  return {
    name,
    label: name,
    description: `test tool ${name}`,
    parameters: { type: "object", properties: {}, additionalProperties: false } as any,
    execute: async () => ({
      content: [{ type: "text", text: "ok" }],
      details: { ok: true },
    }),
  };
}

test("rootTools contract: ensureBaselineActiveTools respects explicit policy and appends otherwise", () => {
  let activeDefault = ["read"];
  const all = [
    { name: "read", exposure: "direct" },
    { name: "present_intelligent_ui", exposure: "direct" },
    { name: "dismiss_intelligent_ui", exposure: "direct" },
  ];
  const defaultSession = {
    getAllTools: () => all,
    getActiveToolNames: () => activeDefault,
    setActiveToolsByName: (names: string[]) => {
      activeDefault = names;
    },
  };
  ensureBaselineActiveTools(defaultSession, [makeTool("present_intelligent_ui"), makeTool("dismiss_intelligent_ui")]);
  assert.ok(activeDefault.includes("present_intelligent_ui"));
  assert.ok(activeDefault.includes("dismiss_intelligent_ui"));

  // Explicit tool policy session must NOT have rootTools forced into active tools.
  let activeExplicit = ["read"];
  const explicitSession = {
    getAllTools: () => all,
    getActiveToolNames: () => activeExplicit,
    setActiveToolsByName: (names: string[]) => {
      activeExplicit = names;
    },
  };
  markSessionExplicitToolPolicy(explicitSession);
  ensureBaselineActiveTools(explicitSession, [makeTool("present_intelligent_ui"), makeTool("dismiss_intelligent_ui")]);
  assert.deepEqual(activeExplicit, ["read"]);
});

test("rootTools isolation: root-only append logic excludes isolated, check_only, and schedule lanes and rejects conflicts", () => {
  const assembleRootTools = (params: {
    baseTools: AgentTool<any>[];
    rootTools?: AgentTool<any>[];
    isIsolated: boolean;
    lane?: string;
    scheduleExecutionPolicy?: string;
  }): AgentTool<any>[] => {
    const append =
      !params.isIsolated &&
      params.scheduleExecutionPolicy !== "check_only" &&
      params.lane !== "schedule" &&
      params.rootTools?.length
        ? params.rootTools
        : [];
    for (const rt of append) {
      if (params.baseTools.some((existing) => existing.name === rt.name)) {
        throw new Error(`Root tool name conflict: "${rt.name}" already exists`);
      }
    }
    return append.length > 0 ? [...params.baseTools, ...append] : params.baseTools;
  };

  const base = [makeTool("read"), makeTool("memory")];
  const rootOnly = [makeTool("present_intelligent_ui"), makeTool("dismiss_intelligent_ui")];

  const fg = assembleRootTools({ baseTools: base, rootTools: rootOnly, isIsolated: false, lane: "foreground" });
  assert.equal(fg.some((t) => t.name === "present_intelligent_ui"), true);

  const isolated = assembleRootTools({ baseTools: base, rootTools: rootOnly, isIsolated: true, lane: "foreground" });
  assert.equal(isolated.some((t) => t.name === "present_intelligent_ui"), false);

  const schedule = assembleRootTools({ baseTools: base, rootTools: rootOnly, isIsolated: false, lane: "schedule" });
  assert.equal(schedule.some((t) => t.name === "present_intelligent_ui"), false);

  const checkOnly = assembleRootTools({
    baseTools: base,
    rootTools: rootOnly,
    isIsolated: false,
    lane: "foreground",
    scheduleExecutionPolicy: "check_only",
  });
  assert.equal(checkOnly.some((t) => t.name === "present_intelligent_ui"), false);

  assert.throws(
    () =>
      assembleRootTools({
        baseTools: [makeTool("present_intelligent_ui")],
        rootTools: rootOnly,
        isIsolated: false,
        lane: "foreground",
      }),
    /Root tool name conflict/,
  );
});
