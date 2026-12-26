import type { YouTubeTrack } from "../contracts.js";

export interface YouTubeSearchFailure {
  readonly stage: "youtube.search";
  readonly code: "ERR_YOUTUBE_SEARCH_HTTP" | "ERR_YOUTUBE_SEARCH_PARSE" | "ERR_YOUTUBE_NO_RESULTS";
  readonly reason: string;
}

export type YouTubeSearchResult =
  | { readonly ok: true; readonly tracks: readonly YouTubeTrack[] }
  | { readonly ok: false; readonly failure: YouTubeSearchFailure };

export type YouTubeFetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  json(): Promise<unknown>;
  text?(): Promise<string>;
}>;

const YOUTUBE_SEARCH_ENDPOINT = "https://www.youtube.com/youtubei/v1/search?prettyPrint=false";

function extractText(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const record = node as Record<string, unknown>;
  if (typeof record.simpleText === "string") return record.simpleText.trim();
  if (Array.isArray(record.runs)) {
    return record.runs
      .map((run) =>
        run && typeof run === "object" && typeof (run as Record<string, unknown>).text === "string"
          ? ((run as Record<string, unknown>).text as string)
          : "",
      )
      .join("")
      .trim();
  }
  return "";
}

/**
 * Recursively collects `videoRenderer` nodes from a YouTube InnerTube search JSON payload.
 * Preserves order and deduplicates by `videoId`.
 */
export function parseYouTubeSearchPayload(payload: unknown, limit = 8): YouTubeTrack[] {
  const seen = new Set<string>();
  const tracks: YouTubeTrack[] = [];

  const visit = (node: unknown): void => {
    if (tracks.length >= limit || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (tracks.length >= limit) break;
        visit(item);
      }
      return;
    }
    const record = node as Record<string, unknown>;
    if (record.videoRenderer && typeof record.videoRenderer === "object") {
      const vr = record.videoRenderer as Record<string, unknown>;
      const videoId = typeof vr.videoId === "string" ? vr.videoId.trim() : "";
      const title = extractText(vr.title);
      if (videoId && title && !seen.has(videoId)) {
        seen.add(videoId);
        const artist =
          extractText(vr.ownerText) ||
          extractText(vr.longBylineText) ||
          extractText(vr.shortBylineText) ||
          "YouTube";
        const durationText = extractText(vr.lengthText) || undefined;
        tracks.push({
          videoId,
          title,
          artist,
          ...(durationText ? { durationText } : {}),
        });
      }
      return;
    }
    for (const value of Object.values(record)) {
      if (tracks.length >= limit) break;
      if (value && typeof value === "object") {
        visit(value);
      }
    }
  };

  visit(payload);
  return tracks;
}

export async function searchYouTubeTracks(
  query: string,
  options?: {
    readonly limit?: number;
    readonly fetchImpl?: YouTubeFetchLike;
    readonly signal?: AbortSignal;
  },
): Promise<YouTubeSearchResult> {
  const trimmed = query.trim();
  if (!trimmed) {
    return {
      ok: false,
      failure: {
        stage: "youtube.search",
        code: "ERR_YOUTUBE_NO_RESULTS",
        reason: "Search query is empty",
      },
    };
  }

  const fetchFn: YouTubeFetchLike =
    options?.fetchImpl ?? (globalThis.fetch as unknown as YouTubeFetchLike);
  const limit = Math.max(1, Math.min(options?.limit ?? 8, 15));

  try {
    const response = await fetchFn(YOUTUBE_SEARCH_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept-Language": "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7",
        Origin: "https://www.youtube.com",
        Referer: "https://www.youtube.com/",
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: "WEB",
            clientVersion: "2.20251201.00.00",
            hl: "zh-CN",
            gl: "US",
          },
        },
        query: trimmed,
      }),
      signal: options?.signal,
    });

    if (!response.ok) {
      return {
        ok: false,
        failure: {
          stage: "youtube.search",
          code: "ERR_YOUTUBE_SEARCH_HTTP",
          reason: `YouTube search returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`,
        },
      };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      return {
        ok: false,
        failure: {
          stage: "youtube.search",
          code: "ERR_YOUTUBE_SEARCH_PARSE",
          reason: error instanceof Error ? error.message : "Failed to parse YouTube search JSON",
        },
      };
    }

    const tracks = parseYouTubeSearchPayload(payload, limit);
    if (tracks.length === 0) {
      return {
        ok: false,
        failure: {
          stage: "youtube.search",
          code: "ERR_YOUTUBE_NO_RESULTS",
          reason: `No YouTube tracks found for "${trimmed}"`,
        },
      };
    }

    return { ok: true, tracks };
  } catch (error) {
    return {
      ok: false,
      failure: {
        stage: "youtube.search",
        code: "ERR_YOUTUBE_SEARCH_HTTP",
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
