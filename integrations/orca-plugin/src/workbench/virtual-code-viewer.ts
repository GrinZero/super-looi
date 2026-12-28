import { el } from "./dom.ts";
import {
  shouldDegradeCodeHighlight,
  tokenizeCodeLine,
  type FileLanguage,
} from "./view-model.ts";

export const VIRTUAL_SCROLL_LINE_THRESHOLD = 150;
export const DEFAULT_CODE_ROW_HEIGHT_PX = 20;
export const VIRTUAL_OVERSCAN_LINES = 24;
export const MAX_VIRTUAL_WINDOW_LINES = 140;

export interface VirtualLineRange {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly topSpacerPx: number;
  readonly bottomSpacerPx: number;
  readonly totalHeightPx: number;
}

export interface VirtualCodeViewerStats {
  readonly totalLines: number;
  readonly renderedLines: number;
  readonly virtualized: boolean;
  readonly degraded: boolean;
  readonly startIndex: number;
  readonly endIndex: number;
}

export interface VirtualCodeViewer {
  readonly root: HTMLElement;
  attachScrollContainer(container: HTMLElement): void;
  setWrapped(wrapped: boolean): void;
  updateContent(text: string, lang: FileLanguage): void;
  refresh(): void;
  getStats(): VirtualCodeViewerStats;
  dispose(): void;
}

export function computeVirtualLineRange(params: {
  readonly totalLines: number;
  readonly scrollTop: number;
  readonly viewportHeight: number;
  readonly rowHeightPx: number;
  readonly overscan?: number;
  readonly maxRenderedLines?: number;
}): VirtualLineRange {
  const totalLines = Math.max(0, Math.floor(params.totalLines));
  const rowHeight = Number.isFinite(params.rowHeightPx) && params.rowHeightPx > 4
    ? params.rowHeightPx
    : DEFAULT_CODE_ROW_HEIGHT_PX;
  const totalHeightPx = totalLines * rowHeight;
  if (totalLines === 0) {
    return { startIndex: 0, endIndex: 0, topSpacerPx: 0, bottomSpacerPx: 0, totalHeightPx: 0 };
  }

  const viewportHeight = Number.isFinite(params.viewportHeight) && params.viewportHeight > 0
    ? params.viewportHeight
    : 640;
  const scrollTop = Number.isFinite(params.scrollTop) ? Math.max(0, params.scrollTop) : 0;
  const overscan = Math.max(0, Math.floor(params.overscan ?? VIRTUAL_OVERSCAN_LINES));
  const maxRendered = Math.max(20, Math.floor(params.maxRenderedLines ?? MAX_VIRTUAL_WINDOW_LINES));

  const visibleStart = Math.min(totalLines - 1, Math.floor(scrollTop / rowHeight));
  const visibleCount = Math.max(1, Math.ceil(viewportHeight / rowHeight));
  let startIndex = Math.max(0, visibleStart - overscan);
  let endIndex = Math.min(totalLines, visibleStart + visibleCount + overscan);

  if (endIndex - startIndex > maxRendered) {
    const center = visibleStart + Math.floor(visibleCount / 2);
    startIndex = Math.max(0, Math.min(totalLines - maxRendered, center - Math.floor(maxRendered / 2)));
    endIndex = Math.min(totalLines, startIndex + maxRendered);
  }

  const topSpacerPx = startIndex * rowHeight;
  const bottomSpacerPx = Math.max(0, (totalLines - endIndex) * rowHeight);
  return { startIndex, endIndex, topSpacerPx, bottomSpacerPx, totalHeightPx };
}

/**
 * Estimates cumulative top offsets for wrapped lines so virtualized wrapped views
 * remain reachable without jumping over long lines.
 */
export function buildWrappedLineOffsets(
  lines: readonly string[],
  rowHeightPx: number,
  charsPerLine: number,
): Float64Array {
  const offsets = new Float64Array(lines.length + 1);
  const safeCols = Math.max(20, Math.floor(charsPerLine));
  let y = 0;
  for (let i = 0; i < lines.length; i++) {
    offsets[i] = y;
    const len = lines[i]?.length ?? 0;
    const visualRows = len <= safeCols ? 1 : Math.ceil(len / safeCols);
    y += visualRows * rowHeightPx;
  }
  offsets[lines.length] = y;
  return offsets;
}

export function computeVariableLineRange(params: {
  readonly offsets: Float64Array;
  readonly scrollTop: number;
  readonly viewportHeight: number;
  readonly overscan?: number;
  readonly maxRenderedLines?: number;
}): VirtualLineRange {
  const totalLines = Math.max(0, params.offsets.length - 1);
  const totalHeightPx = params.offsets[totalLines] ?? 0;
  if (totalLines === 0) {
    return { startIndex: 0, endIndex: 0, topSpacerPx: 0, bottomSpacerPx: 0, totalHeightPx: 0 };
  }
  const scrollTop = Math.max(0, Number.isFinite(params.scrollTop) ? params.scrollTop : 0);
  const viewportHeight = Number.isFinite(params.viewportHeight) && params.viewportHeight > 0 ? params.viewportHeight : 640;
  const overscan = Math.max(0, Math.floor(params.overscan ?? VIRTUAL_OVERSCAN_LINES));
  const maxRendered = Math.max(20, Math.floor(params.maxRenderedLines ?? MAX_VIRTUAL_WINDOW_LINES));

  // Binary search first line whose bottom offset exceeds scrollTop.
  let lo = 0;
  let hi = totalLines - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((params.offsets[mid + 1] ?? 0) <= scrollTop) lo = mid + 1;
    else hi = mid;
  }
  const visibleStart = lo;

  const targetBottom = scrollTop + viewportHeight;
  let visibleEnd = visibleStart + 1;
  while (visibleEnd < totalLines && (params.offsets[visibleEnd] ?? 0) < targetBottom) {
    visibleEnd++;
  }

  let startIndex = Math.max(0, visibleStart - overscan);
  let endIndex = Math.min(totalLines, visibleEnd + overscan);
  if (endIndex - startIndex > maxRendered) {
    const center = Math.floor((visibleStart + visibleEnd) / 2);
    startIndex = Math.max(0, Math.min(totalLines - maxRendered, center - Math.floor(maxRendered / 2)));
    endIndex = Math.min(totalLines, startIndex + maxRendered);
  }

  const topSpacerPx = params.offsets[startIndex] ?? 0;
  const bottomSpacerPx = Math.max(0, totalHeightPx - (params.offsets[endIndex] ?? totalHeightPx));
  return { startIndex, endIndex, topSpacerPx, bottomSpacerPx, totalHeightPx };
}

function splitLinesFast(text: string): string[] {
  if (!text) return [""];
  return text.split("\n");
}

function buildCodeLineEl(lineNumber: number, lineText: string, lang: FileLanguage, degraded: boolean): HTMLElement {
  const numEl = el("span", { class: "wb-code-num" }, String(lineNumber));
  const textEl = el("span", { class: "wb-code-text" });
  if (degraded || lang === "text" || lang === "markdown") {
    textEl.textContent = lineText;
  } else {
    const tokens = tokenizeCodeLine(lineText, lang);
    for (const tok of tokens) {
      if (tok.kind === "plain") textEl.appendChild(document.createTextNode(tok.text));
      else textEl.appendChild(el("span", { class: `tok-${tok.kind}` }, tok.text));
    }
  }
  return el("div", { class: "wb-code-line" }, numEl, textEl);
}

function measureTypographyMetrics(root: HTMLElement): { rowHeightPx: number; charWidthPx: number } {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return { rowHeightPx: DEFAULT_CODE_ROW_HEIGHT_PX, charWidthPx: 7.8 };
  }
  try {
    const cs = window.getComputedStyle(root);
    const fs = Number.parseFloat(cs.fontSize);
    const safeFs = Number.isFinite(fs) && fs >= 10 && fs <= 28 ? fs : 13;
    const lh = Number.parseFloat(cs.lineHeight);
    const rowHeightPx = Number.isFinite(lh) && lh >= 12 && lh <= 48 ? Math.round(lh) : Math.round(safeFs * 1.55);
    return { rowHeightPx, charWidthPx: safeFs * 0.6 };
  } catch {
    return { rowHeightPx: DEFAULT_CODE_ROW_HEIGHT_PX, charWidthPx: 7.8 };
  }
}

export function createVirtualCodeViewer(options: {
  readonly text: string;
  readonly lang: FileLanguage;
  readonly wrapped: boolean;
  readonly rowHeightPx?: number;
}): VirtualCodeViewer {
  let lang = options.lang;
  let wrapped = options.wrapped;
  let lines = splitLinesFast(options.text);
  let degraded = shouldDegradeCodeHighlight(options.text, lines.length);
  let virtualized = lines.length > VIRTUAL_SCROLL_LINE_THRESHOLD;
  let rowHeightPx = options.rowHeightPx ?? DEFAULT_CODE_ROW_HEIGHT_PX;
  let charWidthPx = 7.8;
  let gutterPx = 50;

  let wrappedOffsets: Float64Array | null = null;
  let wrappedOffsetsCols = 0;
  let wrappedOffsetsRowHeight = 0;
  let wrappedOffsetsGen = -1;

  let lastStart = -1;
  let lastEnd = -1;
  let lastTopPx = -1;
  let lastBottomPx = -1;
  let lastRenderedDegraded = degraded;
  let lastRenderedLang = lang;
  let lastRenderedRowHeight = rowHeightPx;
  let contentGeneration = 0;
  let lastRenderedGeneration = -1;

  const root = el("div", {
    class: `wb-code${wrapped ? " is-wrapped" : ""}${degraded ? " is-plain" : ""}`,
  });
  const topSpacer = el("div", { class: "wb-code-spacer", "aria-hidden": "true" });
  const windowEl = el("div", { class: "wb-code-window" });
  const bottomSpacer = el("div", { class: "wb-code-spacer", "aria-hidden": "true" });
  root.appendChild(topSpacer);
  root.appendChild(windowEl);
  root.appendChild(bottomSpacer);

  let scrollContainer: HTMLElement | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let rafId: number | null = null;
  let disposed = false;

  const updateGutterWidth = () => {
    const digits = Math.max(3, String(lines.length).length);
    gutterPx = Math.max(50, digits * 9 + 20);
    if (root.style?.setProperty) {
      root.style.setProperty("--wb-code-gutter", `${gutterPx}px`);
      root.style.setProperty("--wb-code-row-height", `${rowHeightPx}px`);
    }
  };

  const ensureWrappedOffsets = (containerWidth: number): Float64Array => {
    const textWidth = Math.max(160, containerWidth - gutterPx - 24);
    const cols = Math.max(24, Math.floor(textWidth / Math.max(5, charWidthPx)));
    if (
      wrappedOffsets &&
      wrappedOffsetsCols === cols &&
      wrappedOffsetsRowHeight === rowHeightPx &&
      wrappedOffsetsGen === contentGeneration
    ) {
      return wrappedOffsets;
    }
    wrappedOffsetsCols = cols;
    wrappedOffsetsRowHeight = rowHeightPx;
    wrappedOffsetsGen = contentGeneration;
    wrappedOffsets = buildWrappedLineOffsets(lines, rowHeightPx, cols);
    return wrappedOffsets;
  };

  const renderRange = (force = false) => {
    if (disposed) return;
    if (!options.rowHeightPx && scrollContainer) {
      const measured = measureTypographyMetrics(root);
      if (measured.rowHeightPx !== rowHeightPx || measured.charWidthPx !== charWidthPx) {
        rowHeightPx = measured.rowHeightPx;
        charWidthPx = measured.charWidthPx;
        updateGutterWidth();
      }
    }

    let startIndex = 0;
    let endIndex = lines.length;
    let topPx = 0;
    let bottomPx = 0;

    if (virtualized) {
      const scrollTop = scrollContainer?.scrollTop ?? 0;
      const viewportHeight = scrollContainer?.clientHeight || 640;
      const range = wrapped
        ? computeVariableLineRange({
            offsets: ensureWrappedOffsets(scrollContainer?.clientWidth || 860),
            scrollTop,
            viewportHeight,
          })
        : computeVirtualLineRange({
            totalLines: lines.length,
            scrollTop,
            viewportHeight,
            rowHeightPx,
          });
      startIndex = range.startIndex;
      endIndex = range.endIndex;
      topPx = range.topSpacerPx;
      bottomPx = range.bottomSpacerPx;
    }

    // Update spacer heights independently whenever layout metrics changed, even if visible line indices are unchanged.
    if (topPx !== lastTopPx && topSpacer.style) {
      topSpacer.style.height = `${topPx}px`;
      lastTopPx = topPx;
    }
    if (bottomPx !== lastBottomPx && bottomSpacer.style) {
      bottomSpacer.style.height = `${bottomPx}px`;
      lastBottomPx = bottomPx;
    }

    if (
      !force &&
      startIndex === lastStart &&
      endIndex === lastEnd &&
      lastRenderedDegraded === degraded &&
      lastRenderedLang === lang &&
      lastRenderedRowHeight === rowHeightPx &&
      lastRenderedGeneration === contentGeneration
    ) {
      return;
    }

    lastStart = startIndex;
    lastEnd = endIndex;
    lastRenderedDegraded = degraded;
    lastRenderedLang = lang;
    lastRenderedRowHeight = rowHeightPx;
    lastRenderedGeneration = contentGeneration;

    const frag = document.createDocumentFragment();
    for (let i = startIndex; i < endIndex; i++) {
      frag.appendChild(buildCodeLineEl(i + 1, lines[i] ?? "", lang, degraded));
    }
    windowEl.replaceChildren(frag);
  };

  const scheduleRender = () => {
    if (disposed || !virtualized) return;
    if (typeof requestAnimationFrame !== "function") {
      renderRange(false);
      return;
    }
    if (rafId !== null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      renderRange(false);
    });
  };

  const onScroll = () => {
    scheduleRender();
  };

  const detachScrollContainer = () => {
    if (scrollContainer) {
      scrollContainer.removeEventListener("scroll", onScroll);
      scrollContainer = null;
    }
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
  };

  updateGutterWidth();
  renderRange(true);

  return {
    root,
    attachScrollContainer(container: HTMLElement) {
      if (disposed || scrollContainer === container) return;
      detachScrollContainer();
      scrollContainer = container;
      scrollContainer.addEventListener("scroll", onScroll, { passive: true });
      if (typeof ResizeObserver === "function") {
        resizeObserver = new ResizeObserver(() => scheduleRender());
        resizeObserver.observe(container);
      }
      renderRange(false);
    },
    setWrapped(nextWrapped: boolean) {
      if (wrapped === nextWrapped) return;
      wrapped = nextWrapped;
      if (root.classList) {
        root.classList.toggle("is-wrapped", wrapped);
      } else {
        const cls = `wb-code${wrapped ? " is-wrapped" : ""}${degraded ? " is-plain" : ""}`;
        root.setAttribute("class", cls);
      }
      if (virtualized) {
        renderRange(false);
      }
    },
    updateContent(nextText: string, nextLang: FileLanguage) {
      lang = nextLang;
      lines = splitLinesFast(nextText);
      degraded = shouldDegradeCodeHighlight(nextText, lines.length);
      virtualized = lines.length > VIRTUAL_SCROLL_LINE_THRESHOLD;
      contentGeneration += 1;
      if (root.classList) {
        root.classList.toggle("is-plain", degraded);
      } else {
        root.setAttribute("class", `wb-code${wrapped ? " is-wrapped" : ""}${degraded ? " is-plain" : ""}`);
      }
      updateGutterWidth();
      renderRange(true);
    },
    refresh() {
      renderRange(false);
    },
    getStats(): VirtualCodeViewerStats {
      return {
        totalLines: lines.length,
        renderedLines: Math.max(0, lastEnd - lastStart),
        virtualized,
        degraded,
        startIndex: Math.max(0, lastStart),
        endIndex: Math.max(0, lastEnd),
      };
    },
    dispose() {
      disposed = true;
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      detachScrollContainer();
    },
  };
}
