import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  IUI_LIMITS,
  PRIMITIVES,
  PROTOCOL_VERSION,
  parseStrictJson,
  scanJsonDuplicateKeys,
  validateAction,
  validateFrame,
  validateOpen,
  validateStep,
} from "../runtime/intelligent-ui/protocol.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(__dirname, "fixtures", "intelligent-ui-v1.json");
const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));

test("protocol constants match shared fixture", () => {
  assert.equal(PROTOCOL_VERSION, fixture.version);
  assert.equal(PRIMITIVES.length, 13);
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
      continue;
    }
    const res = validateStep(parsed.value);
    assert.equal(res.ok, false, `expected Step case ${item.name} to fail`);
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
      continue;
    }
    const res = validateFrame(parsed.value);
    assert.equal(res.ok, false, `expected Frame case ${item.name} to fail`);
  }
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
  assert.equal(scanJsonDuplicateKeys('{"a":1,"b":{"a":2}}'), null);
});
