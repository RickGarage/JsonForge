/**
 * Registry of the tools the agent may call.
 *
 * Names are unique; a tool can only be invoked if it was registered. The
 * registry itself does no I/O - execution lives on the tools, and validation
 * happens here so no handler ever sees unchecked input.
 */
import { AiToolDefinition } from "../types";
import { ToolContext, ToolDefinition, ToolResult, validateArguments, errorResult } from "./types";

export class ToolRegistry {
  private versionCounter = 0;
  private toolsCache: { version: number; tools: AiToolDefinition[] } | null = null;
  private readonly tools = new Map<string, ToolDefinition>();
  private readonly completionListeners = new Set<() => void>();

  public register(tool: ToolDefinition): void {
    this.versionCounter += 1;
    if (this.tools.has(tool.name)) throw new Error(`Tool already registered: ${tool.name}`);
    this.tools.set(tool.name, tool);
    this.notify();
  }

  public registerAll(tools: ToolDefinition[]): void {
    for (const tool of tools) this.register(tool);
  }

  /** Registers again after a listener change - used only by tests. */
  public reset(): void {
    this.tools.clear();
    this.notify();
  }

  public has(name: string): boolean {
    return this.tools.has(name);
  }

  public get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  public list(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  public names(): string[] {
    return [...this.tools.keys()];
  }

  /** The wire definitions sent to the model. */
  /**
   * Tool schemas for provider requests. Cached and only rebuilt when the
   * registry changes (tools are static metadata - rebuilding per request
   * was pure waste). Invalidated on register().
   */
  public toAiTools(): AiToolDefinition[] {
    if (this.toolsCache && this.toolsCache.version === this.versionCounter) return this.toolsCache.tools;
    const tools = this.list().map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema as unknown as Record<string, unknown>
    }));
    this.toolsCache = { version: this.versionCounter, tools };
    return tools;
  }

  /** On-registry notification so the UI can rebuild its tool catalog badge. */
  public onChanged(listener: () => void): () => void {
    this.completionListeners.add(listener);
    return () => this.completionListeners.delete(listener);
  }

  /**
   * Validates and runs one tool call. Never throws: failures become
   * `{ ok: false, error }` results the agent feeds back to the model.
   */
  public async execute(
    name: string,
    rawArgs: unknown,
    ctx: ToolContext,
    parseError?: string
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      const known = this.names().join(", ");
      return errorResult(`Unknown tool "${name}". Available tools: ${known}`);
    }
    if (parseError) {
      return errorResult(`Arguments for "${name}" were not valid JSON (${parseError}). Send a well-formed JSON object.`);
    }
    const validated = validateArguments(tool.inputSchema, rawArgs ?? {});
    if (!validated.ok) {
      return errorResult(`Invalid arguments for "${name}": ${validated.error.replace(/^Invalid arguments: /, "")}`);
    }
    try {
      const result = await tool.handler(validated.args, ctx);
      if (!result || typeof result.ok !== "boolean") {
        return errorResult(`Tool "${name}" returned no result.`);
      }
      return result;
    } catch (error) {
      return errorResult(error instanceof Error ? error.message : String(error));
    }
  }

  private notify(): void {
    for (const listener of this.completionListeners) listener();
  }
}
