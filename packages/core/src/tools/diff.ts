const MAX_DIFF_PREVIEW_CHARS = 4096;

/**
 * Builds a concise unified-style diff preview for write_file / edit_file approval prompts.
 */
export function createUnifiedDiffPreview(
  displayPath: string,
  oldContent: string | null,
  newContent: string,
): string {
  if (oldContent === null) {
    const lines = newContent.split("\n");
    const header = `--- /dev/null\n+++ b/${displayPath}\n@@ -0,0 +1,${lines.length} @@`;
    const body = lines.map((l) => `+${l}`).join("\n");
    return capPreview(`${header}\n${body}`);
  }

  if (oldContent === newContent) {
    return `--- a/${displayPath}\n+++ b/${displayPath}\n(no changes)`;
  }

  const oldLines = oldContent.split("\n");
  const newLines = newContent.split("\n");

  // Trim matching prefix and suffix to focus on the changed region
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const contextLines = 2;
  const startOld = Math.max(0, prefix - contextLines);
  const endOld = Math.min(oldLines.length, oldLines.length - suffix + contextLines);
  const startNew = Math.max(0, prefix - contextLines);
  const endNew = Math.min(newLines.length, newLines.length - suffix + contextLines);

  const out: string[] = [
    `--- a/${displayPath}`,
    `+++ b/${displayPath}`,
    `@@ -${startOld + 1},${endOld - startOld} +${startNew + 1},${endNew - startNew} @@`,
  ];

  // Leading context
  for (let i = startOld; i < prefix; i++) {
    out.push(` ${oldLines[i]}`);
  }
  // Removed lines
  for (let i = prefix; i < oldLines.length - suffix; i++) {
    out.push(`-${oldLines[i]}`);
  }
  // Added lines
  for (let i = prefix; i < newLines.length - suffix; i++) {
    out.push(`+${newLines[i]}`);
  }
  // Trailing context
  for (let i = oldLines.length - suffix; i < endOld; i++) {
    out.push(` ${oldLines[i]}`);
  }

  return capPreview(out.join("\n"));
}

function capPreview(text: string): string {
  if (text.length <= MAX_DIFF_PREVIEW_CHARS) {
    return text;
  }
  return `${text.slice(0, MAX_DIFF_PREVIEW_CHARS)}\n... (diff preview truncated)`;
}
