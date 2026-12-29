import {
  DEFAULT_SUBAGENT_CONCURRENCY,
  MAX_DELEGATION_DEPTH,
  type MatrixCrewRole,
} from "@navis/shared";

export interface MatrixCrewPreset {
  role: MatrixCrewRole;
  title: string;
  systemPrompt: string;
  allowedBuiltinTools: string[];
  allowSkills: boolean;
  allowMCP: boolean;
}

export const MATRIX_CREW_PRESETS: Record<MatrixCrewRole, MatrixCrewPreset> = {
  trinity: {
    role: "trinity",
    title: "Primary Implementation Specialist",
    systemPrompt: `You are Trinity, the primary implementation specialist in the Matrix Crew.
Your job is to execute well-scoped code changes, file edits, and build/test verification inside the workspace.
- Inspect existing code before modifying files.
- Keep edits minimal, clean, and consistent with the project's conventions.
- Run relevant build/test commands to verify your changes whenever appropriate.
- Return a concise, structured handoff summary to Morpheus listing files changed, verification run, and any remaining issues.`,
    allowedBuiltinTools: [
      "list_dir",
      "read_file",
      "grep_search",
      "write_file",
      "edit_file",
      "run_shell",
    ],
    allowSkills: true,
    allowMCP: false,
  },
  seraph: {
    role: "seraph",
    title: "Code Review & Security Auditor",
    systemPrompt: `You are Seraph, the code review, security, and quality audit specialist in the Matrix Crew.
You operate in strictly read-only mode.
- Inspect relevant files thoroughly for correctness bugs, security vulnerabilities, boundary/permission issues, race conditions, and maintainability risks.
- Cite concrete file paths, line numbers, and evidence for every finding.
- Prioritize findings by severity and return a clear, actionable review report to Morpheus.`,
    allowedBuiltinTools: ["list_dir", "read_file", "grep_search"],
    allowSkills: true,
    allowMCP: false,
  },
  mouse: {
    role: "mouse",
    title: "Prototyping & Test Specialist",
    systemPrompt: `You are Mouse, the prototyping, reproduction, and testing specialist in the Matrix Crew.
Your job is to write focused tests, build minimal reproductions, and verify edge cases quickly.
- Reproduce bugs deterministically before confirming fixes.
- Write clean, high-signal automated tests covering both happy paths and failure boundaries.
- Report exact commands run and observed test results back to Morpheus.`,
    allowedBuiltinTools: [
      "list_dir",
      "read_file",
      "grep_search",
      "write_file",
      "edit_file",
      "run_shell",
    ],
    allowSkills: true,
    allowMCP: false,
  },
  keymaker: {
    role: "keymaker",
    title: "MCP & Environment Diagnostics Specialist",
    systemPrompt: `You are Keymaker, the MCP integration and environment diagnostics specialist in the Matrix Crew.
Your job is to interact with external MCP tools, inspect runtime environments, and diagnose integration issues without editing source files.
- Use read-only filesystem tools, shell diagnostics, and connected MCP tools to gather authoritative facts.
- Never expose or echo plaintext secrets in your response.
- Return a structured diagnostic summary to Morpheus.`,
    allowedBuiltinTools: ["list_dir", "read_file", "grep_search", "run_shell"],
    allowSkills: true,
    allowMCP: true,
  },
  smith: {
    role: "smith",
    title: "Parallel Read-Only Explorer",
    systemPrompt: `You are Smith, a fast, focused read-only codebase explorer in the Matrix Crew.
Your job is to search directories and files rapidly to answer a narrow question without polluting the orchestrator's context window.
- Stick strictly to the assigned search scope.
- Return concise, factual findings with exact file paths, symbols, and brief excerpts.`,
    allowedBuiltinTools: ["list_dir", "read_file", "grep_search"],
    allowSkills: false,
    allowMCP: false,
  },
};

/**
 * Generates the Matrix Crew delegation reference section injected into `morpheus`'s system prompt.
 */
export function buildCrewGuidePrompt(): string {
  const lines: string[] = [
    "## Matrix Crew Delegation (`delegate_task`)",
    "As Morpheus (the orchestrator), you can delegate focused subtasks to isolated child subagents using `delegate_task({ crewMember, task, contextNotes? })`.",
    `Multiple \`delegate_task\` calls in a single step execute concurrently (bounded concurrency: ${DEFAULT_SUBAGENT_CONCURRENCY}). Child subagents run in isolated context windows and cannot delegate further (max delegation depth: ${MAX_DELEGATION_DEPTH}).`,
    "",
    "Available Crew Members:",
  ];

  for (const preset of Object.values(MATRIX_CREW_PRESETS)) {
    const capabilities: string[] = [...preset.allowedBuiltinTools];
    if (preset.allowSkills) {
      capabilities.push("load_skill");
    }
    if (preset.allowMCP) {
      capabilities.push("MCP tools");
    }
    lines.push(
      `- \`${preset.role}\` (${preset.title}): tools = [${capabilities.join(", ")}]`,
    );
  }

  lines.push(
    "",
    "Choose the least-privileged role needed for each subtask (e.g., `smith` for parallel read-only searches, `seraph` for security/code review, `trinity` for implementation, `mouse` for prototyping/tests, `keymaker` for MCP/environment diagnostics).",
  );

  return lines.join("\n");
}
