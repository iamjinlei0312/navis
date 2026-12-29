import { z } from "zod";

export const DEFAULT_DAEMON_HOST = "127.0.0.1" as const;
export const DEFAULT_DAEMON_PORT = 4721 as const;
export const DEFAULT_MAX_STEPS_PER_TURN = 25 as const;
export const AUTO_COMPACT_RATIO = 0.80 as const;
export const MAX_DELEGATION_DEPTH = 1 as const;
export const MAX_TOOL_OUTPUT_BYTES = 32768 as const;
export const DEFAULT_SUBAGENT_CONCURRENCY = 3 as const;
export const DEFAULT_SHELL_TIMEOUT_MS = 60_000 as const;
export const CHARS_PER_TOKEN_ESTIMATE = 3.5 as const;
export const NAVIS_VERSION = "0.1.0" as const;

export const ORCHESTRATOR_ROLE = "morpheus" as const;

export const MATRIX_CREW_ROLES = [
  "trinity",
  "seraph",
  "mouse",
  "keymaker",
  "smith",
] as const;

export const MatrixCrewRoleSchema = z.enum(MATRIX_CREW_ROLES);
export type MatrixCrewRole = z.infer<typeof MatrixCrewRoleSchema>;

export const PROTECTED_NAVIS_FILES = [
  "secrets.json",
  "daemon.json",
] as const;

export const SECRET_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
