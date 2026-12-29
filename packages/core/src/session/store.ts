import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  DurableSessionEventSchema,
  PatchSessionRequestSchema,
  SessionMetaSchema,
  type DurableSessionEvent,
  type MatrixCrewRole,
  type PatchSessionRequest,
  type SessionCreatedEvent,
  type SessionEventPayloadMap,
  type SessionEventType,
  type SessionMeta,
  type SessionModelChangedEvent,
} from "@navis/shared";
import { NavisError } from "../errors.js";

const VALID_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_DIR_MODE = 0o700;
const SESSION_FILE_MODE = 0o600;
const PARENT_SESSION_ID_FALLBACK_RE =
  /"parentSessionId"\s*:\s*"([A-Za-z0-9_-]{1,128})"/;

async function atomicWriteFile(
  filePath: string,
  content: string,
  mode: number = SESSION_FILE_MODE,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: SESSION_DIR_MODE });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await fs.writeFile(tmpPath, content, { encoding: "utf8", mode });
    await fs.chmod(tmpPath, mode);
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

async function tryRealpath(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
}

export interface CreateSessionInput {
  id?: string;
  workspacePath: string;
  title?: string;
  providerId: string;
  model: string;
  autoApprove: boolean;
  parentSessionId?: string;
  crewMember?: MatrixCrewRole;
}

export class SessionStore {
  readonly sessionsDir: string;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly seqCache = new Map<string, number>();
  private readonly dirtyTrailingLogs = new Set<string>();

  constructor(navisHome: string) {
    this.sessionsDir = path.join(path.resolve(navisHome), "sessions");
  }

  private assertValidSessionId(sessionId: string): void {
    if (!VALID_SESSION_ID_RE.test(sessionId)) {
      throw new NavisError(
        400,
        "INVALID_SESSION_ID",
        `Invalid session id "${sessionId}"`,
      );
    }
  }

  private sessionDir(sessionId: string): string {
    this.assertValidSessionId(sessionId);
    return path.join(this.sessionsDir, sessionId);
  }

  private metaPath(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), "meta.json");
  }

  private logPath(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), "session.jsonl");
  }

  private withSessionLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.locks.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(sessionId, tail);
    void tail.finally(() => {
      if (this.locks.get(sessionId) === tail) {
        this.locks.delete(sessionId);
      }
    });
    return next;
  }

  async createSession(input: CreateSessionInput): Promise<{
    meta: SessionMeta;
    createdEvent: SessionCreatedEvent;
  }> {
    const id = input.id ?? `ses_${crypto.randomBytes(8).toString("hex")}`;
    this.assertValidSessionId(id);

    const workspacePath = path.resolve(input.workspacePath);
    const now = new Date().toISOString();
    const meta: SessionMeta = SessionMetaSchema.parse({
      id,
      title: input.title?.trim() || path.basename(workspacePath) || "New Session",
      workspacePath,
      providerId: input.providerId,
      model: input.model,
      autoApprove: input.autoApprove,
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      ...(input.crewMember ? { crewMember: input.crewMember } : {}),
      createdAt: now,
      updatedAt: now,
    });

    return this.withSessionLock(id, async () => {
      const dir = this.sessionDir(id);
      const metaFile = this.metaPath(id);
      try {
        await fs.access(metaFile);
        throw new NavisError(
          409,
          "SESSION_ALREADY_EXISTS",
          `Session "${id}" already exists`,
        );
      } catch (err) {
        if (err instanceof NavisError) throw err;
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
      }

      await fs.mkdir(this.sessionsDir, {
        recursive: true,
        mode: SESSION_DIR_MODE,
      });
      await fs.mkdir(dir, { recursive: true, mode: SESSION_DIR_MODE });
      await fs.chmod(dir, SESSION_DIR_MODE);

      const createdEvent: SessionCreatedEvent = {
        seq: 1,
        ts: now,
        type: "session.created",
        payload: {
          title: meta.title,
          workspacePath: meta.workspacePath,
          providerId: meta.providerId,
          model: meta.model,
          autoApprove: meta.autoApprove,
          ...(meta.parentSessionId
            ? { parentSessionId: meta.parentSessionId }
            : {}),
          ...(meta.crewMember ? { crewMember: meta.crewMember } : {}),
        },
      };

      // Atomically persist session.jsonl BEFORE meta.json so a crash never leaves
      // a visible session metadata file pointing at a missing/partial event log.
      await atomicWriteFile(
        this.logPath(id),
        `${JSON.stringify(createdEvent)}\n`,
        SESSION_FILE_MODE,
      );
      try {
        await atomicWriteFile(
          metaFile,
          `${JSON.stringify(meta, null, 2)}\n`,
          SESSION_FILE_MODE,
        );
      } catch (err) {
        await fs.unlink(this.logPath(id)).catch(() => undefined);
        throw err;
      }
      this.seqCache.set(id, 1);

      return { meta, createdEvent };
    });
  }

  async getMeta(sessionId: string): Promise<SessionMeta | null> {
    this.assertValidSessionId(sessionId);
    try {
      const raw = await fs.readFile(this.metaPath(sessionId), "utf8");
      return SessionMetaSchema.parse(JSON.parse(raw));
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }

  async requireMeta(sessionId: string): Promise<SessionMeta> {
    const meta = await this.getMeta(sessionId);
    if (!meta) {
      throw new NavisError(
        404,
        "SESSION_NOT_FOUND",
        `Session "${sessionId}" not found`,
      );
    }
    return meta;
  }

  async listSessions(options?: {
    workspacePath?: string;
    includeChildren?: boolean;
  }): Promise<SessionMeta[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.sessionsDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const filterResolved = options?.workspacePath
      ? path.resolve(options.workspacePath)
      : undefined;
    const filterReal = filterResolved
      ? await tryRealpath(filterResolved)
      : null;

    const results: SessionMeta[] = [];
    for (const entry of entries) {
      if (!VALID_SESSION_ID_RE.test(entry)) continue;
      let meta: SessionMeta | null;
      try {
        meta = await this.getMeta(entry);
      } catch (err) {
        process.stderr.write(
          `[navis] Warning: skipping corrupt session metadata for "${entry}": ${(err as Error).message}\n`,
        );
        continue;
      }
      if (!meta) continue;
      if (!options?.includeChildren && meta.parentSessionId) {
        continue;
      }
      if (filterResolved) {
        const directMatch = path.resolve(meta.workspacePath) === filterResolved;
        if (!directMatch) {
          const metaReal = filterReal
            ? await tryRealpath(meta.workspacePath)
            : null;
          if (!metaReal || metaReal !== filterReal) {
            continue;
          }
        }
      }
      results.push(meta);
    }

    results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return results;
  }

  async listChildSessions(parentSessionId: string): Promise<SessionMeta[]> {
    const all = await this.listSessions({ includeChildren: true });
    return all.filter((m) => m.parentSessionId === parentSessionId);
  }

  async patchMeta(
    sessionId: string,
    patch: PatchSessionRequest,
  ): Promise<{
    meta: SessionMeta;
    modelChangedEvent?: SessionModelChangedEvent;
  }> {
    if (
      patch &&
      typeof patch === "object" &&
      "workspacePath" in (patch as Record<string, unknown>)
    ) {
      throw new NavisError(
        400,
        "IMMUTABLE_WORKSPACE_PATH",
        "workspacePath is immutable once a session is created",
      );
    }

    const parsed = PatchSessionRequestSchema.safeParse(patch);
    if (!parsed.success) {
      throw new NavisError(
        400,
        "INVALID_SESSION_PATCH",
        `Invalid session patch: ${parsed.error.message}`,
        parsed.error.flatten(),
      );
    }

    return this.withSessionLock(sessionId, async () => {
      const existing = await this.requireMeta(sessionId);
      const data = parsed.data;
      const now = new Date().toISOString();

      const nextMeta: SessionMeta = {
        ...existing,
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.providerId !== undefined ? { providerId: data.providerId } : {}),
        ...(data.model !== undefined ? { model: data.model } : {}),
        ...(data.autoApprove !== undefined
          ? { autoApprove: data.autoApprove }
          : {}),
        updatedAt: now,
      };

      const modelChanged =
        nextMeta.providerId !== existing.providerId ||
        nextMeta.model !== existing.model;

      // Append session.model_changed to session.jsonl BEFORE updating meta.json
      // so a log write failure never mutates metadata without a durable event.
      let modelChangedEvent: SessionModelChangedEvent | undefined;
      if (modelChanged) {
        modelChangedEvent = (await this.appendEventUnlocked(
          sessionId,
          "session.model_changed",
          {
            providerId: nextMeta.providerId,
            model: nextMeta.model,
            previousProviderId: existing.providerId,
            previousModel: existing.model,
          },
          { skipMetaTouch: true },
        )) as SessionModelChangedEvent;
        nextMeta.updatedAt = modelChangedEvent.ts;
      }

      await atomicWriteFile(
        this.metaPath(sessionId),
        `${JSON.stringify(nextMeta, null, 2)}\n`,
        SESSION_FILE_MODE,
      );

      return { meta: nextMeta, modelChangedEvent };
    });
  }

  private async readParentSessionIdBestEffort(
    entryId: string,
  ): Promise<string | undefined> {
    try {
      const meta = await this.getMeta(entryId);
      if (meta?.parentSessionId) {
        return meta.parentSessionId;
      }
      if (meta) {
        return undefined;
      }
    } catch {
      // Fall through to best-effort recovery from raw meta.json and session.jsonl
    }

    try {
      const rawMeta = await fs.readFile(this.metaPath(entryId), "utf8");
      try {
        const parsed = JSON.parse(rawMeta) as Record<string, unknown>;
        if (
          parsed &&
          typeof parsed === "object" &&
          typeof parsed.parentSessionId === "string" &&
          VALID_SESSION_ID_RE.test(parsed.parentSessionId)
        ) {
          return parsed.parentSessionId;
        }
      } catch {
        const match = PARENT_SESSION_ID_FALLBACK_RE.exec(rawMeta);
        if (match?.[1]) {
          return match[1];
        }
      }
    } catch {
      // meta.json missing or unreadable; inspect session.jsonl next
    }

    try {
      const rawLog = await fs.readFile(this.logPath(entryId), "utf8");
      const firstNonEmpty = rawLog
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.length > 0);
      if (firstNonEmpty) {
        try {
          const parsed = JSON.parse(firstNonEmpty) as {
            type?: unknown;
            payload?: Record<string, unknown>;
          };
          if (
            parsed?.type === "session.created" &&
            typeof parsed.payload?.parentSessionId === "string" &&
            VALID_SESSION_ID_RE.test(parsed.payload.parentSessionId)
          ) {
            return parsed.payload.parentSessionId;
          }
        } catch {
          const match = PARENT_SESSION_ID_FALLBACK_RE.exec(firstNonEmpty);
          if (match?.[1]) {
            return match[1];
          }
        }
      }
    } catch {
      // session.jsonl missing or unreadable
    }

    return undefined;
  }

  async deleteSession(sessionId: string): Promise<string[]> {
    this.assertValidSessionId(sessionId);
    return this.withSessionLock(sessionId, async () => {
      try {
        await this.requireMeta(sessionId);
      } catch (err) {
        // Allow deleting a corrupt session directory even when meta.json is unparseable or missing
        try {
          await fs.access(this.sessionDir(sessionId));
        } catch {
          if (err instanceof NavisError) throw err;
          throw new NavisError(
            404,
            "SESSION_NOT_FOUND",
            `Session "${sessionId}" not found`,
          );
        }
      }

      // Scan sessionsDir directly (instead of listSessions) so descendant sessions
      // with corrupt or missing meta.json are still discovered and cleaned up.
      const parentById = new Map<string, string>();
      try {
        const entries = await fs.readdir(this.sessionsDir);
        for (const entry of entries) {
          if (entry === sessionId || !VALID_SESSION_ID_RE.test(entry)) {
            continue;
          }
          const parentId = await this.readParentSessionIdBestEffort(entry);
          if (parentId) {
            parentById.set(entry, parentId);
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
      }

      const toDelete = new Set<string>([sessionId]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const [id, parentId] of parentById.entries()) {
          if (toDelete.has(parentId) && !toDelete.has(id)) {
            toDelete.add(id);
            changed = true;
          }
        }
      }

      const deletedIds = [...toDelete];
      for (const id of deletedIds) {
        if (id === sessionId) {
          await fs.rm(this.sessionDir(id), { recursive: true, force: true });
          this.seqCache.delete(id);
          this.dirtyTrailingLogs.delete(id);
        } else {
          await this.withSessionLock(id, async () => {
            await fs.rm(this.sessionDir(id), { recursive: true, force: true });
            this.seqCache.delete(id);
            this.dirtyTrailingLogs.delete(id);
          });
        }
      }
      return deletedIds;
    });
  }

  private parseEventLog(
    sessionId: string,
    raw: string,
    afterSeq?: number,
  ): {
    events: DurableSessionEvent[];
    validRawLines: string[];
    maxSeq: number;
    needsTrailingRepair: boolean;
  } {
    const rawLines = raw.split("\n");
    const nonEmptyLines: Array<{ lineNum: number; text: string }> = [];
    for (let i = 0; i < rawLines.length; i++) {
      const trimmed = rawLines[i]!.trim();
      if (trimmed.length > 0) {
        nonEmptyLines.push({ lineNum: i + 1, text: trimmed });
      }
    }

    const events: DurableSessionEvent[] = [];
    const validRawLines: string[] = [];
    let maxSeq = 0;
    let malformedTrailing = false;

    for (let idx = 0; idx < nonEmptyLines.length; idx++) {
      const { lineNum, text } = nonEmptyLines[idx]!;
      const isLastLine = idx === nonEmptyLines.length - 1;
      try {
        const parsed = DurableSessionEventSchema.parse(JSON.parse(text));
        validRawLines.push(text);
        if (parsed.seq > maxSeq) {
          maxSeq = parsed.seq;
        }
        if (afterSeq === undefined || parsed.seq > afterSeq) {
          events.push(parsed);
        }
      } catch (err) {
        if (isLastLine) {
          malformedTrailing = true;
          process.stderr.write(
            `[navis] Warning: ignoring truncated/malformed trailing JSONL line ${lineNum} in session "${sessionId}": ${(err as Error).message}\n`,
          );
          break;
        }
        throw new NavisError(
          500,
          "SESSION_LOG_CORRUPT",
          `Corrupt JSONL event at line ${lineNum} in session "${sessionId}": ${err instanceof Error ? err.message : String(err)}`,
          { sessionId, line: lineNum },
        );
      }
    }

    const missingTrailingNewline = raw.length > 0 && !raw.endsWith("\n");
    return {
      events,
      validRawLines,
      maxSeq,
      needsTrailingRepair: malformedTrailing || missingTrailingNewline,
    };
  }

  async readEvents(
    sessionId: string,
    afterSeq?: number,
  ): Promise<DurableSessionEvent[]> {
    this.assertValidSessionId(sessionId);
    return this.withSessionLock(sessionId, async () => {
      let raw: string;
      try {
        raw = await fs.readFile(this.logPath(sessionId), "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          // Verify session exists
          await this.requireMeta(sessionId);
          return [];
        }
        throw err;
      }

      const { events, maxSeq, needsTrailingRepair } = this.parseEventLog(
        sessionId,
        raw,
        afterSeq,
      );

      if (needsTrailingRepair) {
        this.dirtyTrailingLogs.add(sessionId);
      }

      const cached = this.seqCache.get(sessionId) ?? 0;
      if (maxSeq > cached) {
        this.seqCache.set(sessionId, maxSeq);
      }

      return events;
    });
  }

  private async getLastSeqUnlocked(sessionId: string): Promise<number> {
    const needsRepair = this.dirtyTrailingLogs.has(sessionId);
    const cached = this.seqCache.get(sessionId);
    if (cached !== undefined && !needsRepair) {
      return cached;
    }

    let raw: string;
    try {
      raw = await fs.readFile(this.logPath(sessionId), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        await this.requireMeta(sessionId);
        this.seqCache.set(sessionId, 0);
        this.dirtyTrailingLogs.delete(sessionId);
        return 0;
      }
      throw err;
    }

    const { validRawLines, maxSeq, needsTrailingRepair } = this.parseEventLog(
      sessionId,
      raw,
    );

    // Repair truncated trailing fragment / missing final newline before appending new events
    // so subsequent appends do not glue onto a partial line or strand a corrupt line mid-file.
    if (needsTrailingRepair) {
      const cleanedContent =
        validRawLines.length > 0 ? `${validRawLines.join("\n")}\n` : "";
      await atomicWriteFile(this.logPath(sessionId), cleanedContent);
    }
    this.dirtyTrailingLogs.delete(sessionId);
    this.seqCache.set(sessionId, maxSeq);
    return maxSeq;
  }

  private async appendEventUnlocked<T extends SessionEventType>(
    sessionId: string,
    type: T,
    payload: SessionEventPayloadMap[T],
    options?: { skipMetaTouch?: boolean },
  ): Promise<DurableSessionEvent> {
    const lastSeq = await this.getLastSeqUnlocked(sessionId);
    const seq = lastSeq + 1;
    const ts = new Date().toISOString();

    const event = DurableSessionEventSchema.parse({
      seq,
      ts,
      type,
      payload,
    });

    const logFile = this.logPath(sessionId);
    await fs.appendFile(logFile, `${JSON.stringify(event)}\n`, {
      encoding: "utf8",
      mode: SESSION_FILE_MODE,
    });
    if (lastSeq === 0) {
      await fs.chmod(logFile, SESSION_FILE_MODE).catch(() => undefined);
    }
    this.seqCache.set(sessionId, seq);

    // Update meta.updatedAt without rewriting on invalid/missing meta
    if (!options?.skipMetaTouch) {
      const meta = await this.getMeta(sessionId);
      if (meta) {
        meta.updatedAt = ts;
        await atomicWriteFile(
          this.metaPath(sessionId),
          `${JSON.stringify(meta, null, 2)}\n`,
          SESSION_FILE_MODE,
        );
      }
    }

    return event;
  }

  async appendEvent<T extends SessionEventType>(
    sessionId: string,
    type: T,
    payload: SessionEventPayloadMap[T],
  ): Promise<DurableSessionEvent> {
    this.assertValidSessionId(sessionId);
    return this.withSessionLock(sessionId, () =>
      this.appendEventUnlocked(sessionId, type, payload),
    );
  }
}
