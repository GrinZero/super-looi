import { el, formatBytes } from "./dom.ts";
import { createIcon } from "./icons.ts";
import { makeBtn } from "./ui-helpers.ts";

export type JsonNodeKind = "object" | "array" | "string" | "number" | "boolean" | "null" | "unknown";

export interface JsonSummaryNode {
  readonly key: string;
  readonly kind: JsonNodeKind;
  readonly badge: string;
  readonly preview: string;
  readonly complete: boolean;
  readonly children?: readonly JsonSummaryNode[];
  readonly omittedChildren?: number;
}

export interface TraceQuickFacts {
  readonly taskId?: string;
  readonly platform?: string;
  readonly version?: string;
  readonly observationsCount?: number;
  readonly observationsTruncated?: boolean;
  readonly transcriptStatus?: string;
  readonly pluginsCount?: number;
}

export interface RenderedJsonSummary {
  readonly root: HTMLElement;
  setLoadingMore(loading: boolean): void;
  setDownloading(downloading: boolean): void;
}

export interface JsonSummaryResult {
  readonly rootKind: JsonNodeKind;
  readonly partial: boolean;
  readonly parseError?: string;
  readonly nodes: readonly JsonSummaryNode[];
  readonly omittedTopLevel?: number;
  readonly traceFacts?: TraceQuickFacts;
}

const MAX_CHILDREN_PER_NODE = 50;
const MAX_DEPTH = 3;
const MAX_PREVIEW_CHARS = 120;
const MAX_JSON_PARSE_BYTES = 2 * 1024 * 1024;
const MAX_PARTIAL_PARSE_SLICE = 64 * 1024;

const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function clipPreview(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_PREVIEW_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_PREVIEW_CHARS)}… (${raw.length} chars)`;
}

function summarizeValue(key: string, value: unknown, depth: number): JsonSummaryNode {
  if (value === null) {
    return { key, kind: "null", badge: "null", preview: "null", complete: true };
  }
  if (typeof value === "boolean") {
    return { key, kind: "boolean", badge: "bool", preview: String(value), complete: true };
  }
  if (typeof value === "number") {
    return { key, kind: "number", badge: "num", preview: String(value), complete: true };
  }
  if (typeof value === "string") {
    return {
      key,
      kind: "string",
      badge: `str · ${value.length}`,
      preview: `"${clipPreview(value)}"`,
      complete: true,
    };
  }
  if (Array.isArray(value)) {
    const count = value.length;
    if (depth >= MAX_DEPTH || count === 0) {
      return {
        key,
        kind: "array",
        badge: `[${count}]`,
        preview: count === 0 ? "[]" : `${count} 项`,
        complete: true,
      };
    }
    const slice = value.slice(0, MAX_CHILDREN_PER_NODE);
    const children = slice.map((item, idx) => {
      const label = buildArrayItemLabel(idx, item);
      return summarizeValue(label, item, depth + 1);
    });
    return {
      key,
      kind: "array",
      badge: `[${count}]`,
      preview: `${count} 项`,
      complete: true,
      children,
      ...(count > MAX_CHILDREN_PER_NODE ? { omittedChildren: count - MAX_CHILDREN_PER_NODE } : {}),
    };
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const count = entries.length;
    const keyPreview = entries.slice(0, 4).map(([k]) => k).join(", ");
    if (depth >= MAX_DEPTH || count === 0) {
      return {
        key,
        kind: "object",
        badge: `{${count}}`,
        preview: count === 0 ? "{}" : `{ ${keyPreview}${count > 4 ? ", …" : ""} }`,
        complete: true,
      };
    }
    const slice = entries.slice(0, MAX_CHILDREN_PER_NODE);
    const children = slice.map(([k, v]) => summarizeValue(k, v, depth + 1));
    return {
      key,
      kind: "object",
      badge: `{${count}}`,
      preview: `{ ${keyPreview}${count > 4 ? ", …" : ""} }`,
      complete: true,
      children,
      ...(count > MAX_CHILDREN_PER_NODE ? { omittedChildren: count - MAX_CHILDREN_PER_NODE } : {}),
    };
  }
  return { key, kind: "unknown", badge: typeof value, preview: String(value), complete: true };
}

function buildArrayItemLabel(idx: number, item: unknown): string {
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const rec = item as Record<string, unknown>;
    const tag = rec.name ?? rec.id ?? rec.type ?? rec.role;
    if (typeof tag === "string" && tag.trim()) {
      return `[${idx}] ${tag.trim().slice(0, 40)}`;
    }
  }
  return `[${idx}]`;
}

function extractTraceFactsFromObject(obj: Record<string, unknown>): TraceQuickFacts | undefined {
  if (obj.schemaVersion !== 1 || !obj.meta || typeof obj.meta !== "object") return undefined;
  const meta = obj.meta as Record<string, unknown>;
  const transcript = obj.sessionTranscript as Record<string, unknown> | undefined;
  return {
    ...(typeof meta.taskId === "string" ? { taskId: meta.taskId } : {}),
    ...(typeof meta.platform === "string" ? { platform: meta.platform } : {}),
    ...(typeof meta.version === "string" ? { version: meta.version } : {}),
    ...(Array.isArray(obj.observations) ? { observationsCount: obj.observations.length } : {}),
    ...(typeof transcript?.status === "string" ? { transcriptStatus: transcript.status } : {}),
    ...(Array.isArray(obj.plugins) ? { pluginsCount: obj.plugins.length } : {}),
  };
}

function skipWs(text: string, pos: number): number {
  let i = pos;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) i++;
    else break;
  }
  return i;
}

function readJsonStringEnd(text: string, startQuote: number): { end: number; complete: boolean; value: string } {
  let i = startQuote + 1;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 92) {
      i += 2;
      continue;
    }
    if (ch === 34) {
      const raw = text.slice(startQuote, i + 1);
      try {
        return { end: i + 1, complete: true, value: JSON.parse(raw) as string };
      } catch {
        return { end: i + 1, complete: true, value: text.slice(startQuote + 1, i) };
      }
    }
    i++;
  }
  return { end: text.length, complete: false, value: text.slice(startQuote + 1) };
}

function scanBalancedCompound(
  text: string,
  start: number,
  openCh: string,
  closeCh: string,
): { end: number; complete: boolean; directItems: number } {
  let depth = 0;
  let inString = false;
  let directItems = 0;
  let sawValueAtDepth1 = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      if (depth === 1) sawValueAtDepth1 = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      if (depth === 1) sawValueAtDepth1 = true;
      depth++;
      continue;
    }
    if (ch === "}" || ch === "]") {
      if (depth === 1 && sawValueAtDepth1) {
        directItems++;
        sawValueAtDepth1 = false;
      }
      depth--;
      if (depth === 0 && ch === closeCh) {
        return { end: i + 1, complete: true, directItems };
      }
      continue;
    }
    if (depth === 1) {
      if (ch === ",") {
        if (sawValueAtDepth1) {
          directItems++;
          sawValueAtDepth1 = false;
        }
      } else if (ch !== " " && ch !== "\n" && ch !== "\r" && ch !== "\t" && ch !== openCh) {
        sawValueAtDepth1 = true;
      }
    }
  }
  if (sawValueAtDepth1) directItems++;
  return { end: text.length, complete: false, directItems };
}

function scanScalarEnd(text: string, start: number): { end: number; raw: string } {
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "," || ch === "}" || ch === "]" || ch === " " || ch === "\n" || ch === "\r" || ch === "\t") break;
    i++;
  }
  return { end: i, raw: text.slice(start, i) };
}

function scanPartialJson(text: string): JsonSummaryResult {
  const start = skipWs(text, 0);
  if (start >= text.length) {
    return { rootKind: "unknown", partial: true, parseError: "空内容", nodes: [] };
  }
  const first = text[start]!;
  if (first !== "{" && first !== "[") {
    return {
      rootKind: "unknown",
      partial: true,
      parseError: "无法识别为 JSON 对象或数组",
      nodes: [],
    };
  }

  const isObj = first === "{";
  const nodes: JsonSummaryNode[] = [];
  let traceMeta: Record<string, unknown> | undefined;
  let schemaVersion: unknown;
  let obsCount: number | undefined;
  let obsTruncated = false;
  let i = skipWs(text, start + 1);
  let idx = 0;

  while (i < text.length && nodes.length < MAX_CHILDREN_PER_NODE) {
    if ((isObj && text[i] === "}") || (!isObj && text[i] === "]")) break;

    let key = `[${idx}]`;
    if (isObj) {
      if (text[i] !== '"') break;
      const keyRes = readJsonStringEnd(text, i);
      if (!keyRes.complete) break;
      key = keyRes.value;
      i = skipWs(text, keyRes.end);
      if (text[i] !== ":") break;
      i = skipWs(text, i + 1);
    }
    if (i >= text.length) break;

    const valCh = text[i]!;
    if (valCh === '"') {
      const strRes = readJsonStringEnd(text, i);
      nodes.push({
        key,
        kind: "string",
        badge: strRes.complete ? `str · ${strRes.value.length}` : `str · ${strRes.value.length}+`,
        preview: `"${clipPreview(strRes.value)}"${strRes.complete ? "" : " (未闭合)"}`,
        complete: strRes.complete,
      });
      i = strRes.end;
    } else if (valCh === "{" || valCh === "[") {
      const closeCh = valCh === "{" ? "}" : "]";
      const kind: JsonNodeKind = valCh === "{" ? "object" : "array";
      const scan = scanBalancedCompound(text, i, valCh, closeCh);
      const rawSlice = text.slice(i, scan.end);
      const sliceBytes = utf8ByteLength(rawSlice);
      if (scan.complete && rawSlice.length <= MAX_PARTIAL_PARSE_SLICE) {
        try {
          const parsed = JSON.parse(rawSlice) as unknown;
          nodes.push(summarizeValue(key, parsed, 1));
          if (key === "meta" && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            traceMeta = parsed as Record<string, unknown>;
          }
          if (key === "observations" && Array.isArray(parsed)) {
            obsCount = parsed.length;
            obsTruncated = false;
          }
        } catch {
          nodes.push({
            key,
            kind,
            badge: kind === "array" ? `[${scan.directItems}]` : `{${scan.directItems}}`,
            preview: `${formatBytes(sliceBytes)}`,
            complete: true,
          });
        }
      } else {
        if (key === "observations" && kind === "array") {
          obsCount = scan.directItems;
          obsTruncated = !scan.complete;
        }
        const suffix = scan.complete ? "" : "+ (截断)";
        nodes.push({
          key,
          kind,
          badge: kind === "array" ? `[${scan.directItems}${suffix}]` : `{${scan.directItems}${suffix}}`,
          preview: scan.complete
            ? `完整 · ${formatBytes(sliceBytes)}`
            : `已扫描 ${scan.directItems} 项 · ${formatBytes(sliceBytes)}（当前片段末尾未闭合）`,
          complete: scan.complete,
        });
      }
      i = scan.end;
    } else {
      const scalar = scanScalarEnd(text, i);
      const raw = scalar.raw;
      let kind: JsonNodeKind = "unknown";
      let badge = "val";
      if (raw === "true" || raw === "false") {
        kind = "boolean";
        badge = "bool";
      } else if (raw === "null") {
        kind = "null";
        badge = "null";
      } else if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)) {
        kind = "number";
        badge = "num";
        if (key === "schemaVersion") schemaVersion = Number(raw);
      }
      nodes.push({ key, kind, badge, preview: raw || "(truncated)", complete: scalar.end < text.length });
      i = scalar.end;
    }

    idx++;
    i = skipWs(text, i);
    if (text[i] === ",") {
      i = skipWs(text, i + 1);
    } else {
      break;
    }
  }

  const traceFacts: TraceQuickFacts | undefined =
    schemaVersion === 1 && traceMeta
      ? {
          ...(typeof traceMeta.taskId === "string" ? { taskId: traceMeta.taskId } : {}),
          ...(typeof traceMeta.platform === "string" ? { platform: traceMeta.platform } : {}),
          ...(typeof traceMeta.version === "string" ? { version: traceMeta.version } : {}),
          ...(obsCount !== undefined ? { observationsCount: obsCount, observationsTruncated: obsTruncated } : {}),
        }
      : undefined;

  return {
    rootKind: isObj ? "object" : "array",
    partial: true,
    nodes,
    ...(traceFacts ? { traceFacts } : {}),
  };
}

export function buildJsonSummary(
  text: string,
  options: { readonly totalBytes?: number; readonly truncated?: boolean } = {},
): JsonSummaryResult {
  const truncated = Boolean(options.truncated);
  if (!truncated && text.length <= MAX_JSON_PARSE_BYTES) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (Array.isArray(parsed)) {
        const slice = parsed.slice(0, MAX_CHILDREN_PER_NODE);
        return {
          rootKind: "array",
          partial: false,
          nodes: slice.map((item, idx) => summarizeValue(buildArrayItemLabel(idx, item), item, 1)),
          ...(parsed.length > MAX_CHILDREN_PER_NODE ? { omittedTopLevel: parsed.length - MAX_CHILDREN_PER_NODE } : {}),
        };
      }
      if (parsed && typeof parsed === "object") {
        const rec = parsed as Record<string, unknown>;
        const entries = Object.entries(rec);
        const slice = entries.slice(0, MAX_CHILDREN_PER_NODE);
        const traceFacts = extractTraceFactsFromObject(rec);
        return {
          rootKind: "object",
          partial: false,
          nodes: slice.map(([k, v]) => summarizeValue(k, v, 1)),
          ...(entries.length > MAX_CHILDREN_PER_NODE ? { omittedTopLevel: entries.length - MAX_CHILDREN_PER_NODE } : {}),
          ...(traceFacts ? { traceFacts } : {}),
        };
      }
      return {
        rootKind: typeof parsed === "string" ? "string" : typeof parsed === "number" ? "number" : typeof parsed === "boolean" ? "boolean" : "null",
        partial: false,
        nodes: [summarizeValue("$", parsed, 1)],
      };
    } catch {
      // Fall through to partial scanner for malformed or JSONL-like previews.
    }
  }
  return scanPartialJson(text);
}

function renderSummaryNode(node: JsonSummaryNode, depth: number): HTMLElement {
  const hasChildren = Boolean(node.children && node.children.length > 0);
  const badgeTone =
    node.kind === "string"
      ? "wb-json-badge-str"
      : node.kind === "number"
        ? "wb-json-badge-num"
        : node.kind === "boolean" || node.kind === "null"
          ? "wb-json-badge-kw"
          : "";

  if (!hasChildren) {
    return el(
      "div",
      { class: "wb-json-leaf" },
      el("span", { class: "wb-json-key wb-mono" }, node.key),
      el("span", { class: `wb-json-badge wb-mono ${badgeTone}` }, node.badge),
      el("span", { class: "wb-json-val wb-mono wb-truncate", title: node.preview }, node.preview),
    );
  }

  const details = el(
    "details",
    { class: "wb-json-node", ...(depth === 0 && (node.key === "meta" || node.key === "task") ? { open: true } : {}) },
    el(
      "summary",
      { class: "wb-json-summary-row" },
      el("span", { class: "wb-json-key wb-mono" }, node.key),
      el("span", { class: `wb-json-badge wb-mono ${badgeTone}` }, node.badge),
      el("span", { class: "wb-json-val wb-mono wb-truncate" }, node.preview),
    ),
    el(
      "div",
      { class: "wb-json-children" },
      ...node.children!.map((child) => renderSummaryNode(child, depth + 1)),
      node.omittedChildren
        ? el("div", { class: "wb-json-omitted wb-muted" }, `… 其余 ${node.omittedChildren} 项已折叠省略，可切换源码或下载查看完整内容`)
        : null,
    ),
  );
  return details;
}

export function renderJsonSummaryView(
  text: string,
  options: {
    readonly loadedBytes: number;
    readonly totalBytes: number;
    readonly truncated: boolean;
    readonly canLoadMore?: boolean;
    readonly loadingMore?: boolean;
    readonly downloading?: boolean;
  },
  actions: {
    readonly onSwitchSource: () => void;
    readonly onLoadMore?: () => void;
    readonly onDownload?: () => void;
  },
): RenderedJsonSummary {
  const summary = buildJsonSummary(text, { totalBytes: options.totalBytes, truncated: options.truncated });
  const wrap = el("div", { class: "wb-json-summary" });

  if (summary.traceFacts) {
    const f = summary.traceFacts;
    const cells: HTMLElement[] = [];
    if (f.taskId) cells.push(el("div", { class: "wb-meta-cell" }, el("span", { class: "wb-meta-label" }, "Task ID"), el("span", { class: "wb-meta-val wb-mono wb-truncate", title: f.taskId }, f.taskId)));
    if (f.platform || f.version) cells.push(el("div", { class: "wb-meta-cell" }, el("span", { class: "wb-meta-label" }, "来源版本"), el("span", { class: "wb-meta-val wb-mono" }, `${f.platform ?? "—"} · v${f.version ?? "—"}`)));
    if (f.observationsCount !== undefined) cells.push(el("div", { class: "wb-meta-cell" }, el("span", { class: "wb-meta-label" }, "Observations"), el("span", { class: "wb-meta-val wb-num" }, `${f.observationsCount}${f.observationsTruncated ? "+" : ""}`)));
    if (f.transcriptStatus) cells.push(el("div", { class: "wb-meta-cell" }, el("span", { class: "wb-meta-label" }, "Transcript"), el("span", { class: "wb-meta-val wb-mono" }, f.transcriptStatus)));
    if (cells.length > 0) {
      wrap.appendChild(el("div", { class: "wb-meta-ribbon wb-json-meta-grid" }, ...cells));
    }
  }

  const statusText = summary.partial
    ? `当前基于已加载片段解析（${formatBytes(options.loadedBytes)} / ${formatBytes(options.totalBytes)}），共识别 ${summary.nodes.length} 个顶层节点。`
    : `已解析完整 JSON（${summary.rootKind === "array" ? "数组" : "对象"}，${summary.nodes.length}${summary.omittedTopLevel ? `+${summary.omittedTopLevel}` : ""} 个顶层节点）。`;

  const loadMoreBtn =
    options.truncated && options.canLoadMore !== false && actions.onLoadMore
      ? makeBtn({
          label: options.loadingMore ? "加载中..." : "加载下一段",
          size: "sm",
          variant: "subtle",
          disabled: options.loadingMore,
          onClick: actions.onLoadMore,
        })
      : null;

  const downloadBtn = actions.onDownload
    ? makeBtn({
        label: "下载原文件",
        icon: "download",
        size: "sm",
        variant: "subtle",
        disabled: options.downloading,
        onClick: actions.onDownload,
      })
    : null;

  wrap.appendChild(
    el(
      "div",
      { class: "wb-empty-inline" },
      el("span", { class: "wb-row", style: "gap:6px;" }, createIcon("file-code", 14), el("span", null, statusText)),
      el(
        "div",
        { class: "wb-row", style: "gap:6px;flex-shrink:0;" },
        loadMoreBtn,
        downloadBtn,
        makeBtn({ label: "查看源码", size: "sm", variant: "ghost", onClick: actions.onSwitchSource }),
      ),
    ),
  );

  if (summary.nodes.length === 0) {
    wrap.appendChild(
      el(
        "div",
        { class: "wb-empty-inline" },
        el("span", null, summary.parseError ?? "未在当前片段中识别到可折叠的 JSON 结构节点（可能是 JSONL 或纯文本）。"),
      ),
    );
  } else {
    const tree = el("div", { class: "wb-json-tree" });
    for (const node of summary.nodes) {
      tree.appendChild(renderSummaryNode(node, 0));
    }
    if (summary.omittedTopLevel) {
      tree.appendChild(
        el("div", { class: "wb-json-omitted wb-muted" }, `… 另有 ${summary.omittedTopLevel} 个顶层项未展开，请下载原文件或切换源码视图查看。`),
      );
    }
    wrap.appendChild(tree);
  }

  return {
    root: wrap,
    setLoadingMore(loading: boolean) {
      if (!loadMoreBtn) return;
      loadMoreBtn.disabled = loading;
      loadMoreBtn.replaceChildren(el("span", null, loading ? "加载中..." : "加载下一段"));
    },
    setDownloading(downloading: boolean) {
      if (!downloadBtn) return;
      downloadBtn.disabled = downloading;
    },
  };
}
