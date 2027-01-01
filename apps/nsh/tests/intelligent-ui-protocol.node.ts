import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  IUI_LIMITS,
  PRIMITIVES,
  PROTOCOL_VERSION,
  applyAndValidateFrame,
  isRepairableFailure,
  parseStrictJson,
  scanJsonDuplicateKeys,
  validateAction,
  validateFrame,
  validateOpen,
  validateQrCodeUrl,
  validateStep,
  type Frame,
} from "../runtime/intelligent-ui/protocol.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(__dirname, "fixtures", "intelligent-ui-v1.json");
const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));

test("protocol constants match shared fixture", () => {
  assert.equal(PROTOCOL_VERSION, fixture.version);
  assert.equal(PRIMITIVES.length, 14);
  for (const [key, value] of Object.entries(fixture.limits)) {
    assert.equal(
      IUI_LIMITS[key as keyof typeof IUI_LIMITS],
      value,
      `limit mismatch for ${key}`,
    );
  }
});

test("valid Open messages pass strict validation", () => {
  for (const item of fixture.validOpen) {
    const parsed = parseStrictJson(JSON.stringify(item));
    assert.equal(parsed.ok, true);
    const res = validateOpen(parsed.value);
    assert.equal(res.ok, true, JSON.stringify(res));
  }
});

test("invalid Open messages are rejected", () => {
  for (const item of fixture.invalidOpen) {
    const parsed = parseStrictJson(item.raw);
    if (!parsed.ok) {
      assert.equal(parsed.ok, false, `expected ${item.name} to fail JSON scan`);
      continue;
    }
    const res = validateOpen(parsed.value);
    assert.equal(res.ok, false, `expected Open case ${item.name} to fail`);
  }
});

test("valid Step messages pass strict validation", () => {
  for (const item of fixture.validSteps) {
    const parsed = parseStrictJson(JSON.stringify(item));
    assert.equal(parsed.ok, true);
    const res = validateStep(parsed.value);
    assert.equal(res.ok, true, JSON.stringify(res));
  }
});

test("invalid Step messages are rejected", () => {
  for (const item of fixture.invalidSteps) {
    const parsed = parseStrictJson(item.raw);
    if (!parsed.ok) {
      assert.equal(parsed.ok, false, `expected ${item.name} to fail JSON scan`);
      assert.match(parsed.error.code, /^E_/);
      continue;
    }
    const res = validateStep(parsed.value);
    assert.equal(res.ok, false, `expected Step case ${item.name} to fail`);
    if (!res.ok) assert.match(res.error.code, /^E_/);
  }
});

test("valid Frames pass strict validation", () => {
  for (const item of fixture.validFrames) {
    const parsed = parseStrictJson(JSON.stringify(item));
    assert.equal(parsed.ok, true);
    const res = validateFrame(parsed.value);
    assert.equal(res.ok, true, JSON.stringify(res));
  }
});

test("invalid Frames are rejected", () => {
  for (const item of fixture.invalidFrames) {
    const parsed = parseStrictJson(item.raw);
    if (!parsed.ok) {
      assert.equal(parsed.ok, false, `expected ${item.name} to fail JSON scan`);
      assert.match(parsed.error.code, /^E_/);
      continue;
    }
    const res = validateFrame(parsed.value);
    assert.equal(res.ok, false, `expected Frame case ${item.name} to fail`);
    if (!res.ok) assert.match(res.error.code, /^E_/);
  }
});

test("applyAndValidateFrame enforces target props, baseRev, and ancestor conflicts", () => {
  const treeFrame = fixture.validFrames[0] as Frame;
  assert.equal(treeFrame.kind, "tree");
  const applied = applyAndValidateFrame(null, 0, treeFrame);
  assert.equal(applied.ok, true);
  if (!applied.ok) return;

  const patchFrame = fixture.validFrames[1] as Frame;
  const appliedPatch = applyAndValidateFrame(applied.value, 1, patchFrame);
  assert.equal(appliedPatch.ok, true);

  // Stale baseRev rejected.
  const stale = applyAndValidateFrame(applied.value, 2, patchFrame);
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.error.code, "E_STALE_REV");

  // Forbidden style in props patch rejected by target primitive validator.
  const stylePatch: Frame = {
    v: 1,
    sid: "sid-trip-001",
    epoch: "e1",
    rev: 2,
    baseRev: 1,
    throughEvent: 1,
    attempt: 0,
    final: true,
    kind: "patch",
    ops: [
      {
        op: "props",
        id: "n2",
        props: { label: "每人", value: 300, style: { color: "red" } } as never,
        events: {},
      },
    ],
  };
  const styleRes = applyAndValidateFrame(applied.value, 1, stylePatch);
  assert.equal(styleRes.ok, false);
  if (!styleRes.ok) assert.equal(styleRes.error.code, "E_INVALID_PROP");

  // Ancestor replace + descendant patch conflict rejected.
  const conflictPatch: Frame = {
    v: 1,
    sid: "sid-trip-001",
    epoch: "e1",
    rev: 2,
    baseRev: 1,
    throughEvent: 1,
    attempt: 0,
    final: true,
    kind: "patch",
    ops: [
      { op: "children", id: "n1", children: [] },
      { op: "props", id: "n2", props: { label: "x", value: 1 }, events: {} },
    ],
  };
  const conflictRes = applyAndValidateFrame(applied.value, 1, conflictPatch);
  assert.equal(conflictRes.ok, false);
  if (!conflictRes.ok) assert.equal(conflictRes.error.code, "E_PATCH_CONFLICT");

  // P1-O: Non-contiguous rev jump rejected.
  const jumpPatch: Frame = {
    v: 1,
    sid: "sid-trip-001",
    epoch: "e1",
    rev: 55,
    baseRev: 1,
    throughEvent: 1,
    attempt: 0,
    final: true,
    kind: "patch",
    ops: [],
  };
  const jumpRes = applyAndValidateFrame(applied.value, 1, jumpPatch);
  assert.equal(jumpRes.ok, false);
  if (!jumpRes.ok) assert.equal(jumpRes.error.code, "E_STALE_REV");

  // P1-O: Reused id changing node type rejected.
  const reusePatch: Frame = {
    v: 1,
    sid: "sid-trip-001",
    epoch: "e1",
    rev: 2,
    baseRev: 1,
    throughEvent: 1,
    attempt: 0,
    final: true,
    kind: "patch",
    ops: [
      {
        op: "children",
        id: "n1",
        children: [
          {
            id: "n2",
            type: "Button",
            key: "people",
            props: { label: "篡改" },
            events: { press: "p1" },
            children: [],
          },
        ],
      },
    ],
  };
  const reuseRes = applyAndValidateFrame(applied.value, 1, reusePatch);
  assert.equal(reuseRes.ok, false);
  if (!reuseRes.ok) assert.equal(reuseRes.error.code, "E_INVALID_TREE");

  // P1-O: Patch leaving only an empty container rejected.
  const emptyPatch: Frame = {
    v: 1,
    sid: "sid-trip-001",
    epoch: "e1",
    rev: 2,
    baseRev: 1,
    throughEvent: 1,
    attempt: 0,
    final: true,
    kind: "patch",
    ops: [
      {
        op: "children",
        id: "n1",
        children: [
          {
            id: "n99",
            type: "Column",
            key: "c",
            props: {},
            events: {},
            children: [],
          },
        ],
      },
    ],
  };
  const emptyRes = applyAndValidateFrame(applied.value, 1, emptyPatch);
  assert.equal(emptyRes.ok, false);
  if (!emptyRes.ok) assert.equal(emptyRes.error.code, "E_EMPTY_PANEL");
});

test("Round 2 P1-N: cross-language u32 bounds, whitespace, and null/unicode error codes", () => {
  const lineOverflow = parseStrictJson(
    '{"v":1,"sid":"s","epoch":"e","kind":"result","requestId":"r","error":{"stage":"tool","reason":"bad","code":123,"line":4294967296}}',
  );
  assert.equal(lineOverflow.ok, true);
  if (lineOverflow.ok) {
    const res = validateStep(lineOverflow.value);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.code, "E_INVALID_FIELD");
  }

  const explicitNullErr = parseStrictJson(
    '{"v":1,"sid":"s","epoch":"e","kind":"result","requestId":"r","value":{"count":2},"error":null}',
  );
  assert.equal(explicitNullErr.ok, true);
  if (explicitNullErr.ok) {
    const res = validateStep(explicitNullErr.value);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.code, "E_INVALID_FIELD");
  }

  // P1-7: Whole-tree validation rejects Panel containing only an empty Column.
  const emptyTreeRes = validateFrame({
    v: 1,
    sid: "s",
    epoch: "e",
    rev: 1,
    baseRev: 0,
    throughEvent: 0,
    attempt: 0,
    final: true,
    kind: "tree",
    root: {
      id: "n1",
      type: "Panel",
      key: "root",
      props: { title: "P" },
      events: {},
      children: [
        {
          id: "n2",
          type: "Column",
          key: "c",
          props: {},
          events: {},
          children: [],
        },
      ],
    },
  });
  assert.equal(emptyTreeRes.ok, false);
  if (!emptyTreeRes.ok) assert.equal(emptyTreeRes.error.code, "E_EMPTY_PANEL");
});

test("parseStrictJson classifies errors accurately and rejects lone surrogates", () => {
  const truncated = parseStrictJson('{"a":');
  assert.equal(truncated.ok, false);
  if (!truncated.ok) assert.equal(truncated.error.code, "E_INVALID_JSON");

  const deep = parseStrictJson("[".repeat(40) + "0" + "]".repeat(40));
  assert.equal(deep.ok, false);
  if (!deep.ok) assert.equal(deep.error.code, "E_LIMIT_EXCEEDED");

  const dup = parseStrictJson('{"a":1,"a":2}');
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.equal(dup.error.code, "E_DUPLICATE_KEY");

  const proto = parseStrictJson('{"__proto__":{}}');
  assert.equal(proto.ok, false);
  if (!proto.ok) assert.equal(proto.error.code, "E_PROTO_POLLUTION");

  const iuiReserved = parseStrictJson('{"__iui_node":true}');
  assert.equal(iuiReserved.ok, false);
  if (!iuiReserved.ok) assert.equal(iuiReserved.error.code, "E_PROTO_POLLUTION");

  const loneSurrogate = parseStrictJson('{"v":1,"sid":"\\uD800","attempt":0,"allow":[]}');
  assert.equal(loneSurrogate.ok, false);
  if (!loneSurrogate.ok) assert.equal(loneSurrogate.error.code, "E_INVALID_UNICODE");
});

test("valid and invalid Actions match shared fixture", () => {
  for (const item of fixture.validActions) {
    const res = validateAction(item);
    assert.equal(res.ok, true, JSON.stringify(res));
  }
  for (const item of fixture.invalidActions) {
    const parsed = parseStrictJson(item.raw);
    if (!parsed.ok) continue;
    const res = validateAction(parsed.value);
    assert.equal(res.ok, false, `expected Action case ${item.name} to fail`);
  }
});

test("duplicate key scanner catches nested duplicates and escaped keys", () => {
  assert.ok(scanJsonDuplicateKeys('{"a":1,"a":2}'));
  assert.ok(scanJsonDuplicateKeys('{"outer":{"x":1,"\\u0078":2}}'));
  assert.ok(scanJsonDuplicateKeys('{"__proto__":{}}'));
  assert.ok(scanJsonDuplicateKeys('{"constructor":1}'));
  assert.ok(scanJsonDuplicateKeys('{"prototype":1}'));
  assert.ok(scanJsonDuplicateKeys('{"__iui_secret":1}'));
  assert.equal(scanJsonDuplicateKeys('{"a":1,"b":{"a":2}}'), null);
});

test("QrCode primitive enforces strict https:// URL validation and bounded props", () => {
  const makeQrFrame = (props: Record<string, unknown>, extra?: Record<string, unknown>) => ({
    v: 1,
    sid: "sid-qr-001",
    epoch: "e1",
    rev: 1,
    baseRev: 0,
    throughEvent: 0,
    attempt: 0,
    final: true,
    kind: "tree",
    root: {
      id: "n1",
      type: "Panel",
      key: "root",
      props: { title: "飞书权限开通" },
      events: {},
      children: [
        {
          id: "n2",
          type: "QrCode",
          key: "feishu_auth",
          props,
          events: {},
          children: [],
          ...extra,
        },
      ],
    },
  });

  // Valid https:// URL including long OAuth/Feishu scope-apply query string up to 2048 chars.
  const longQuery = "a".repeat(1900);
  const validLongUrl = `https://open.feishu.cn/page/scope-apply?clientID=cli_123&scopes=im:message&pad=${longQuery}`;
  assert.ok(validLongUrl.length <= IUI_LIMITS.maxUrlScalars);
  const validRes = validateFrame(
    makeQrFrame({
      url: validLongUrl,
      label: "扫码开通飞书权限",
      description: "请用手机扫描二维码在飞书开放平台开通所需权限。",
    }),
  );
  assert.equal(validRes.ok, true, JSON.stringify(validRes));

  // Valid minimal QrCode (only url).
  const minimalRes = validateFrame(makeQrFrame({ url: "https://github.com/login/device" }));
  assert.equal(minimalRes.ok, true, JSON.stringify(minimalRes));

  // Rejected schemes, credentials, whitespace, malformed hosts, and over-length URLs.
  const invalidUrls = [
    "",
    "http://open.feishu.cn/page/scope-apply",
    "HTTP://open.feishu.cn/page/scope-apply",
    "HTTPS://open.feishu.cn/page/scope-apply",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "ftp://example.com/file",
    "/relative/path",
    "https://",
    "https:///no-host",
    "https://user:pass@open.feishu.cn/page",
    "https://open.feishu.cn/has space",
    "https://open.feishu.cn/line\nbreak",
    `https://open.feishu.cn/${"x".repeat(2040)}`,
  ];
  for (const badUrl of invalidUrls) {
    assert.notEqual(validateQrCodeUrl(badUrl), null, `expected invalid URL: ${badUrl}`);
    const res = validateFrame(makeQrFrame({ url: badUrl }));
    assert.equal(res.ok, false, `expected QrCode frame rejection for URL: ${badUrl}`);
  }

  // Reject blank description, unknown prop, children, or events on QrCode.
  assert.equal(
    validateFrame(makeQrFrame({ url: "https://open.feishu.cn", description: "   " })).ok,
    false,
  );
  assert.equal(
    validateFrame(makeQrFrame({ url: "https://open.feishu.cn", extra: true })).ok,
    false,
  );
  assert.equal(
    validateFrame(
      makeQrFrame(
        { url: "https://open.feishu.cn" },
        {
          children: [
            { id: "n3", type: "Text", key: "t", props: { text: "x" }, events: {}, children: [] },
          ],
        },
      ),
    ).ok,
    false,
  );
  assert.equal(
    validateFrame(makeQrFrame({ url: "https://open.feishu.cn" }, { events: { press: "p1" } })).ok,
    false,
  );
});

test("isRepairableFailure aligns with Rust lexer/parser/semantic/tree codes while blocking security and infra errors", () => {
  const repairableCases = [
    { stage: "ui.lexer", code: "E_UNEXPECTED_CHAR", reason: "unexpected character '`'" },
    { stage: "ui.lexer", code: "E_FORBIDDEN_SYNTAX", reason: "single-quoted strings are forbidden" },
    { stage: "ui.parser", code: "E_FORBIDDEN_SYNTAX", reason: 'method call ".find()" is forbidden' },
    { stage: "ui.parser", code: "E_FORBIDDEN_SYNTAX", reason: 'method call ".filter()" is forbidden' },
    { stage: "ui.parser", code: "E_EXPECTED_EXPR", reason: "unexpected token in expression" },
    { stage: "ui.parser", code: "E_EXPECTED_TOKEN", reason: "expected ')'" },
    { stage: "ui.parser", code: "E_ROOT_NOT_PANEL", reason: "root must be Panel" },
    { stage: "ui.semantic", code: "E_MISSING_KEY", reason: "<Row> requires an explicit key" },
    { stage: "ui.semantic", code: "E_FORBIDDEN_PROP", reason: 'attribute "text" is not allowed on <Text>' },
    { stage: "ui.semantic", code: "E_SUBMIT_INVALID", reason: "submit Button must be the last direct child of Panel" },
    { stage: "ui.semantic", code: "E_LIMIT_EXCEEDED", reason: "Card allows <=6 children" },
    { stage: "ui.parser", code: "E_LIMIT_EXCEEDED", reason: "component count (including App) exceeds 12" },
    { stage: "protocol.tree", code: "E_INVALID_TREE", reason: 'Segments option.value "静音" invalid' },
    { stage: "ui.sandbox.eval", code: "E_DIV_ZERO", reason: "division by zero" },
  ];
  for (const failure of repairableCases) {
    assert.equal(isRepairableFailure(failure), true, `expected repairable: ${JSON.stringify(failure)}`);
  }

  const nonRepairableCases = [
    { stage: "ui.parser", code: "E_PROTO_POLLUTION", reason: "__proto__ access forbidden" },
    { stage: "ui.parser", code: "E_FORBIDDEN_SYNTAX", reason: "identifier eval is forbidden" },
    { stage: "ui.parser", code: "E_FORBIDDEN_SYNTAX", reason: "global fetch is forbidden" },
    { stage: "ui.semantic", code: "E_FORBIDDEN_TOOL", reason: "tool not allowed" },
    { stage: "ui.reconciler", code: "E_LIMIT_EXCEEDED", reason: "serialized payload exceeds budget" },
    { stage: "ui.reconciler", code: "E_LIMIT_EXCEEDED", reason: "data clone budget exceeded" },
    { stage: "ui.reconciler", code: "E_LIMIT_EXCEEDED", reason: "expanded node creation quota exceeded" },
    { stage: "protocol.tree", code: "E_LIMIT_EXCEEDED", reason: "serialized tree exceeds 49152 bytes" },
    { stage: "ui.compiler", code: "E_LIMIT_EXCEEDED", reason: "source exceeds 24576 bytes" },
    { stage: "ui.stream", code: "E_LIMIT_EXCEEDED", reason: "UI program hit token length limit" },
    { stage: "ui.stream", code: "ETIMEDOUT", reason: "stream idle timeout" },
    { stage: "ui.attach", code: "E_ATTACH_DEADLINE", reason: "attach deadline" },
    { stage: "ui.sandbox.init", code: "E_RUNTIME_INIT", reason: "QuickJS init failed" },
    { stage: "ui.compiler", code: "E_NEED_MORE", reason: "waiting for more bytes" },
    { stage: "ui.permission", code: "E_UNAUTHORIZED", reason: "unauthorized" },
  ];
  for (const failure of nonRepairableCases) {
    assert.equal(isRepairableFailure(failure), false, `expected non-repairable: ${JSON.stringify(failure)}`);
  }
});
