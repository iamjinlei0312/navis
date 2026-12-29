import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PROTECTED_NAVIS_FILES } from "@navis/shared";

export { PROTECTED_NAVIS_FILES };

const MAX_SYMLINK_HOPS = 40;
const IS_DARWIN = process.platform === "darwin";
const CASE_INSENSITIVE_FS = IS_DARWIN || process.platform === "win32";

function splitPathSegments(p: string): string[] {
  const sepRe = path.sep === "\\" ? /[\\/]+/ : /\/+/;
  return p.split(sepRe).filter((s) => s.length > 0 && s !== ".");
}

function normalizePathForCompare(p: string): string {
  const unicodeNorm = IS_DARWIN ? p.normalize("NFC") : p;
  return CASE_INSENSITIVE_FS ? unicodeNorm.toLowerCase() : unicodeNorm;
}

function normalizeProtectedCompare(p: string): string {
  return normalizePathForCompare(p);
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodeAnsiCQuoted(body: string): string {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== "\\" || i + 1 >= body.length) {
      out += ch;
      continue;
    }
    const next = body[++i]!;
    switch (next) {
      case "\\":
        out += "\\";
        break;
      case "'":
        out += "'";
        break;
      case '"':
        out += '"';
        break;
      case "?":
        out += "?";
        break;
      case "a":
        out += "\x07";
        break;
      case "b":
        out += "\b";
        break;
      case "e":
      case "E":
        out += "\x1b";
        break;
      case "f":
        out += "\f";
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "v":
        out += "\v";
        break;
      case "x": {
        const hexMatch = /^[0-9a-fA-F]{1,2}/.exec(body.slice(i + 1));
        if (hexMatch) {
          out += String.fromCharCode(Number.parseInt(hexMatch[0], 16));
          i += hexMatch[0].length;
        } else {
          out += "x";
        }
        break;
      }
      case "u": {
        const hexMatch = /^[0-9a-fA-F]{1,4}/.exec(body.slice(i + 1));
        if (hexMatch) {
          out += String.fromCodePoint(Number.parseInt(hexMatch[0], 16));
          i += hexMatch[0].length;
        } else {
          out += "u";
        }
        break;
      }
      case "U": {
        const hexMatch = /^[0-9a-fA-F]{1,8}/.exec(body.slice(i + 1));
        if (hexMatch) {
          const cp = Number.parseInt(hexMatch[0], 16);
          if (cp <= 0x10ffff) {
            out += String.fromCodePoint(cp);
          }
          i += hexMatch[0].length;
        } else {
          out += "U";
        }
        break;
      }
      case "c": {
        if (i + 1 < body.length) {
          const ctrl = body[++i]!;
          out += String.fromCharCode(ctrl.toUpperCase().charCodeAt(0) & 0x1f);
        }
        break;
      }
      default: {
        if (next >= "0" && next <= "7") {
          const octMatch = /^[0-7]{1,2}/.exec(body.slice(i + 1));
          const octStr = next + (octMatch ? octMatch[0] : "");
          out += String.fromCharCode(Number.parseInt(octStr, 8) & 0xff);
          if (octMatch) {
            i += octMatch[0].length;
          }
        } else {
          out += next;
        }
        break;
      }
    }
  }
  return out;
}

function dequoteShellForInspection(command: string): string {
  // Single-pass shell dequoting:
  // - Decodes ANSI-C quoting $'...' (e.g. $'\x73'ecrets.json, $'\163'ecrets.json)
  // - Strips locale quoting $"...", single quotes '...', double quotes "..."
  // - Unescapes outside-quote backslashes (e.g. s\ecrets.json)
  let out = "";
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (ch === "$" && command[i + 1] === "'") {
      let j = i + 2;
      while (j < command.length) {
        if (command[j] === "\\" && j + 1 < command.length) {
          j += 2;
          continue;
        }
        if (command[j] === "'") {
          break;
        }
        j++;
      }
      out += decodeAnsiCQuoted(command.slice(i + 2, j));
      i = j < command.length ? j + 1 : j;
      continue;
    }
    if (ch === "$" && command[i + 1] === '"') {
      i += 2;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === "\\" && i + 1 < command.length) {
          out += command[++i]!;
        } else {
          out += command[i]!;
        }
        i++;
      }
      if (i < command.length && command[i] === '"') {
        i++;
      }
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < command.length && command[i] !== "'") {
        out += command[i]!;
        i++;
      }
      if (i < command.length && command[i] === "'") {
        i++;
      }
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === "\\" && i + 1 < command.length) {
          const next = command[i + 1]!;
          if (
            next === '"' ||
            next === "\\" ||
            next === "$" ||
            next === "`"
          ) {
            out += next;
            i += 2;
            continue;
          }
        }
        out += command[i]!;
        i++;
      }
      if (i < command.length && command[i] === '"') {
        i++;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      out += command[i + 1]!;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function isSameOrDescendantPath(
  candidate: string,
  target: string,
  caseInsensitive: boolean = CASE_INSENSITIVE_FS,
): boolean {
  const aNorm = IS_DARWIN ? candidate.normalize("NFC") : candidate;
  const bNorm = IS_DARWIN ? target.normalize("NFC") : target;
  const a = caseInsensitive ? aNorm.toLowerCase() : aNorm;
  const b = caseInsensitive ? bNorm.toLowerCase() : bNorm;
  const rel = path.relative(b, a);
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(rel))
  );
}

interface GlobAtom {
  kind: "star" | "any" | "lit" | "class";
  ch?: string;
  test?: (ch: string) => boolean;
}

function parseGlobPattern(pattern: string): GlobAtom[] {
  const atoms: GlobAtom[] = [];
  const lower = pattern.toLowerCase();
  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i]!;
    if (ch === "*") {
      if (atoms.length === 0 || atoms[atoms.length - 1]!.kind !== "star") {
        atoms.push({ kind: "star" });
      }
      continue;
    }
    if (ch === "?") {
      atoms.push({ kind: "any" });
      continue;
    }
    if (ch === "[") {
      let end = i + 1;
      if (end < lower.length && (lower[end] === "!" || lower[end] === "^")) {
        end++;
      }
      if (end < lower.length && lower[end] === "]") {
        end++;
      }
      while (end < lower.length && lower[end] !== "]") {
        end++;
      }
      if (end < lower.length && lower[end] === "]") {
        const body = lower.slice(i + 1, end);
        const negated = body.startsWith("!") || body.startsWith("^");
        const content = negated ? body.slice(1) : body;
        const ranges: Array<[number, number]> = [];
        const chars = new Set<string>();
        for (let j = 0; j < content.length; j++) {
          if (j + 2 < content.length && content[j + 1] === "-") {
            ranges.push([content.charCodeAt(j), content.charCodeAt(j + 2)]);
            j += 2;
          } else {
            chars.add(content[j]!);
          }
        }
        atoms.push({
          kind: "class",
          test: (c: string) => {
            let matched = chars.has(c);
            if (!matched) {
              const code = c.charCodeAt(0);
              for (const [lo, hi] of ranges) {
                if (code >= lo && code <= hi) {
                  matched = true;
                  break;
                }
              }
            }
            return negated ? !matched : matched;
          },
        });
        i = end;
        continue;
      }
    }
    atoms.push({ kind: "lit", ch });
  }
  return atoms;
}

/**
 * O(P * T) glob matcher supporting `*`, `?`, and `[...]` character classes
 * (case-insensitive, single path segment).
 */
function globSegmentMatches(pattern: string, target: string): boolean {
  const atoms = parseGlobPattern(pattern);
  const str = target.toLowerCase();
  const n = atoms.length;
  const m = str.length;
  let prev = new Array<boolean>(m + 1).fill(false);
  prev[0] = true;

  for (let i = 1; i <= n; i++) {
    const atom = atoms[i - 1]!;
    const curr = new Array<boolean>(m + 1).fill(false);
    if (atom.kind === "star") {
      curr[0] = prev[0]!;
      for (let j = 1; j <= m; j++) {
        curr[j] = prev[j]! || curr[j - 1]!;
      }
    } else {
      for (let j = 1; j <= m; j++) {
        if (!prev[j - 1]) continue;
        const ch = str[j - 1]!;
        if (atom.kind === "any") {
          curr[j] = true;
        } else if (atom.kind === "lit") {
          curr[j] = ch === atom.ch;
        } else if (atom.kind === "class" && atom.test) {
          curr[j] = atom.test(ch);
        }
      }
    }
    prev = curr;
  }

  return prev[m]!;
}

function hasGlobMeta(segment: string): boolean {
  return /[*?\[]/.test(segment);
}

function countNonWildcardStemChars(segment: string, stripExt?: string): number {
  let working = segment.toLowerCase();
  if (stripExt && working.endsWith(stripExt)) {
    working = working.slice(0, -stripExt.length);
  }
  // Treat single-char bracket classes like `[s]` as 1 literal char; strip ranges & wildcards
  working = working
    .replace(/\[[^\]]*\]/g, (m) => (m.length === 3 && m[1] !== "!" && m[1] !== "^" ? m[1]! : ""))
    .replace(/[*?]/g, "");
  return working.replace(/[^a-z0-9]/g, "").length;
}

function splitShellInspectionTokens(text: string): string[] {
  return text
    .split(/[\s;|&()<>`='"]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

function matchesNavisDirGlobPath(
  token: string,
  targetDir: string,
  protectedFiles: readonly string[],
): boolean {
  const tokenSegs = token.split("/").filter((s) => s.length > 0 && s !== ".");
  const targetSegs = targetDir
    .split("/")
    .filter((s) => s.length > 0 && s !== ".");
  if (tokenSegs.length < targetSegs.length || targetSegs.length === 0) {
    return false;
  }
  // Preserve leading absolute vs relative alignment
  const tokenIsAbs = token.startsWith("/");
  const targetIsAbs = targetDir.startsWith("/");
  if (tokenIsAbs !== targetIsAbs) {
    return false;
  }

  for (let i = 0; i < targetSegs.length; i++) {
    const tSeg = tokenSegs[i]!;
    const dSeg = targetSegs[i]!;
    if (hasGlobMeta(tSeg)) {
      if (!globSegmentMatches(tSeg, dSeg)) {
        return false;
      }
    } else if (tSeg.toLowerCase() !== dSeg.toLowerCase()) {
      return false;
    }
  }

  const dirMatchSeg = tokenSegs[targetSegs.length - 1]!;
  const hasSpecificDirSeg =
    !hasGlobMeta(dirMatchSeg) || countNonWildcardStemChars(dirMatchSeg) >= 2;

  if (hasSpecificDirSeg) {
    return true;
  }

  // Generic wildcard directory segment (e.g. ~/.*/secret?.json): require a trailing
  // segment matching a protected file (exact or glob).
  if (tokenSegs.length > targetSegs.length) {
    const nextSeg = tokenSegs[targetSegs.length]!;
    for (const protectedFile of protectedFiles) {
      if (globSegmentMatches(nextSeg, protectedFile)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Tracks exact canonical targets that were explicitly approved via `allow_once`
 * for a specific ToolExecutionContext so tool `execute()` can re-validate path
 * boundaries against TOCTOU symlink swaps without breaking legitimate explicit escapes.
 */
const approvedEscapeTargets = new WeakMap<object, Set<string>>();

export function recordApprovedBoundaryEscape(
  ctx: object,
  canonicalPath: string,
): void {
  let targets = approvedEscapeTargets.get(ctx);
  if (!targets) {
    targets = new Set();
    approvedEscapeTargets.set(ctx, targets);
  }
  targets.add(normalizeProtectedCompare(canonicalPath));
}

export function isApprovedBoundaryEscape(
  ctx: object,
  canonicalPath: string,
): boolean {
  const targets = approvedEscapeTargets.get(ctx);
  return targets ? targets.has(normalizeProtectedCompare(canonicalPath)) : false;
}

const approvedShellEscapes = new WeakMap<object, Set<string>>();

export function recordApprovedShellEscape(
  ctx: object,
  command: string,
): void {
  let commands = approvedShellEscapes.get(ctx);
  if (!commands) {
    commands = new Set();
    approvedShellEscapes.set(ctx, commands);
  }
  commands.add(command.trim());
}

export function isApprovedShellEscape(
  ctx: object,
  command: string,
): boolean {
  const commands = approvedShellEscapes.get(ctx);
  return commands ? commands.has(command.trim()) : false;
}

/**
 * Resolves the canonical filesystem path iteratively via `fs.lstat` + `fs.readlink`
 * (with a hop limit of 40) so dangling symlinks resolve to their real target before
 * boundary checks. Throws on `EACCES`, `ELOOP`, or other unexpected filesystem errors
 * so callers fail closed.
 */
export async function resolveCanonicalPath(targetPath: string): Promise<string> {
  const abs = path.resolve(targetPath);
  const parsedRoot = path.parse(abs).root;
  let current = parsedRoot;
  const queue = splitPathSegments(abs.slice(parsedRoot.length));
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      current = path.dirname(current);
      continue;
    }

    const candidate = path.join(current, seg);
    let stat;
    try {
      stat = await fs.lstat(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        // Non-existent path segment (or child of a non-directory): preserve segment
        // while still continuing so any trailing ".." from a dangling symlink resolves accurately.
        current = candidate;
        continue;
      }
      throw err;
    }

    if (stat.isSymbolicLink()) {
      hops++;
      if (hops > MAX_SYMLINK_HOPS) {
        const err = new Error(
          `Too many levels of symbolic links while resolving "${targetPath}"`,
        ) as NodeJS.ErrnoException;
        err.code = "ELOOP";
        throw err;
      }

      const linkTarget = await fs.readlink(candidate);
      if (path.isAbsolute(linkTarget)) {
        const linkRoot = path.parse(linkTarget).root;
        current = linkRoot;
        const linkSegs = splitPathSegments(linkTarget.slice(linkRoot.length));
        queue.unshift(...linkSegs);
      } else {
        const linkSegs = splitPathSegments(linkTarget);
        queue.unshift(...linkSegs);
      }
      continue;
    }

    current = candidate;
  }

  return current;
}

export function isInsideDirectory(
  candidateCanonical: string,
  rootCanonical: string,
): boolean {
  const candidate = normalizePathForCompare(candidateCanonical);
  const root = normalizePathForCompare(rootCanonical);
  const rel = path.relative(root, candidate);
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(rel))
  );
}

export async function getProtectedNavisPaths(
  navisHome: string,
): Promise<Set<string>> {
  const canonicalNavisHome = await resolveCanonicalPath(navisHome);
  const paths = await Promise.all(
    PROTECTED_NAVIS_FILES.map((file) =>
      resolveCanonicalPath(path.join(canonicalNavisHome, file)),
    ),
  );
  return new Set(paths);
}

export function isProtectedNavisPath(
  canonicalPath: string,
  protectedPaths: ReadonlySet<string>,
): boolean {
  for (const protectedPath of protectedPaths) {
    if (isSameOrDescendantPath(canonicalPath, protectedPath, CASE_INSENSITIVE_FS)) {
      return true;
    }
  }
  return false;
}

export interface PathBoundaryCheck {
  resolvedPath: string;
  canonicalPath: string;
  escape: boolean;
  reason?: string;
}

/**
 * Checks whether a target path (resolved relative to workspacePath) either:
 * 1. Touches protected $NAVIS_HOME files (secrets.json, daemon.json), OR
 * 2. Escapes the canonical workspacePath boundary (including via dangling symlinks or ..).
 *
 * Fails CLOSED (`escape: true`) on `EACCES`, `ELOOP`, or unexpected resolution errors.
 * Any escape is flagged as non-bypassable in seraph.
 */
export async function checkPathBoundary(
  rawPath: string,
  workspacePath: string,
  navisHome: string,
): Promise<PathBoundaryCheck> {
  const resolvedPath = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(workspacePath, rawPath);

  let canonicalPath: string;
  let canonicalWorkspace: string;
  let canonicalNavisHome: string;
  try {
    [canonicalPath, canonicalWorkspace, canonicalNavisHome] = await Promise.all([
      resolveCanonicalPath(resolvedPath),
      resolveCanonicalPath(workspacePath),
      resolveCanonicalPath(navisHome),
    ]);
  } catch (err) {
    return {
      resolvedPath,
      canonicalPath: resolvedPath,
      escape: true,
      reason: `Cannot safely verify path boundary for "${rawPath}": ${(err as Error).message}`,
    };
  }

  // 1. Protected $NAVIS_HOME files (always non-bypassable even if workspacePath == navisHome)
  for (const protectedFile of PROTECTED_NAVIS_FILES) {
    let protectedCanonical: string;
    try {
      protectedCanonical = await resolveCanonicalPath(
        path.join(canonicalNavisHome, protectedFile),
      );
    } catch (err) {
      return {
        resolvedPath,
        canonicalPath,
        escape: true,
        reason: `Cannot verify protected Navis path "${protectedFile}": ${(err as Error).message}`,
      };
    }
    if (
      isSameOrDescendantPath(
        canonicalPath,
        protectedCanonical,
        CASE_INSENSITIVE_FS,
      )
    ) {
      return {
        resolvedPath,
        canonicalPath,
        escape: true,
        reason: `Access to protected Navis file: ${protectedFile}`,
      };
    }
  }

  // 2. Workspace boundary check
  if (!isInsideDirectory(canonicalPath, canonicalWorkspace)) {
    return {
      resolvedPath,
      canonicalPath,
      escape: true,
      reason: `Path escapes workspace boundary: ${rawPath}`,
    };
  }

  return {
    resolvedPath,
    canonicalPath,
    escape: false,
  };
}

/**
 * Inspects a shell command (case-insensitively, including dequoted/unescaped forms)
 * for references to `$NAVIS_HOME`, `.navis`, `canonicalNavisHome`, or protected
 * `$NAVIS_HOME` files (`secrets.json`, `daemon.json`), including globs, quote splits,
 * and directory archives.
 */
export async function checkShellCommandBoundary(
  command: string,
  navisHome: string,
  workspacePath?: string,
): Promise<{ escape: boolean; reason?: string }> {
  const normalizedCmd = command.trim();
  if (!normalizedCmd) {
    return { escape: false };
  }

  const resolvedNavisHome = path.resolve(navisHome);
  let canonicalNavisHome: string;
  try {
    canonicalNavisHome = await resolveCanonicalPath(resolvedNavisHome);
  } catch (err) {
    return {
      escape: true,
      reason: `Cannot verify Navis home boundary: ${(err as Error).message}`,
    };
  }

  const candidateSet = new Set<string>([normalizedCmd.toLowerCase()]);
  let currentDequoted = normalizedCmd;
  for (let pass = 0; pass < 4; pass++) {
    const nextDequoted = dequoteShellForInspection(currentDequoted);
    if (nextDequoted === currentDequoted) {
      break;
    }
    candidateSet.add(nextDequoted.toLowerCase());
    currentDequoted = nextDequoted;
  }
  const candidates = [...candidateSet];

  // 1. Any reference to $NAVIS_HOME / ${NAVIS_HOME} / NAVIS_HOME
  const navisEnvRe = /\$\{?navis_home\b|\bnavis_home\b/i;
  for (const text of candidates) {
    if (navisEnvRe.test(text)) {
      return {
        escape: true,
        reason: "Shell command references $NAVIS_HOME",
      };
    }
  }

  // 2. Any reference to .navis directory path (e.g. ~/.navis, ~/.navis/*, tar czf - ~/.navis, cat<.navis/secrets.json)
  const dotNavisRe =
    /(?:^|[\s/"'`=:~\\<>(;&|])\.navis(?:$|[\s/"'`;|&)<>*?\[\\])/i;
  for (const text of candidates) {
    if (dotNavisRe.test(text)) {
      return {
        escape: true,
        reason: "Shell command references .navis directory",
      };
    }
  }

  // 3. Any reference to navisHome or canonicalNavisHome (or ~/ / $HOME/ form if inside homedir)
  const navisDirTargets = new Set<string>([
    resolvedNavisHome.toLowerCase(),
    canonicalNavisHome.toLowerCase(),
    "~/.navis",
    "$home/.navis",
    "${home}/.navis",
  ]);
  try {
    const homeDir = path.resolve(os.homedir());
    const canonicalHome = await resolveCanonicalPath(homeDir);
    navisDirTargets.add(path.join(homeDir, ".navis").toLowerCase());
    navisDirTargets.add(path.join(canonicalHome, ".navis").toLowerCase());
    for (const [homeBase, targetBase] of [
      [homeDir, resolvedNavisHome],
      [canonicalHome, canonicalNavisHome],
    ] as const) {
      if (
        targetBase !== homeBase &&
        isInsideDirectory(targetBase, homeBase)
      ) {
        const rel = path.relative(homeBase, targetBase);
        if (rel) {
          navisDirTargets.add(`~/${rel}`.toLowerCase());
          navisDirTargets.add(`$home/${rel}`.toLowerCase());
          navisDirTargets.add(`\${home}/${rel}`.toLowerCase());
        }
      }
    }
  } catch {
    // ignore homedir resolution failure
  }

  for (const dirTarget of navisDirTargets) {
    const dirRe = new RegExp(
      `(?:^|[\\s"'\\x60=:<>(;&|])${escapeRegExp(dirTarget)}(?:$|[\\s/"'\\x60;|&)<>*?\\[\\\\])`,
      "i",
    );
    for (const text of candidates) {
      if (dirRe.test(text)) {
        return {
          escape: true,
          reason: `Shell command references protected Navis home directory`,
        };
      }
    }
  }

  // 4. Direct case-insensitive mentions of protected filenames (secrets.json, daemon.json)
  // including quote splits (sec''rets.json), ANSI-C quotes ($'\x73'ecrets.json), or redirections (cat<secrets.json)
  for (const protectedFile of PROTECTED_NAVIS_FILES) {
    const escapedFile = escapeRegExp(protectedFile.toLowerCase());
    const fileRe = new RegExp(
      `(?:^|[\\s/"'\\x60=:<>(;&|])${escapedFile}(?:$|[\\s/"'\\x60;|&)<>*?\\[])`,
      "i",
    );
    for (const text of candidates) {
      if (fileRe.test(text)) {
        return {
          escape: true,
          reason: `Shell command references protected Navis file: ${protectedFile}`,
        };
      }
    }
  }

  // 4b. Wildcard/glob (*, ?, [ ]) or variable-expansion ($) patterns targeting
  // $NAVIS_HOME, .navis, or protected files (secrets.json, daemon.json)
  const suspiciousVarRefRe =
    /(?:~|\$\{?home\}?)\/\.\$|\$\{?[a-z0-9_]*(?:navis|secret|daemon)[a-z0-9_]*\}?|(?:^|[\s/"'=:<>(;&|])(?:\.nav(?:i(?:s)?)?|secr(?:e(?:t(?:s)?)?)?|daem(?:o(?:n)?)?)\$\{?[a-z0-9_]+/i;
  for (const text of candidates) {
    if (suspiciousVarRefRe.test(text)) {
      return {
        escape: true,
        reason:
          "Shell command uses variable expansion targeting $NAVIS_HOME or protected Navis files",
      };
    }

    const tokens = splitShellInspectionTokens(text);
    for (const token of tokens) {
      if (!hasGlobMeta(token)) {
        continue;
      }

      // Check full-path glob against any Navis home directory target (e.g. ~/.navi?/secret?.json)
      for (const dirTarget of navisDirTargets) {
        if (matchesNavisDirGlobPath(token, dirTarget, PROTECTED_NAVIS_FILES)) {
          return {
            escape: true,
            reason:
              "Shell command uses a glob pattern targeting protected Navis home directory",
          };
        }
      }

      // Check individual segments for specific glob patterns matching `.navis` or protected files
      const segs = token.split("/").filter((s) => s.length > 0);
      for (const seg of segs) {
        if (!hasGlobMeta(seg)) continue;

        if (
          (seg.startsWith(".") || seg.startsWith("[.]")) &&
          globSegmentMatches(seg, ".navis") &&
          countNonWildcardStemChars(seg) >= 2
        ) {
          return {
            escape: true,
            reason: "Shell command uses a glob pattern targeting .navis directory",
          };
        }

        for (const protectedFile of PROTECTED_NAVIS_FILES) {
          if (
            globSegmentMatches(seg, protectedFile) &&
            countNonWildcardStemChars(seg, ".json") >= 4
          ) {
            return {
              escape: true,
              reason: `Shell command uses a glob pattern targeting protected Navis file: ${protectedFile}`,
            };
          }
        }
      }
    }
  }

  // 5. If workspacePath is inside or equal to navisHome, catch relative globs/archives/dir refs targeting protected files
  if (workspacePath) {
    try {
      const canonicalWorkspace = await resolveCanonicalPath(workspacePath);
      if (
        isSameOrDescendantPath(
          canonicalWorkspace,
          canonicalNavisHome,
          CASE_INSENSITIVE_FS,
        )
      ) {
        const relWorkspaceFromHome = path
          .relative(canonicalNavisHome, canonicalWorkspace)
          .split(path.sep)
          .filter((s) => s.length > 0 && s !== ".")
          .join("/");

        const relativeGlobRe =
          /(?:^|[\s"'`=:\/<>(;&|])(?:sec[^\s;|&<>]*[*?\[]|dae[^\s;|&<>]*[*?\[]|\*\.json|\*(?:$|[\s"'`;|&<>]))/i;
        for (const text of candidates) {
          if (relativeGlobRe.test(text)) {
            return {
              escape: true,
              reason:
                "Shell command uses a wildcard inside $NAVIS_HOME that may access protected files",
            };
          }

          const tokens = splitShellInspectionTokens(text);
          for (const rawToken of tokens) {
            if (rawToken.startsWith("/") || rawToken.startsWith("-")) {
              continue;
            }
            const normalizedRel = path.posix
              .normalize(
                relWorkspaceFromHome
                  ? `${relWorkspaceFromHome}/${rawToken}`
                  : rawToken,
              )
              .replace(/\/+$/, "");

            // Catch directory-level references targeting $NAVIS_HOME itself (e.g. `tar czf - .`, `cp -r ./ /tmp`, `find .`)
            if (
              normalizedRel === "." ||
              normalizedRel === ".." ||
              normalizedRel.startsWith("../")
            ) {
              return {
                escape: true,
                reason:
                  "Shell command references $NAVIS_HOME directory directly and may access protected files",
              };
            }

            // Catch relative globs (e.g. `s*`, `d*`, `*.j*`, `./s*`, `**/*.json`, `../s*`) matching any protected file in $NAVIS_HOME
            if (hasGlobMeta(normalizedRel)) {
              const segs = normalizedRel
                .split("/")
                .filter((s) => s.length > 0 && s !== ".");
              const targetsRootSegment =
                segs.length === 1 || (segs.length > 1 && segs[0] === "**");
              if (targetsRootSegment) {
                const candidateSeg = segs[segs.length - 1]!;
                for (const protectedFile of PROTECTED_NAVIS_FILES) {
                  if (globSegmentMatches(candidateSeg, protectedFile)) {
                    return {
                      escape: true,
                      reason: `Shell command uses a wildcard inside $NAVIS_HOME matching protected file: ${protectedFile}`,
                    };
                  }
                }
              }
            }
          }
        }
      }
    } catch {
      return {
        escape: true,
        reason: "Cannot verify workspace boundary relative to $NAVIS_HOME",
      };
    }
  }

  return { escape: false };
}
