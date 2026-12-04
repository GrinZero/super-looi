/** Zero-dependency namespace-agnostic WebDAV/CalDAV XML parser and request builders. */

function unescapeXmlFragment(fragment: string): string {
  return fragment
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

export function decodeXmlEntities(text: string): string {
  return text
    .split(/(<!\[CDATA\[[\s\S]*?\]\]>)/g)
    .map((part) => (part.startsWith("<![CDATA[") && part.endsWith("]]>") ? part.slice(9, -3) : unescapeXmlFragment(part)))
    .join("");
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function stripTagPrefix(tagPattern: string): string {
  return `(?:[A-Za-z0-9_-]+:)?${tagPattern}`;
}

export function extractTagBlocks(xml: string, localName: string): string[] {
  const pattern = new RegExp(
    `<${stripTagPrefix(localName)}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${stripTagPrefix(localName)}>`,
    "gi",
  );
  const matches: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    matches.push(match[1] ?? "");
  }
  return matches;
}

export function extractFirstTagText(xml: string, localName: string): string | undefined {
  const blocks = extractTagBlocks(xml, localName);
  if (blocks.length === 0) return undefined;
  return decodeXmlEntities(blocks[0]!).trim();
}

export function hasSelfOrOpenTag(xml: string, localName: string): boolean {
  const pattern = new RegExp(`<${stripTagPrefix(localName)}(?:\\s[^>]*)?\\/?>`, "i");
  return pattern.test(xml);
}

export interface CalDavResponseEntry {
  readonly href: string;
  readonly displayName?: string;
  readonly color?: string;
  readonly etag?: string;
  readonly calendarData?: string;
  readonly principalHref?: string;
  readonly calendarHomeHref?: string;
  readonly isCalendar: boolean;
  readonly supportsEvents: boolean;
  readonly readOnly: boolean;
}

export function parseCalDavMultiStatus(xml: string): CalDavResponseEntry[] {
  const responses = extractTagBlocks(xml, "response");
  const out: CalDavResponseEntry[] = [];

  for (const block of responses) {
    const href = extractFirstTagText(block, "href") ?? "";
    if (!href) continue;

    const propstats = extractTagBlocks(block, "propstat");
    const okProp =
      propstats.find((p) => /\b200\b/.test(extractFirstTagText(p, "status") ?? "200")) ?? block;

    const principalBlock = extractTagBlocks(okProp, "current-user-principal")[0];
    const principalHref = principalBlock ? extractFirstTagText(principalBlock, "href") : undefined;

    const homeBlock = extractTagBlocks(okProp, "calendar-home-set")[0];
    const calendarHomeHref = homeBlock ? extractFirstTagText(homeBlock, "href") : undefined;

    const resourceTypeBlock = extractTagBlocks(okProp, "resourcetype")[0] ?? "";
    const isCalendar = hasSelfOrOpenTag(resourceTypeBlock, "calendar");

    const compSetBlock = extractTagBlocks(okProp, "supported-calendar-component-set")[0] ?? "";
    const hasCompTags = /<\s*(?:[A-Za-z0-9_-]+:)?comp\b/i.test(compSetBlock);
    const supportsEvents =
      !compSetBlock ||
      !hasCompTags ||
      /<\s*(?:[A-Za-z0-9_-]+:)?comp\b[^>]*\bname\s*=\s*["']VEVENT["']/i.test(compSetBlock);

    const privBlock = extractTagBlocks(okProp, "current-user-privilege-set")[0] ?? "";
    const hasPrivBlock = privBlock.length > 0;
    const canWrite =
      !hasPrivBlock ||
      hasSelfOrOpenTag(privBlock, "write") ||
      hasSelfOrOpenTag(privBlock, "write-content") ||
      hasSelfOrOpenTag(privBlock, "all");

    const displayName = extractFirstTagText(okProp, "displayname");
    const color = extractFirstTagText(okProp, "calendar-color");
    const etagRaw = extractFirstTagText(okProp, "getetag");
    const etag = etagRaw?.trim() || undefined;
    const calendarData = extractFirstTagText(okProp, "calendar-data");

    out.push({
      href,
      ...(displayName ? { displayName } : {}),
      ...(color ? { color } : {}),
      ...(etag ? { etag } : {}),
      ...(calendarData ? { calendarData } : {}),
      ...(principalHref ? { principalHref } : {}),
      ...(calendarHomeHref ? { calendarHomeHref } : {}),
      isCalendar,
      supportsEvents,
      readOnly: !canWrite,
    });
  }

  return out;
}

export const CALDAV_PROPFIND_PRINCIPAL = `<?xml version="1.0" encoding="utf-8" ?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:current-user-principal />
  </d:prop>
</d:propfind>`;

export const CALDAV_PROPFIND_HOME = `<?xml version="1.0" encoding="utf-8" ?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <c:calendar-home-set />
  </d:prop>
</d:propfind>`;

export const CALDAV_PROPFIND_CALENDARS = `<?xml version="1.0" encoding="utf-8" ?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://apple.com/ns/ical/">
  <d:prop>
    <d:resourcetype />
    <d:displayname />
    <cs:calendar-color />
    <d:current-user-privilege-set />
    <c:supported-calendar-component-set />
  </d:prop>
</d:propfind>`;

function toCalDavUtcRangeStamp(ms: number): string {
  const d = new Date(ms);
  return (
    String(d.getUTCFullYear()).padStart(4, "0") +
    String(d.getUTCMonth() + 1).padStart(2, "0") +
    String(d.getUTCDate()).padStart(2, "0") +
    "T" +
    String(d.getUTCHours()).padStart(2, "0") +
    String(d.getUTCMinutes()).padStart(2, "0") +
    String(d.getUTCSeconds()).padStart(2, "0") +
    "Z"
  );
}

export function buildCalDavQueryReport(startMs: number, endMs: number): string {
  const start = escapeXmlAttr(toCalDavUtcRangeStamp(startMs));
  const end = escapeXmlAttr(toCalDavUtcRangeStamp(endMs));
  return `<?xml version="1.0" encoding="utf-8" ?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag />
    <c:calendar-data />
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${start}" end="${end}" />
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;
}
