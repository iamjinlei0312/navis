import { MAX_TOOL_OUTPUT_BYTES } from "@navis/shared";

/**
 * Slices a UTF-8 Buffer to at most maxBytes from the start without splitting multi-byte chars.
 */
function sliceUtf8Start(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Slices a UTF-8 Buffer to at most maxBytes from the end without splitting multi-byte chars.
 */
function sliceUtf8End(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString("utf8");
}

/**
 * Caps tool output at `maxBytes` (default MAX_TOOL_OUTPUT_BYTES = 32 KB),
 * preserving both head and tail with a clear truncation notice.
 */
export function truncateToolOutput(
  output: string,
  maxBytes: number = MAX_TOOL_OUTPUT_BYTES,
): { output: string; truncated: boolean } {
  const buf = Buffer.from(output, "utf8");
  const totalBytes = buf.length;
  if (totalBytes <= maxBytes) {
    return { output, truncated: false };
  }

  const notice = `\n\n... [output truncated: ${totalBytes} bytes exceeded ${maxBytes} byte limit; showing head and tail] ...\n\n`;
  const noticeBytes = Buffer.byteLength(notice, "utf8");

  if (maxBytes <= noticeBytes) {
    return {
      output: sliceUtf8Start(buf, maxBytes),
      truncated: true,
    };
  }

  const budget = maxBytes - noticeBytes;
  const headBudget = Math.floor(budget * 0.6);
  const tailBudget = budget - headBudget;

  const head = sliceUtf8Start(buf, headBudget);
  const tail = sliceUtf8End(buf, tailBudget);
  return {
    output: `${head}${notice}${tail}`,
    truncated: true,
  };
}
