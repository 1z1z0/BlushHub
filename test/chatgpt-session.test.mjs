import assert from "node:assert/strict";
import test from "node:test";
import { parseChatGptSessionJson as parse } from "../desktop/chatgpt-session.mjs";

test("Session accepts a non-empty sessionToken without requiring claims, expiry or a subscription tier", () => {
  for (const raw of [
    '{"sessionToken":"x"}',
    '\u0085{"sessionToken":"x","expires":"2001-01-01","accessToken":"bad","account":{"planType":"pro"}}\n',
  ]) {
    const result = parse(raw);
    assert.ok(result.ok);
    assert.equal(result.session.raw, raw);
  }
  assert.equal(parse('{"user":{"email":" me@example.com "},"sessionToken":"a"}').session.email, "me@example.com");
});

test("Session rejects pure access tokens and malformed or wrapped JSON without echoing credentials", () => {
  for (const raw of ["eyJabc", "'eyJfoo.bar.baz'", '{"accessToken":"private"}']) {
    assert.equal(parse(raw).code, "PURE_ACCESS_TOKEN_NOT_SUPPORTED");
  }
  for (const raw of [
    null, " ", "{}", "null", "[]", "true", '{"sessionToken":12}', '{"sessionToken":"\\u0085"}',
    '{"sessionToken":"private","n":1e999}', 'before {"sessionToken":"private"} after',
    '\ufeff{"sessionToken":"private"}', '{"session_token":"private"}',
  ]) {
    const result = parse(raw);
    assert.equal(result.code, "INVALID_SESSION_JSON");
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test("128 KiB applies to the original UTF-8 bytes including surrounding whitespace", () => {
  const json = JSON.stringify({ sessionToken: "测".repeat(43000) });
  const limit = json + " ".repeat(131072 - Buffer.byteLength(json));
  assert.ok(parse(limit).ok);
  assert.equal(parse(limit + " ").ok, false);
  assert.equal(parse(JSON.stringify({ sessionToken: "测".repeat(44000) })).ok, false);
});
