import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { ensureBaselineActiveTools } from "../src/agent/core/pi-session.js";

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

test("rootTools contract: ensureBaselineActiveTools keeps explicit tool policy intact", () => {
  let active = ["read"];
  const all = [
    { name: "read", exposure: "direct" },
    { name: "present_intelligent_ui", exposure: "direct" },
    { name: "dismiss_intelligent_ui", exposure: "direct" },
  ];
  const session = {
    getAllTools: () => all,
    getActiveToolNames: () => active,
    setActiveToolsByName: (names: string[]) => {
      active = names;
    },
  };
  ensureBaselineActiveTools(session, [makeTool("present_intelligent_ui"), makeTool("dismiss_intelligent_ui")]);
  assert.ok(active.includes("present_intelligent_ui"));
  assert.ok(active.includes("dismiss_intelligent_ui"));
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
