export interface ParsedSkillMarkdown {
  name?: string;
  description: string;
  body: string;
  metadata: Record<string, string>;
}

function unescapeDoubleQuoted(value: string): string {
  let result = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === "\\" && i + 1 < value.length) {
      const next = value[i + 1]!;
      switch (next) {
        case "n":
          result += "\n";
          i++;
          break;
        case "r":
          result += "\r";
          i++;
          break;
        case "t":
          result += "\t";
          i++;
          break;
        case '"':
          result += '"';
          i++;
          break;
        case "\\":
          result += "\\";
          i++;
          break;
        default:
          result += ch;
          break;
      }
    } else {
      result += ch;
    }
  }
  return result;
}

function stripInlineComment(raw: string): string {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "#" && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseScalarValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return "";
  }

  if (trimmed.startsWith('"')) {
    // Find matching unescaped closing quote
    let i = 1;
    while (i < trimmed.length) {
      if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
        i += 2;
        continue;
      }
      if (trimmed[i] === '"') {
        return unescapeDoubleQuoted(trimmed.slice(1, i));
      }
      i++;
    }
    return unescapeDoubleQuoted(trimmed.slice(1));
  }

  if (trimmed.startsWith("'")) {
    let i = 1;
    let out = "";
    while (i < trimmed.length) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        return out;
      }
      out += trimmed[i]!;
      i++;
    }
    return out;
  }

  return stripInlineComment(trimmed);
}

function foldBlockLines(lines: string[]): string {
  const paragraphs: string[] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (line.trim() === "") {
      if (current.length > 0) {
        paragraphs.push(current.join(" "));
        current = [];
      } else {
        paragraphs.push("");
      }
    } else if (/^\s+/.test(line)) {
      // More-indented lines inside folded scalars preserve line breaks
      if (current.length > 0) {
        paragraphs.push(current.join(" "));
        current = [];
      }
      paragraphs.push(line);
    } else {
      current.push(line);
    }
  }

  if (current.length > 0) {
    paragraphs.push(current.join(" "));
  }

  return paragraphs.join("\n");
}

function parseBlockScalar(
  indicator: string,
  lines: string[],
  startIndex: number,
): { value: string; nextIndex: number } {
  const style = indicator[0] as "|" | ">";
  let chomp: "clip" | "strip" | "keep" = "clip";
  if (indicator.includes("-")) {
    chomp = "strip";
  } else if (indicator.includes("+")) {
    chomp = "keep";
  }

  const indentDigitMatch = indicator.match(/([1-9])/);
  const explicitIndent = indentDigitMatch ? Number(indentDigitMatch[1]) : null;

  const rawBlockLines: string[] = [];
  let idx = startIndex;
  let blockIndent: number | null = explicitIndent;

  while (idx < lines.length) {
    const line = lines[idx]!;
    if (line.trim() === "") {
      rawBlockLines.push("");
      idx++;
      continue;
    }

    const indentMatch = line.match(/^( +)/);
    const indent = indentMatch ? indentMatch[1]!.length : 0;
    if (indent === 0) {
      break;
    }

    if (blockIndent === null) {
      blockIndent = indent;
    } else if (indent < blockIndent) {
      break;
    }

    rawBlockLines.push(line.slice(blockIndent));
    idx++;
  }

  // Count trailing empty lines for chomp handling
  let trailingEmpty = 0;
  while (
    rawBlockLines.length > 0 &&
    rawBlockLines[rawBlockLines.length - 1] === ""
  ) {
    rawBlockLines.pop();
    trailingEmpty++;
  }

  let content =
    style === "|"
      ? rawBlockLines.join("\n")
      : foldBlockLines(rawBlockLines);

  if (chomp === "keep") {
    if (content.length > 0 || trailingEmpty > 0) {
      content += "\n".repeat(trailingEmpty + (content.length > 0 ? 1 : 0));
    }
  }
  // Both "clip" and "strip" trim trailing whitespace/newlines below.

  return {
    value: chomp === "keep" ? content : content.trimEnd(),
    nextIndex: idx,
  };
}

/**
 * Parses an `agentskills.io` SKILL.md document with YAML frontmatter and Markdown body.
 * Returns `null` when valid YAML frontmatter delimiters (`---`) are absent.
 */
export function parseSkillMarkdown(raw: string): ParsedSkillMarkdown | null {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  if (lines.length === 0 || !/^---[ \t]*$/.test(lines[0]!)) {
    return null;
  }

  let closingIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^---[ \t]*$/.test(line) || /^\.\.\.[ \t]*$/.test(line)) {
      closingIdx = i;
      break;
    }
  }

  if (closingIdx === -1) {
    return null;
  }

  const frontmatterLines = lines.slice(1, closingIdx);
  const body = lines.slice(closingIdx + 1).join("\n").trim();

  const metadata: Record<string, string> = {};
  let i = 0;

  while (i < frontmatterLines.length) {
    const line = frontmatterLines[i]!;
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith("#")) {
      i++;
      continue;
    }

    // Only parse top-level key: value entries (zero leading spaces)
    const keyMatch = line.match(/^([A-Za-z0-9_.-]+)\s*:(.*)$/);
    if (!keyMatch) {
      i++;
      continue;
    }

    const key = keyMatch[1]!.trim();
    const rest = keyMatch[2]!.trim();

    // Check for block scalar indicators (|, |-, |+, >, >-, >+, with optional indentation digit 1-9)
    const blockMatch = rest.match(
      /^([|>](?:[+-]?[1-9]?|[1-9]?[+-]?))(?:\s+#.*)?$/,
    );
    if (blockMatch) {
      const parsed = parseBlockScalar(blockMatch[1]!, frontmatterLines, i + 1);
      metadata[key] = parsed.value;
      i = parsed.nextIndex;
      continue;
    }

    // Check for multi-line double or single quoted scalar spanning lines
    if (rest.startsWith('"') || rest.startsWith("'")) {
      const quote = rest[0]!;
      let combined = rest;
      let j = i + 1;
      const isClosed = (s: string): boolean => {
        if (s.length < 2) return false;
        if (quote === '"') {
          let escaped = false;
          for (let k = 1; k < s.length; k++) {
            if (escaped) {
              escaped = false;
              continue;
            }
            if (s[k] === "\\") {
              escaped = true;
              continue;
            }
            if (s[k] === '"') {
              return true;
            }
          }
          return false;
        }
        // Single-quoted
        for (let k = 1; k < s.length; k++) {
          if (s[k] === "'") {
            if (s[k + 1] === "'") {
              k++;
              continue;
            }
            return true;
          }
        }
        return false;
      };

      while (!isClosed(combined) && j < frontmatterLines.length) {
        combined += `\n${frontmatterLines[j]!.trim()}`;
        j++;
      }

      metadata[key] = parseScalarValue(combined);
      i = j;
      continue;
    }

    // Plain scalar with possible indented continuation lines (or empty value with indented continuation)
    const valueParts: string[] = [];
    if (rest.length > 0) {
      const firstVal = stripInlineComment(rest);
      if (firstVal.length > 0) {
        valueParts.push(firstVal);
      }
    }

    let j = i + 1;
    let isNestedMappingOrList = false;
    while (j < frontmatterLines.length) {
      const nextLine = frontmatterLines[j]!;
      if (nextLine.trim() === "") {
        j++;
        continue;
      }
      if (!/^[ \t]+/.test(nextLine)) {
        break;
      }
      const nextTrimmed = nextLine.trim();
      if (
        valueParts.length === 0 &&
        (nextTrimmed.startsWith("- ") || /^[A-Za-z0-9_.-]+\s*:/.test(nextTrimmed))
      ) {
        isNestedMappingOrList = true;
      }
      if (!isNestedMappingOrList && !nextTrimmed.startsWith("#")) {
        valueParts.push(stripInlineComment(nextTrimmed));
      }
      j++;
    }

    metadata[key] = valueParts.join(" ").trim();
    i = j;
  }

  return {
    name: metadata.name?.trim() || undefined,
    description: metadata.description ?? "",
    body,
    metadata,
  };
}
