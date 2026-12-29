import type {
  ContextUsage,
  DurableSessionEvent,
  MCPServerStatus,
  PendingApproval,
  SessionDetailResponse,
  SessionStatus,
  SessionSummary,
  SkillDetail,
  SkillSummary,
  SSEEvent,
} from "@navis/shared";

export interface CliOutputStreams {
  stdout: Pick<NodeJS.WriteStream, "write"> & { isTTY?: boolean };
  stderr: Pick<NodeJS.WriteStream, "write"> & { isTTY?: boolean };
}

/**
 * Strips ANSI/VT escape sequences (CSI, OSC, DCS/SOS/PM/APC, 2-byte ESC),
 * C1 control bytes, C0 control characters (including bare `\r` line-overwrite),
 * and Unicode BiDi override/isolate control characters while preserving `\n` and `\t`.
 * Prevents terminal spoofing of approval cards and tool output.
 */
export function sanitizeTerminalText(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    // OSC sequences: ESC ] ... (BEL | ST)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
    // DCS / SOS / PM / APC sequences: ESC [P X ^ _] ... (ST | BEL)
    .replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07|$)/g, "")
    // 7-bit CSI sequences: ESC [ params intermediates final
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    // 8-bit CSI sequences: 0x9b params intermediates final
    .replace(/\x9b[0-?]*[ -/]*[@-~]/g, "")
    // Remaining 2-byte ESC sequences
    .replace(/\x1b[@-Z\\-_]/g, "")
    // C1 8-bit control bytes (0x80-0x9f) and C0 controls except \t (0x09) and \n (0x0a)
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    // Unicode BiDi control characters (ALM, LRM/RLM, LRE..RLO, LRI..PDI)
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

export class AnsiStyler {
  readonly enabled: boolean;

  constructor(enabled: boolean) {
    this.enabled = enabled;
  }

  private wrap(code: string, text: string): string {
    return this.enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
  }

  dim(text: string): string {
    return this.wrap("2", text);
  }

  bold(text: string): string {
    return this.wrap("1", text);
  }

  cyan(text: string): string {
    return this.wrap("36", text);
  }

  green(text: string): string {
    return this.wrap("32", text);
  }

  yellow(text: string): string {
    return this.wrap("33", text);
  }

  red(text: string): string {
    return this.wrap("31", text);
  }

  magenta(text: string): string {
    return this.wrap("35", text);
  }
}

export function shouldUseColor(stream: { isTTY?: boolean }): boolean {
  // Per https://no-color.org/: only a non-empty NO_COLOR disables ANSI color
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") {
    return false;
  }
  const forceColor = process.env.FORCE_COLOR;
  if (forceColor !== undefined && forceColor !== "") {
    const normalized = forceColor.trim().toLowerCase();
    if (normalized === "0" || normalized === "false") {
      return false;
    }
    return true;
  }
  return Boolean(stream.isTTY);
}

export function formatSessionStatus(status: SessionStatus): string {
  switch (status) {
    case "idle":
      return "idle";
    case "running":
      return "running";
    case "awaiting_approval":
      return "awaiting_approval";
    case "compacting":
      return "compacting";
  }
}

export function isSessionBusy(status: SessionStatus): boolean {
  return status !== "idle";
}

export function formatContextUsage(usage: ContextUsage): string {
  const pct = Math.round(usage.ratio * 100);
  return `Ctx ${pct}% (${usage.usedTokens.toLocaleString()}/${usage.contextWindow.toLocaleString()})`;
}

function truncateText(text: string, maxChars = 600): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... (${text.length - maxChars} chars truncated)`;
}

function formatArgsCompact(args: Record<string, unknown>): string {
  const raw = sanitizeTerminalText(JSON.stringify(args));
  if (raw.length <= 160) return raw;
  return `${raw.slice(0, 157)}...`;
}

export class StreamRenderer {
  private readonly out: CliOutputStreams["stdout"];
  private readonly err: CliOutputStreams["stderr"];
  readonly style: AnsiStyler;
  private inThinking = false;
  private inText = false;
  private streamedText = "";
  private reconnectedDuringMessage = false;

  constructor(streams: CliOutputStreams, color?: boolean) {
    this.out = streams.stdout;
    this.err = streams.stderr;
    this.style = new AnsiStyler(color ?? shouldUseColor(streams.stdout));
  }

  flushLine(): void {
    if (this.inThinking || this.inText) {
      this.out.write("\n");
      this.inThinking = false;
      this.inText = false;
    }
  }

  resetTurnState(): void {
    this.flushLine();
    this.streamedText = "";
    this.reconnectedDuringMessage = false;
  }

  onStreamReconnect(): void {
    if (this.streamedText.length > 0) {
      this.reconnectedDuringMessage = true;
    }
  }

  renderSSEEvent(event: SSEEvent): void {
    switch (event.type) {
      case "thinking.delta": {
        const safe = sanitizeTerminalText(event.delta);
        if (!safe) return;
        if (this.inText) {
          this.out.write("\n");
          this.inText = false;
        }
        if (!this.inThinking) {
          this.out.write(this.style.dim("[thinking] "));
          this.inThinking = true;
        }
        this.out.write(this.style.dim(safe));
        return;
      }

      case "text.delta": {
        const safe = sanitizeTerminalText(event.delta);
        if (!safe) return;
        if (this.inThinking) {
          this.out.write("\n");
          this.inThinking = false;
        }
        this.inText = true;
        this.streamedText += safe;
        this.out.write(safe);
        return;
      }

      case "tool.call.delta": {
        // Fine-grained tool arg deltas are settled in durable `tool.call`
        return;
      }

      case "approval.required": {
        this.flushLine();
        this.renderApprovalCard(event.approval);
        return;
      }

      case "session.status": {
        if (event.status === "compacting") {
          this.flushLine();
          this.out.write(
            `  [${this.style.cyan("context")}] Compacting context...\n`,
          );
        }
        return;
      }

      case "context.usage": {
        return;
      }

      case "session.event": {
        this.renderDurableEvent(event.event, true);
        return;
      }
    }
  }

  renderDurableEvent(event: DurableSessionEvent, liveMode = false): void {
    switch (event.type) {
      case "session.created": {
        if (!liveMode) {
          const provider = sanitizeTerminalText(event.payload.providerId || "(default)");
          const model = sanitizeTerminalText(event.payload.model || "(default)");
          this.out.write(
            `  [${this.style.dim("session")}] Created (${provider}/${model}, autoApprove=${event.payload.autoApprove})\n`,
          );
        }
        return;
      }

      case "session.model_changed": {
        if (!liveMode) {
          const prev =
            event.payload.previousProviderId || event.payload.previousModel
              ? ` (from ${sanitizeTerminalText(event.payload.previousProviderId ?? "")}/${sanitizeTerminalText(event.payload.previousModel ?? "")})`
              : "";
          this.out.write(
            `  [${this.style.cyan("model")}] Switched to ${sanitizeTerminalText(event.payload.providerId)}/${sanitizeTerminalText(event.payload.model)}${prev}\n`,
          );
        }
        return;
      }

      case "turn.start": {
        if (liveMode) {
          this.streamedText = "";
          this.reconnectedDuringMessage = false;
        } else {
          this.out.write(
            `  ${this.style.dim(`[turn] Started (${sanitizeTerminalText(event.payload.turnId)})`)}\n`,
          );
        }
        return;
      }

      case "user.message": {
        if (!liveMode) {
          const tag = event.payload.source === "steer" ? "Steer" : "You";
          this.out.write(
            `${this.style.bold(this.style.cyan(`${tag}:`))} ${sanitizeTerminalText(event.payload.text)}\n`,
          );
        }
        return;
      }

      case "assistant.message": {
        const safeText = sanitizeTerminalText(event.payload.text);
        if (liveMode) {
          if (this.streamedText.length === 0) {
            if (safeText) {
              this.flushLine();
              this.out.write(`${safeText}\n`);
            } else {
              this.flushLine();
            }
          } else if (safeText.length > this.streamedText.length) {
            // Mid-stream SSE reconnect (or dropped tail deltas): emit missing suffix
            if (safeText.startsWith(this.streamedText)) {
              const suffix = safeText.slice(this.streamedText.length);
              if (this.inThinking) {
                this.out.write("\n");
                this.inThinking = false;
              }
              this.inText = true;
              this.out.write(suffix);
              this.flushLine();
            } else if (this.reconnectedDuringMessage) {
              this.flushLine();
              this.out.write(`${safeText}\n`);
            } else {
              this.flushLine();
            }
          } else {
            this.flushLine();
          }
          this.streamedText = "";
          this.reconnectedDuringMessage = false;
        } else {
          if (event.payload.thinking) {
            const safeThinking = sanitizeTerminalText(event.payload.thinking);
            this.out.write(
              `${this.style.dim(`[thinking] ${truncateText(safeThinking, 300)}`)}\n`,
            );
          }
          if (safeText) {
            this.out.write(`${this.style.bold("morpheus:")} ${safeText}\n`);
          }
        }
        return;
      }

      case "tool.call": {
        this.flushLine();
        const badge =
          event.payload.source === "mcp"
            ? this.style.magenta("mcp:keymaker")
            : event.payload.source === "skill"
              ? this.style.cyan("skill:tank")
              : event.payload.source === "crew"
                ? this.style.yellow("crew")
                : this.style.cyan("tool:trinity");
        this.out.write(
          `  [${badge}] ${this.style.bold(sanitizeTerminalText(event.payload.toolName))} ${this.style.dim(formatArgsCompact(event.payload.args))}\n`,
        );
        return;
      }

      case "tool.approval_requested": {
        if (!liveMode) {
          const nonBypass = event.payload.nonBypassable ? ", non-bypassable" : "";
          this.out.write(
            `  [${this.style.yellow("seraph")}] Requested approval ${sanitizeTerminalText(event.payload.approvalId)} for ${sanitizeTerminalText(event.payload.toolName)} (${event.payload.riskTier}${nonBypass})\n`,
          );
        }
        return;
      }

      case "tool.result": {
        this.flushLine();
        const status = event.payload.ok
          ? this.style.green("OK")
          : this.style.red("ERR");
        const dur = this.style.dim(`(${Math.round(event.payload.durationMs)}ms)`);
        this.out.write(
          `  [result] ${sanitizeTerminalText(event.payload.toolName)} ${status} ${dur}\n`,
        );
        const trimmed = sanitizeTerminalText(event.payload.output).trim();
        if (trimmed) {
          const preview = truncateText(trimmed, 400)
            .split("\n")
            .map((line) => `    ${this.style.dim(line)}`)
            .join("\n");
          this.out.write(`${preview}\n`);
        }
        return;
      }

      case "skill.loaded": {
        this.flushLine();
        this.out.write(
          `  [${this.style.cyan("skill:tank")}] Loaded ${this.style.bold(sanitizeTerminalText(event.payload.name))} ${this.style.dim(`(${sanitizeTerminalText(event.payload.path)})`)}\n`,
        );
        return;
      }

      case "subagent.spawned": {
        this.flushLine();
        this.out.write(
          `  [${this.style.yellow(`crew:${event.payload.crewMember}`)}] Spawned (${sanitizeTerminalText(event.payload.childSessionId)}): ${truncateText(sanitizeTerminalText(event.payload.prompt), 140)}\n`,
        );
        return;
      }

      case "subagent.progress": {
        this.flushLine();
        this.out.write(
          `  [${this.style.yellow(`crew:${event.payload.crewMember}`)}] ${this.style.dim(sanitizeTerminalText(event.payload.statusText))}\n`,
        );
        return;
      }

      case "subagent.completed": {
        this.flushLine();
        const status = event.payload.ok
          ? this.style.green("completed")
          : this.style.red("failed");
        this.out.write(
          `  [${this.style.yellow(`crew:${event.payload.crewMember}`)}] ${status}: ${truncateText(sanitizeTerminalText(event.payload.summary), 240)}\n`,
        );
        return;
      }

      case "context.compacted": {
        this.flushLine();
        this.out.write(
          `  [${this.style.cyan("context")}] Compacted through #${event.payload.compactedThroughSeq} (${event.payload.tokensBefore} -> ${event.payload.tokensAfter} tokens)\n`,
        );
        return;
      }

      case "turn.end": {
        this.resetTurnState();
        if (event.payload.contextUsage) {
          this.out.write(
            `${this.style.dim(`[done] ${event.payload.steps} step(s) | ${formatContextUsage(event.payload.contextUsage)}`)}\n`,
          );
        }
        return;
      }

      case "turn.error": {
        this.resetTurnState();
        const target = liveMode ? this.err : this.out;
        target.write(
          `${this.style.red(`[error] ${sanitizeTerminalText(event.payload.message)}`)}\n`,
        );
        return;
      }

      case "turn.cancelled": {
        this.resetTurnState();
        this.out.write(
          `${this.style.yellow(`[cancelled] ${sanitizeTerminalText(event.payload.reason ?? "Turn cancelled")}`)}\n`,
        );
        return;
      }

      case "tool.approval_resolved": {
        if (!liveMode) {
          const note = event.payload.note
            ? ` (${sanitizeTerminalText(event.payload.note)})`
            : "";
          this.out.write(
            `  [${this.style.yellow("seraph")}] ${sanitizeTerminalText(event.payload.approvalId)} -> ${event.payload.decision}${note}\n`,
          );
        }
        return;
      }
    }
  }

  renderApprovalCard(approval: PendingApproval): void {
    const crewSuffix = approval.crewMember
      ? ` [subagent:${sanitizeTerminalText(approval.crewMember)}]`
      : "";
    const boundaryTag = approval.nonBypassable
      ? ` ${this.style.red("[NON-BYPASSABLE BOUNDARY ESCAPE]")}`
      : "";
    this.out.write(
      `\n${this.style.yellow("! Permission required (seraph)")}${crewSuffix}${boundaryTag}\n`,
    );
    this.out.write(
      `  Tool: ${this.style.bold(sanitizeTerminalText(approval.toolName))} (risk: ${approval.riskTier})\n`,
    );
    if (approval.reason) {
      this.out.write(`  Reason: ${sanitizeTerminalText(approval.reason)}\n`);
    }
    if (approval.preview) {
      const safePreview = sanitizeTerminalText(approval.preview);
      this.out.write(
        `  Preview:\n${truncateText(safePreview, 600)
          .split("\n")
          .map((l) => `    ${l}`)
          .join("\n")}\n`,
      );
    } else {
      this.out.write(`  Args: ${formatArgsCompact(approval.args)}\n`);
    }
  }
}

export function formatSessionsTable(sessions: SessionSummary[]): string {
  if (sessions.length === 0) {
    return "No sessions found.\n";
  }
  const lines: string[] = [];
  for (const s of sessions) {
    const pct = Math.round(s.contextUsage.ratio * 100);
    const title = sanitizeTerminalText(s.title || "(untitled)");
    const model =
      s.providerId && s.model
        ? `${sanitizeTerminalText(s.providerId)}/${sanitizeTerminalText(s.model)}`
        : sanitizeTerminalText(s.model || "(default)");
    lines.push(
      `${sanitizeTerminalText(s.id)}  [${formatSessionStatus(s.status)}]  Ctx ${pct}%  ${model}  ${title}\n  dir: ${sanitizeTerminalText(s.workspacePath)}  updated: ${sanitizeTerminalText(s.updatedAt)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function formatSessionDetail(
  detail: SessionDetailResponse,
  streams: CliOutputStreams,
): void {
  const { meta, status, contextUsage, pendingApprovals, events } = detail;
  streams.stdout.write(`Session: ${sanitizeTerminalText(meta.id)}\n`);
  streams.stdout.write(
    `Title:   ${sanitizeTerminalText(meta.title || "(untitled)")}\n`,
  );
  streams.stdout.write(`Dir:     ${sanitizeTerminalText(meta.workspacePath)}\n`);
  streams.stdout.write(
    `Model:   ${sanitizeTerminalText(meta.providerId)}/${sanitizeTerminalText(meta.model)}\n`,
  );
  streams.stdout.write(
    `Status:  ${formatSessionStatus(status)} | Auto-approve: ${meta.autoApprove}\n`,
  );
  streams.stdout.write(`Context: ${formatContextUsage(contextUsage)}\n`);
  if (meta.parentSessionId) {
    streams.stdout.write(
      `Parent:  ${sanitizeTerminalText(meta.parentSessionId)} (crew: ${sanitizeTerminalText(meta.crewMember ?? "unknown")})\n`,
    );
  }
  if (pendingApprovals.length > 0) {
    streams.stdout.write(`Pending approvals: ${pendingApprovals.length}\n`);
  }
  streams.stdout.write(`Events (${events.length}):\n`);
  const renderer = new StreamRenderer(streams);
  for (const ev of events) {
    renderer.renderDurableEvent(ev, false);
  }
}

export function formatSkillsList(skills: SkillSummary[]): string {
  if (skills.length === 0) {
    return "No skills discovered.\n";
  }
  return (
    skills
      .map(
        (s) =>
          `[${s.enabled ? "x" : " "}] ${sanitizeTerminalText(s.name)}${s.scope ? ` (${s.scope})` : ""} — ${sanitizeTerminalText(s.description)}\n    ${sanitizeTerminalText(s.path)}`,
      )
      .join("\n") + "\n"
  );
}

export function formatSkillDetail(skill: SkillDetail): string {
  return [
    `Skill:   ${sanitizeTerminalText(skill.name)} [${skill.enabled ? "enabled" : "disabled"}]`,
    `Scope:   ${skill.scope ?? "unknown"}`,
    `Path:    ${sanitizeTerminalText(skill.path)}`,
    `Summary: ${sanitizeTerminalText(skill.description)}`,
    "---",
    sanitizeTerminalText(skill.content).trimEnd(),
    "",
  ].join("\n");
}

export function formatMCPServersList(servers: MCPServerStatus[]): string {
  if (servers.length === 0) {
    return "No MCP servers configured.\n";
  }
  return (
    servers
      .map((s) => {
        const target =
          s.config.transport === "stdio"
            ? `${s.config.command} ${(s.config.args ?? []).join(" ")}`.trim()
            : s.config.url;
        const lines = [
          `[${s.status}] ${sanitizeTerminalText(s.config.id)} (${s.config.transport}, ${s.config.enabled ? "enabled" : "disabled"}) — ${sanitizeTerminalText(target)}`,
        ];
        if (s.error) {
          lines.push(`  error: ${sanitizeTerminalText(s.error)}`);
        }
        if (s.tools.length > 0) {
          lines.push(
            `  tools (${s.tools.length}): ${s.tools.map((t) => sanitizeTerminalText(t.registeredName)).join(", ")}`,
          );
        }
        return lines.join("\n");
      })
      .join("\n") + "\n"
  );
}
