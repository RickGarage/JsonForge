/**
 * Types and validation helpers of the agent tool system.
 *
 * Every tool declares a JSON Schema for its input; `validateArguments` checks
 * model-supplied arguments against that schema *before* the handler runs, so a
 * bad call turns into a readable error the model can correct instead of an
 * exception deep inside the editor.
 */

export interface ToolContext {
  /**
   * Stable id of the current agent task (one user request = one run). Every
   * tool call made for the same request shares this id, which is also the
   * history transaction id grouping all its project mutations.
   */
  runId: string;
  /** Human-readable label for the task, used as the Undo entry label. */
  taskLabel?: string;
  signal?: AbortSignal;
}

export interface ToolResult {
  ok: boolean;
  /** JSON-serialisable payload returned to the model on success. */
  data?: unknown;
  /** Human-readable error returned to the model on failure. */
  error?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchemaObject;
  /** Tools that change or destroy data are flagged for UI + confirmation. */
  mutating: boolean;
  destructive?: boolean;
  handler(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> | ToolResult;
}

export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ValidationIssue {
  path: string;
  message: string;
}

const ANCHORS = [
  "top_left",
  "top_middle",
  "top_right",
  "left_middle",
  "center",
  "right_middle",
  "bottom_left",
  "bottom_middle",
  "bottom_right"
];

/**
 * Validates a value against the small JSON Schema subset the tools use:
 * type, properties, required, additionalProperties, items, enum, min/max.
 */
export function validateAgainstSchema(
  schema: unknown,
  value: unknown,
  path = "$"
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!schema || typeof schema !== "object") return issues;
  const s = schema as Record<string, unknown>;

  const expected = typeof s["type"] === "string" ? (s["type"] as string) : null;
  if (expected) {
    const actual = typeOf(value);
    // JSON Schema's "number" includes integers; "integer" does not include fractions.
    const matches =
      expected === "integer"
        ? actual === "integer"
        : expected === "number"
          ? actual === "number" || actual === "integer"
          : actual === expected;
    if (!matches) {
      issues.push({ path, message: `expected ${expected}, got ${actual}` });
      return issues;
    }
  }

  if (Array.isArray(s["enum"]) && !(s["enum"] as unknown[]).includes(value)) {
    issues.push({ path, message: `must be one of: ${(s["enum"] as unknown[]).map(String).join(", ")}` });
  }

  if (typeof value === "number") {
    if (typeof s["minimum"] === "number" && value < (s["minimum"] as number)) {
      issues.push({ path, message: `must be >= ${s["minimum"]}` });
    }
    if (typeof s["maximum"] === "number" && value > (s["maximum"] as number)) {
      issues.push({ path, message: `must be <= ${s["maximum"]}` });
    }
  }

  if (Array.isArray(value) && s["items"] && typeof s["items"] === "object") {
    if (typeof s["minItems"] === "number" && value.length < (s["minItems"] as number)) {
      issues.push({ path, message: `must have at least ${s["minItems"]} item(s)` });
    }
    if (typeof s["maxItems"] === "number" && value.length > (s["maxItems"] as number)) {
      issues.push({ path, message: `must have at most ${s["maxItems"]} item(s)` });
    }
    value.forEach((item, index) => {
      issues.push(...validateAgainstSchema(s["items"], item, `${path}[${index}]`));
    });
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (s["properties"] ?? {}) as Record<string, unknown>;
    const required = (s["required"] ?? []) as string[];
    for (const key of required) {
      if (obj[key] === undefined) issues.push({ path: `${path}.${key}`, message: "is required" });
    }
    const allowExtra = s["additionalProperties"] !== false;
    for (const [key, propValue] of Object.entries(obj)) {
      if (propValue === undefined) continue;
      if (props[key] !== undefined) {
        issues.push(...validateAgainstSchema(props[key], propValue, `${path}.${key}`));
      } else if (!allowExtra) {
        const allowed = Object.keys(props).join(", ");
        issues.push({ path: `${path}.${key}`, message: `unknown property (allowed: ${allowed || "none"})` });
      }
    }
  }

  return issues;
}

export function validateArguments(
  schema: JsonSchemaObject,
  args: unknown
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, error: "Tool arguments must be a JSON object." };
  }
  const issues = validateAgainstSchema(schema, args);
  if (issues.length > 0) {
    return {
      ok: false,
      error: `Invalid arguments: ${issues.map(issue => `${issue.path} ${issue.message}`).join("; ")}`
    };
  }
  return { ok: true, args: args as Record<string, unknown> };
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

/** Validates an anchor name the same way the canvas does. */
export function isAnchorName(value: unknown): value is string {
  return typeof value === "string" && ANCHORS.includes(value);
}

export function isHexColor(value: unknown): value is string {
  return typeof value === "string" && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(value);
}

export function errorResult(error: string): ToolResult {
  return { ok: false, error };
}

export function okResult(data: unknown): ToolResult {
  return { ok: true, data };
}

export { ANCHORS };
