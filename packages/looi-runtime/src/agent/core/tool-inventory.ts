export interface ToolDetails {
  name: string;
  description: string;
  inputSchema: string;
  source?: string;
  exposure?: string;
}

export function describeTool(tool: {
  name: string;
  description: string;
  parameters: unknown;
  sourceInfo?: { path: string };
  exposure?: string;
}): ToolDetails {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: JSON.stringify(tool.parameters, null, 2),
    source: tool.sourceInfo?.path,
    exposure: tool.exposure,
  };
}
