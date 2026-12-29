export { truncateToolOutput } from "../tools/truncate.js";

/**
 * Formats an MCP `callTool` response payload cleanly into text/JSON.
 */
export function formatMCPToolResult(rawResult: unknown): {
  isError: boolean;
  text: string;
} {
  if (!rawResult || typeof rawResult !== "object") {
    return {
      isError: false,
      text: rawResult === undefined ? "" : String(rawResult),
    };
  }

  const record = rawResult as Record<string, unknown>;
  const isError = record.isError === true;

  // Legacy compatibility shape: { toolResult: unknown }
  if ("toolResult" in record && !Array.isArray(record.content)) {
    const val = record.toolResult;
    if (val === undefined) {
      return { isError, text: "" };
    }
    return {
      isError,
      text: typeof val === "string" ? val : (JSON.stringify(val, null, 2) ?? ""),
    };
  }

  const parts: string[] = [];

  if (Array.isArray(record.content)) {
    for (const item of record.content) {
      if (!item || typeof item !== "object") {
        parts.push(String(item));
        continue;
      }
      const block = item as Record<string, unknown>;
      switch (block.type) {
        case "text":
          if (typeof block.text === "string") {
            parts.push(block.text);
          }
          break;
        case "image":
          parts.push(
            `[image content: ${typeof block.mimeType === "string" ? block.mimeType : "unknown"}]`,
          );
          break;
        case "audio":
          parts.push(
            `[audio content: ${typeof block.mimeType === "string" ? block.mimeType : "unknown"}]`,
          );
          break;
        case "resource": {
          const resource = block.resource as Record<string, unknown> | undefined;
          if (resource && typeof resource.text === "string") {
            const uri = typeof resource.uri === "string" ? resource.uri : "";
            parts.push(uri ? `[resource ${uri}]\n${resource.text}` : resource.text);
          } else if (resource && typeof resource.uri === "string") {
            parts.push(
              `[binary resource: ${resource.uri} (${typeof resource.mimeType === "string" ? resource.mimeType : "application/octet-stream"})]`,
            );
          } else {
            parts.push(JSON.stringify(block, null, 2) ?? "");
          }
          break;
        }
        case "resource_link": {
          const name = typeof block.name === "string" ? block.name : "resource";
          const uri = typeof block.uri === "string" ? block.uri : "";
          parts.push(`[resource_link ${name}: ${uri}]`);
          break;
        }
        default:
          parts.push(JSON.stringify(block, null, 2) ?? "");
          break;
      }
    }
  }

  if (
    record.structuredContent !== undefined &&
    record.structuredContent !== null
  ) {
    const structuredJson = JSON.stringify(record.structuredContent, null, 2) ?? "";
    if (structuredJson) {
      if (parts.length === 0) {
        parts.push(structuredJson);
      } else if (!parts.some((p) => p.includes(structuredJson))) {
        parts.push(`Structured Content:\n${structuredJson}`);
      }
    }
  }

  const text =
    parts.length > 0 ? parts.join("\n") : (JSON.stringify(record, null, 2) ?? "");

  return { isError, text };
}
