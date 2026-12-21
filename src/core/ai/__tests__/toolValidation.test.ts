import { beforeEach, describe, expect, it } from "vitest";
import { ToolRegistry } from "../tools/ToolRegistry";
import { validateArguments, validateAgainstSchema, ANCHORS } from "../tools/types";
import { JsonSchemaObject, ToolContext } from "../tools/types";

const ctx: ToolContext = { runId: "run-test" };

describe("validateAgainstSchema", () => {
  const schema: JsonSchemaObject = {
    type: "object",
    properties: {
      name: { type: "string", minLength: 1 },
      count: { type: "integer", minimum: 0, maximum: 10 },
      mode: { type: "string", enum: ["a", "b"] },
      size: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
      nested: {
        type: "object",
        properties: { flag: { type: "boolean" } },
        required: ["flag"],
        additionalProperties: false
      }
    },
    required: ["name", "count"],
    additionalProperties: false
  };

  it("accepts a valid object", () => {
    expect(validateAgainstSchema(schema, { name: "x", count: 3, mode: "a", size: [1, 2], nested: { flag: true } })).toEqual([]);
  });

  it("reports missing required fields", () => {
    const issues = validateAgainstSchema(schema, { name: "x" });
    expect(issues.some(i => i.path === "$.count" && i.message === "is required")).toBe(true);
  });

  it("rejects unknown properties when additionalProperties is false", () => {
    const issues = validateAgainstSchema(schema, { name: "x", count: 1, bogus: true });
    expect(issues.some(i => i.path === "$.bogus" && i.message.includes("unknown property"))).toBe(true);
  });

  it("enforces types", () => {
    const issues = validateAgainstSchema(schema, { name: 5, count: "many" });
    expect(issues.some(i => i.path === "$.name" && i.message.includes("expected string"))).toBe(true);
    expect(issues.some(i => i.path === "$.count" && i.message.includes("expected integer"))).toBe(true);
  });

  it("treats non-integer numbers as not integer", () => {
    const issues = validateAgainstSchema(schema, { name: "x", count: 1.5 });
    expect(issues.some(i => i.path === "$.count" && i.message.includes("expected integer"))).toBe(true);
  });

  it("enforces number bounds, enums and array cardinality", () => {
    const issues = validateAgainstSchema(schema, { name: "x", count: 99, mode: "c", size: [1] });
    expect(issues.some(i => i.path === "$.count" && i.message.includes("must be <= 10"))).toBe(true);
    expect(issues.some(i => i.path === "$.mode" && i.message.includes("must be one of"))).toBe(true);
    expect(issues.some(i => i.path === "$.size" && i.message.includes("at least 2"))).toBe(true);
  });

  it("validates nested objects and arrays", () => {
    const issues = validateAgainstSchema(schema, { name: "x", count: 1, nested: {}, size: [1, "two"] });
    expect(issues.some(i => i.path === "$.nested.flag")).toBe(true);
    expect(issues.some(i => i.path === "$.size[1]" && i.message.includes("expected number"))).toBe(true);
  });

  it("validateArguments rejects non-objects", () => {
    expect(validateArguments(schema, "nope")).toEqual({ ok: false, error: "Tool arguments must be a JSON object." });
    expect(validateArguments(schema, [1, 2]).ok).toBe(false);
  });
});

describe("ToolRegistry", () => {
  let registry: ToolRegistry;

  beforeEach(() => {
    registry = new ToolRegistry();
  });

  it("exposes registered tools as AI tool definitions", () => {
    registry.register({
      name: "echo",
      description: "Echo back",
      mutating: false,
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      handler: args => ({ ok: true, data: { text: args["text"] } })
    });
    expect(registry.toAiTools()).toEqual([
      {
        name: "echo",
        description: "Echo back",
        parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }
      }
    ]);
  });

  it("rejects duplicate registration", () => {
    const tool = {
      name: "dup",
      description: "",
      mutating: false,
      inputSchema: { type: "object" as const, properties: {} },
      handler: () => ({ ok: true })
    };
    registry.register(tool);
    expect(() => registry.register(tool)).toThrow(/already registered/);
  });

  it("returns an error result for unknown tools", async () => {
    const result = await registry.execute("nope", {}, ctx);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Unknown tool "nope"');
  });

  it("validates arguments before the handler runs", async () => {
    let called = false;
    registry.register({
      name: "strict",
      description: "",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: { count: { type: "integer", minimum: 1 } },
        required: ["count"],
        additionalProperties: false
      },
      handler: () => {
        called = true;
        return { ok: true, data: "ran" };
      }
    });
    const result = await registry.execute("strict", { count: 0 }, ctx);
    expect(called).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Invalid arguments");
    expect(result.error).toContain("must be >= 1");
  });

  it("reports JSON parse errors from the model", async () => {
    registry.register({
      name: "t",
      description: "",
      mutating: false,
      inputSchema: { type: "object", properties: {} },
      handler: () => ({ ok: true })
    });
    const result = await registry.execute("t", {}, ctx, "Unexpected token }");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("not valid JSON");
  });

  it("turns thrown handler errors into error results", async () => {
    registry.register({
      name: "boom",
      description: "",
      mutating: false,
      inputSchema: { type: "object", properties: {} },
      handler: () => {
        throw new Error("kaboom");
      }
    });
    const result = await registry.execute("boom", {}, ctx);
    expect(result).toEqual({ ok: false, error: "kaboom" });
  });

  it("knows the anchor names", () => {
    expect(ANCHORS).toContain("center");
    expect(ANCHORS).toHaveLength(9);
  });
});
