import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_NAVIS_CONFIG } from "@navis/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConfigStore,
  type ConfigRecoveryWarning,
} from "../../src/config/index.js";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("ConfigStore corrupt file quarantine and recovery (C-P0-4)", () => {
  let tmpHome: string;

  beforeEach(async () => {
    tmpHome = await makeTempDir("navis-config-recovery-");
  });

  afterEach(async () => {
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it("quarantines truncated/malformed config.json to config.json.corrupt.<ts>, preserves original bytes, degrades to defaults, and emits warning", async () => {
    const rawCorrupt = '{"providers": [{"id": "broken"';
    const configPath = path.join(tmpHome, "config.json");
    await fs.writeFile(configPath, rawCorrupt, "utf8");

    const observed: ConfigRecoveryWarning[] = [];
    const store = new ConfigStore(tmpHome, {
      onWarning: (w) => observed.push(w),
    });

    await expect(store.load()).resolves.toBeUndefined();
    expect(store.isLoaded()).toBe(true);
    expect(store.getConfig()).toEqual(DEFAULT_NAVIS_CONFIG);

    // Original corrupt config.json moved out of the way (not silently deleted/overwritten)
    await expect(fs.access(configPath)).rejects.toThrow();

    const warnings = store.getWarnings();
    expect(warnings).toHaveLength(1);
    expect(observed).toHaveLength(1);
    expect(warnings[0]?.code).toBe("CONFIG_CORRUPT_QUARANTINED");
    expect(warnings[0]?.filePath).toBe(configPath);
    expect(path.basename(warnings[0]!.backupPath)).toMatch(
      /^config\.json\.corrupt\.\d+/,
    );

    // Quarantined backup retains exact corrupt original bytes
    const backedUp = await fs.readFile(warnings[0]!.backupPath, "utf8");
    expect(backedUp).toBe(rawCorrupt);

    // Subsequent writes succeed cleanly without disturbing the quarantined backup
    await store.patchConfig({ defaultAutoApprove: true });
    expect(store.getConfig().defaultAutoApprove).toBe(true);
    expect(await fs.readFile(warnings[0]!.backupPath, "utf8")).toBe(rawCorrupt);
  });

  it("quarantines schema-invalid config.json (e.g. invalid URL or duplicate provider IDs) safely", async () => {
    const invalidSchemaJson = JSON.stringify({
      providers: [
        {
          id: "dup",
          name: "A",
          type: "openai-compat",
          baseUrl: "https://api.example.com/v1",
          apiKeySecret: "KEY_A",
          models: [],
        },
        {
          id: "dup",
          name: "B",
          type: "openai-compat",
          baseUrl: "https://api.example.com/v1",
          apiKeySecret: "KEY_B",
          models: [],
        },
      ],
    });
    await fs.writeFile(
      path.join(tmpHome, "config.json"),
      invalidSchemaJson,
      "utf8",
    );

    const store = new ConfigStore(tmpHome);
    await store.load();

    expect(store.getConfig()).toEqual(DEFAULT_NAVIS_CONFIG);
    const warnings = store.getWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("CONFIG_CORRUPT_QUARANTINED");
    expect(await fs.readFile(warnings[0]!.backupPath, "utf8")).toBe(
      invalidSchemaJson,
    );
  });

  it("quarantines malformed or non-object secrets.json with 0600 permissions preserved and degrades to empty secrets", async () => {
    const secretsPath = path.join(tmpHome, "secrets.json");

    // Case 1: non-object JSON array with loose 0644 permissions
    const arrayRaw = '["not","an","object"]\n';
    await fs.writeFile(secretsPath, arrayRaw, { encoding: "utf8", mode: 0o644 });
    await fs.chmod(secretsPath, 0o644);

    const onWarning = vi.fn();
    const store1 = new ConfigStore(tmpHome, { onWarning });
    await store1.load();

    expect(store1.getSecretKeys()).toEqual([]);
    expect(onWarning).toHaveBeenCalledTimes(1);
    const w1 = store1.getWarnings()[0]!;
    expect(w1.code).toBe("SECRETS_CORRUPT_QUARANTINED");
    expect(path.basename(w1.backupPath)).toMatch(/^secrets\.json\.corrupt\.\d+/);
    expect(await fs.readFile(w1.backupPath, "utf8")).toBe(arrayRaw);
    const stat1 = await fs.stat(w1.backupPath);
    expect(stat1.mode & 0o777).toBe(0o600);

    // Case 2: truncated JSON written again immediately -> creates second backup without clobbering first
    const truncatedRaw = '{"OPENAI_API_KEY": "sk-partial';
    await fs.writeFile(secretsPath, truncatedRaw, {
      encoding: "utf8",
      mode: 0o600,
    });

    const store2 = new ConfigStore(tmpHome);
    await store2.load();

    const w2 = store2.getWarnings()[0]!;
    expect(w2.code).toBe("SECRETS_CORRUPT_QUARANTINED");
    expect(w2.backupPath).not.toBe(w1.backupPath);
    expect(await fs.readFile(w1.backupPath, "utf8")).toBe(arrayRaw);
    expect(await fs.readFile(w2.backupPath, "utf8")).toBe(truncatedRaw);

    // Case 3: non-string secret value
    const nonStringRaw = '{"OPENAI_API_KEY": 12345}\n';
    await fs.writeFile(secretsPath, nonStringRaw, {
      encoding: "utf8",
      mode: 0o600,
    });
    const store3 = new ConfigStore(tmpHome);
    await store3.load();
    expect(store3.getSecretKeys()).toEqual([]);
    const w3 = store3.getWarnings()[0]!;
    expect(w3.code).toBe("SECRETS_CORRUPT_QUARANTINED");
    expect(await fs.readFile(w3.backupPath, "utf8")).toBe(nonStringRaw);
  });

  it("quarantines both corrupt config.json and corrupt secrets.json in a single load() and isolates faulty onWarning callbacks", async () => {
    await fs.writeFile(path.join(tmpHome, "config.json"), "{bad", "utf8");
    await fs.writeFile(path.join(tmpHome, "secrets.json"), "{bad", "utf8");

    const store = new ConfigStore(tmpHome, {
      onWarning: () => {
        throw new Error("observer boom");
      },
    });

    await expect(store.load()).resolves.toBeUndefined();
    expect(store.getWarnings().map((w) => w.code)).toEqual([
      "CONFIG_CORRUPT_QUARANTINED",
      "SECRETS_CORRUPT_QUARANTINED",
    ]);

    store.clearWarnings();
    expect(store.getWarnings()).toEqual([]);
  });

  it("rejects CR, LF, and NUL control characters in putSecret", async () => {
    const store = new ConfigStore(tmpHome);
    await store.load();

    for (const bad of ["val\nline2", "val\rline2", "val\0null"]) {
      await expect(store.putSecret("MY_API_KEY", bad)).rejects.toMatchObject({
        statusCode: 400,
        code: "INVALID_SECRET_VALUE",
      });
    }
    expect(store.getSecretKeys()).toEqual([]);
  });
});
