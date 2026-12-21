import { describe, expect, it } from "vitest";
import { SseParser, parseSseText } from "../SseParser";

describe("SseParser", () => {
  it("splits events on blank lines and strips the data prefix", () => {
    const out = parseSseText('data: {"a":1}\n\ndata: {"b":2}\n\n');
    expect(out).toEqual(['{"a":1}', '{"b":2}']);
  });

  it("handles CRLF line endings", () => {
    const out = parseSseText('data: {"a":1}\r\n\r\ndata: {"b":2}\r\n\r\n');
    expect(out).toEqual(['{"a":1}', '{"b":2}']);
  });

  it("joins chunks split in the middle of a payload", () => {
    const parser = new SseParser();
    expect(parser.push('data: {"choi')).toEqual([]);
    expect(parser.push('ces":[{"delta":{"content":"hi"}}]}\n\n')).toEqual([
      '{"choices":[{"delta":{"content":"hi"}}]}'
    ]);
  });

  it("ignores comment lines and non-data fields", () => {
    const out = parseSseText(": keep-alive\nevent: message\nid: 1\ndata: hello\n\n");
    expect(out).toEqual(["hello"]);
  });

  it("flushes a trailing event that has no final blank line", () => {
    const parser = new SseParser();
    expect(parser.push("data: [DONE]\n")).toEqual([]);
    expect(parser.flush()).toEqual(["[DONE]"]);
  });

  it("joins multi-line data fields with newlines", () => {
    const out = parseSseText("data: line1\ndata: line2\n\n");
    expect(out).toEqual(["line1\nline2"]);
  });
});
