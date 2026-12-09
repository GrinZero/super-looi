import { tool } from "@openai/agents-realtime";
import { createVoiceToolDefinitions } from "./definitions.js";
import type { VoiceToolHost } from "./types.js";

export function createVoiceTools(host: VoiceToolHost, apiKey = "") {
  return createVoiceToolDefinitions(host, apiKey).map((definition) =>
    tool({
      name: definition.schema.name,
      description: definition.schema.description,
      parameters: definition.schema.parameters,
      // Preserve the provider/native failure in the model-visible receipt as well
      // as the socket observer's execution record.
      errorFunction: (_context, error) => definition.formatError(error),
      execute: async (args, _context, details) =>
        definition.execute(
          (args ?? {}) as Record<string, unknown>,
          details?.toolCall?.callId ?? "",
          host.signal,
        ),
    }),
  );
}
