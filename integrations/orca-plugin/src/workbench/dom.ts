export type ChildInput = Node | string | number | boolean | null | undefined | readonly ChildInput[];

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number | boolean | undefined> | null,
  ...children: ChildInput[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === false) continue;
      if (v === true) {
        node.setAttribute(k, "");
      } else {
        node.setAttribute(k, String(v));
      }
    }
  }
  appendChildren(node, children);
  return node;
}

export function appendChildren(parent: Node, children: readonly ChildInput[]): void {
  for (const child of children) {
    if (child === null || child === undefined || typeof child === "boolean") continue;
    if (Array.isArray(child)) {
      appendChildren(parent, child);
    } else if (typeof child === "string" || typeof child === "number") {
      parent.appendChild(document.createTextNode(String(child)));
    } else {
      parent.appendChild(child as Node);
    }
  }
}

export function statusMeta(status?: string): { text: string; toneClass: string } {
  switch (status) {
    case "connected":
      return { text: "已连接", toneClass: "wb-badge-success" };
    case "waiting":
      return { text: "等待连接", toneClass: "wb-badge-accent" };
    case "backgrounded":
      return { text: "后台休眠 (offline_backgrounded)", toneClass: "wb-badge-warning" };
    case "reconnecting":
      return { text: "断线重连中", toneClass: "wb-badge-warning" };
    case "error":
      return { text: "连接异常", toneClass: "wb-badge-danger" };
    default:
      return { text: "未配对", toneClass: "" };
  }
}

export function formatRelativeTime(timestampMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 10) return "刚刚";
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return new Date(timestampMs).toLocaleString();
}

export function formatBytes(bytes?: number): string {
  if (bytes === undefined) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below.
    }
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const ok = document.execCommand("copy");
  textarea.remove();
  return ok;
}

export type MarkdownToken =
  | { kind: "heading"; level: number; text: string }
  | { kind: "code"; lang: string; text: string }
  | { kind: "quote"; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] }
  | { kind: "hr" }
  | { kind: "paragraph"; text: string };

export function parseMarkdownBlocks(markdown: string): MarkdownToken[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownToken[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i++;
      continue;
    }
    if (line.startsWith("```")) {
      const lang = line.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: "code", lang, text: codeLines.join("\n") });
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1]!.length, text: heading[2]! });
      i++;
      continue;
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      blocks.push({ kind: "hr" });
      i++;
      continue;
    }
    if (line.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").startsWith(">")) {
        quoteLines.push((lines[i] ?? "").replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({ kind: "quote", text: quoteLines.join(" ") });
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""));
        i++;
      }
      blocks.push({ kind: "ul", items });
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      blocks.push({ kind: "ol", items });
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      !(lines[i] ?? "").startsWith("```") &&
      !/^(#{1,6})\s+/.test(lines[i] ?? "") &&
      !/^\s*([-*+]|\d+\.)\s+/.test(lines[i] ?? "") &&
      !(lines[i] ?? "").startsWith(">")
    ) {
      para.push(lines[i] ?? "");
      i++;
    }
    blocks.push({ kind: "paragraph", text: para.join(" ") });
  }
  return blocks;
}

export type InlineSegment =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "strong"; value: string }
  | { kind: "em"; value: string }
  | { kind: "link"; label: string; href: string };

export function parseInlineSegments(text: string): InlineSegment[] {
  const out: InlineSegment[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\(([^)]+)\))/g;
  let lastIdx = 0;
  for (const match of text.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > lastIdx) out.push({ kind: "text", value: text.slice(lastIdx, idx) });
    const raw = match[0]!;
    if (raw.startsWith("`")) {
      out.push({ kind: "code", value: raw.slice(1, -1) });
    } else if (raw.startsWith("**")) {
      out.push({ kind: "strong", value: raw.slice(2, -2) });
    } else if (raw.startsWith("*")) {
      out.push({ kind: "em", value: raw.slice(1, -1) });
    } else if (raw.startsWith("[")) {
      const split = raw.indexOf("](");
      const label = raw.slice(1, split);
      const href = match[2] ?? "";
      if (/^https?:\/\//i.test(href)) {
        out.push({ kind: "link", label, href });
      } else {
        out.push({ kind: "text", value: label });
      }
    }
    lastIdx = idx + raw.length;
  }
  if (lastIdx < text.length) out.push({ kind: "text", value: text.slice(lastIdx) });
  return out;
}

function appendInline(parent: HTMLElement, text: string): void {
  for (const seg of parseInlineSegments(text)) {
    if (seg.kind === "text") {
      parent.appendChild(document.createTextNode(seg.value));
    } else if (seg.kind === "code") {
      parent.appendChild(el("code", null, seg.value));
    } else if (seg.kind === "strong") {
      parent.appendChild(el("strong", null, seg.value));
    } else if (seg.kind === "em") {
      parent.appendChild(el("em", null, seg.value));
    } else {
      parent.appendChild(el("a", { href: seg.href, target: "_blank", rel: "noopener noreferrer" }, seg.label));
    }
  }
}

export function renderSafeMarkdown(markdown: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  for (const block of parseMarkdownBlocks(markdown)) {
    if (block.kind === "heading") {
      const tag = (`h${Math.min(4, Math.max(1, block.level))}`) as "h1" | "h2" | "h3" | "h4";
      const h = el(tag);
      appendInline(h, block.text);
      frag.appendChild(h);
    } else if (block.kind === "code") {
      frag.appendChild(el("pre", null, el("code", null, block.text)));
    } else if (block.kind === "hr") {
      frag.appendChild(el("hr"));
    } else if (block.kind === "quote") {
      const bq = el("blockquote");
      appendInline(bq, block.text);
      frag.appendChild(bq);
    } else if (block.kind === "ul" || block.kind === "ol") {
      const list = el(block.kind);
      for (const item of block.items) {
        const li = el("li");
        appendInline(li, item);
        list.appendChild(li);
      }
      frag.appendChild(list);
    } else {
      const p = el("p");
      appendInline(p, block.text);
      frag.appendChild(p);
    }
  }
  return frag;
}
