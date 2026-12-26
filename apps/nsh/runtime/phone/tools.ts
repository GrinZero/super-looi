import type { AgentTool } from "@earendil-works/pi-agent-core";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { validateMobileManagementCall } from "@super-looi/orca-bridge-protocol";
import type { PhoneController } from "./controller.js";
import { delay } from "./recipes.js";

export function phoneTools(controller: PhoneController | undefined, taskId: string, voice: boolean,
  model?: { providerId: string; modelId: string }): AgentTool<any>[] {
  const capability = controller?.driver({ op: "status" }).capability;
  if (!controller || !capability?.enabled) return [];
  const lane = voice ? "voice" : "tasks";
  const source = model ? `${lane} · ${model.providerId}/${model.modelId}` : lane;
  const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
  const parameters = obj({
    kind: oneOf(["timer", "rain"]),
    minutes: opt(int({ minimum: 1, maximum: 99 })),
    city: opt(str()),
    display: opt(oneOf(["foreground", "virtual"])),
  });
  const execute: AgentTool<typeof parameters> = {
    name: "phone_task",
    label: "操作本机应用",
    description: "在本机填写计时器（只填写，绝不启动）或读取天气应用今日降雨概率。用户要求后台时必须指定 virtual。按手机核对结果答复，失败或结果未知时禁止重试。",
    parameters,
    executionMode: "sequential",
    execute: async (_id, input, signal) => {
      if (signal?.aborted) return reply("已停止");
      // One physical operation per user task, including retries with a new tool-call id.
      const { params } = validateMobileManagementCall("mobile.phone.run", {
        taskId, runId: taskId, mobileDeviceId: "local", goal: input, display: input.display ?? "foreground",
      });
      const record = controller.submit(source, params as unknown as import("@super-looi/orca-bridge-protocol").PhoneRequest);
      const stop = () => controller.cancel(source, taskId, taskId);
      signal?.addEventListener("abort", stop, { once: true });
      try {
        while (["authorizing", "running", "waiting"].includes(record.state)) await delay(200);
      } finally {
        signal?.removeEventListener("abort", stop);
      }
      return reply(record.result ?? JSON.stringify(record.error ?? { state: record.state }));
    },
  };
  return [{
    name: "phone_status", label: "本机操控能力", description: "查询本机前台和后台副屏支持情况",
    parameters: obj({}), execute: async () => reply(JSON.stringify(controller.driver({ op: "status" }).capability)),
  }, execute];
}
