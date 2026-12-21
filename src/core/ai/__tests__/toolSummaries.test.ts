import { describe, expect, it } from "vitest";
import { summarizeToolResult } from "../toolSummaries";
import { summarizeArguments } from "../AgentService";

describe("summarizeToolResult", () => {
  it("describes added elements", () => {
    const text = summarizeToolResult(
      "add_element",
      {},
      { ok: true, data: { name: "slot_1", typeId: "panel", properties: { size: [24, 24] } } }
    );
    expect(text).toBe("slot_1 · panel 24x24");
  });

  it("describes property updates", () => {
    expect(
      summarizeToolResult("update_element_properties", {}, { ok: true, data: { updated: ["size", "offset"] } })
    ).toBe("Set size, offset");
  });

  it("truncates long property lists", () => {
    const text = summarizeToolResult(
      "update_element_properties",
      {},
      { ok: true, data: { updated: ["a", "b", "c", "d", "e", "f"] } }
    );
    expect(text).toBe("Set a, b, c, d +2");
  });

  it("returns undefined for failed results", () => {
    expect(summarizeToolResult("add_element", {}, { ok: false, error: "nope" })).toBeUndefined();
  });

  it("describes exports", () => {
    expect(summarizeToolResult("export_jfproject", {}, { ok: true, data: { filename: "p.jfproject", bytes: 2048 } })).toBe(
      "p.jfproject · 2 KB"
    );
    expect(summarizeToolResult("export_json_ui", {}, { ok: true, data: { text: "{}" } })).toBe("2 chars JSON");
  });
});

describe("summarizeArguments", () => {
  it("summarises primitives, arrays and nested objects", () => {
    expect(summarizeArguments({ typeId: "panel", name: "box", size: [1, 2] })).toBe("typeId=panel name=box size[2]");
    expect(summarizeArguments({ properties: { a: 1, b: 2 } })).toBe("properties(2)");
    expect(summarizeArguments({ elementId: "abcdefghijklmnopqrstuvwxyz" })).toBe("elementId=abcdefghijklmnopqrstuvw…");
    expect(summarizeArguments(null)).toBe("");
  });
});
