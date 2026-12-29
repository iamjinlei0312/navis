export type {
  BoundaryEscapeResult,
  RegisteredTool,
  ToolExecutionContext,
  ToolExecutionResult,
} from "./types.js";
export {
  PROTECTED_NAVIS_FILES,
  checkPathBoundary,
  checkShellCommandBoundary,
  getProtectedNavisPaths,
  isApprovedBoundaryEscape,
  isApprovedShellEscape,
  isInsideDirectory,
  isProtectedNavisPath,
  recordApprovedBoundaryEscape,
  recordApprovedShellEscape,
  resolveCanonicalPath,
  type PathBoundaryCheck,
} from "./path-guard.js";
export { truncateToolOutput } from "./truncate.js";
export { createUnifiedDiffPreview } from "./diff.js";
export { ToolRegistry } from "./registry.js";
export {
  MAX_GREP_DEPTH,
  MAX_GREP_FILES,
  MAX_TEXT_FILE_BYTES,
  createBuiltinTools,
  createEditFileTool,
  createGrepSearchTool,
  createListDirTool,
  createReadFileTool,
  createRunShellTool,
  createWriteFileTool,
  extractShellExecutableToken,
  type BuiltinToolsOptions,
  type GrepSearchToolOptions,
} from "./builtins.js";
