import type { LLMToolDefinition } from "../llm/types.js";
import type { RegisteredTool } from "./types.js";

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  register(tool: RegisteredTool): void {
    this.tools.set(tool.name, tool);
  }

  registerMany(tools: Iterable<RegisteredTool>): void {
    for (const tool of tools) {
      this.register(tool);
    }
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(filter?: (tool: RegisteredTool) => boolean): RegisteredTool[] {
    const all = [...this.tools.values()];
    return filter ? all.filter(filter) : all;
  }

  toLLMToolDefinitions(
    filter?: (tool: RegisteredTool) => boolean,
  ): LLMToolDefinition[] {
    return this.list(filter).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
  }
}
