import { z } from "zod";
import { SECRET_KEY_PATTERN } from "./constants.js";

export const MCP_SERVER_ID_PATTERN =
  /^(?!.*__)[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const HttpUrlSchema = z
  .string()
  .min(1)
  .refine(
    (value) => {
      if (/[\s\x00-\x1f\x7f]/.test(value)) {
        return false;
      }
      try {
        const parsed = new URL(value);
        return (
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          parsed.hostname.length > 0
        );
      } catch {
        return false;
      }
    },
    { message: "URL must be a valid http:// or https:// URL" },
  );

export const MCPServerIdSchema = z
  .string()
  .regex(
    MCP_SERVER_ID_PATTERN,
    "MCP server id must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ and must not contain consecutive underscores (__)",
  );

export const SecretKeySchema = z
  .string()
  .regex(
    SECRET_KEY_PATTERN,
    "Secret key must match ^[A-Za-z_][A-Za-z0-9_.-]{0,127}$",
  );

const NO_CONTROL_CRLF_NULL_RE = /[\r\n\0]/;

export const NonEmptyTrimmedStringSchema = z.string().trim().min(1);

export const SafeRecordKeySchema = z
  .string()
  .min(1)
  .refine((value) => !NO_CONTROL_CRLF_NULL_RE.test(value), {
    message:
      "Key must not contain CR (\\r), LF (\\n), or NUL (\\0) characters",
  });

export const SafeHeaderOrEnvValueSchema = z
  .string()
  .refine((value) => !NO_CONTROL_CRLF_NULL_RE.test(value), {
    message:
      "Value must not contain CR (\\r), LF (\\n), or NUL (\\0) characters",
  });

export const SafeSecretValueSchema = z
  .string()
  .min(1)
  .refine((value) => !NO_CONTROL_CRLF_NULL_RE.test(value), {
    message:
      "Secret value must not contain CR (\\r), LF (\\n), or NUL (\\0) characters",
  });

export const ProviderTypeSchema = z.enum(["openai-compat", "anthropic"]);
export type ProviderType = z.infer<typeof ProviderTypeSchema>;

export const ModelConfigSchema = z.object({
  id: NonEmptyTrimmedStringSchema,
  label: z.string().optional(),
  contextWindow: z.number().int().positive(),
});
export type ModelConfig = z.infer<typeof ModelConfigSchema>;

export const ProviderProfileSchema = z.object({
  id: NonEmptyTrimmedStringSchema,
  name: NonEmptyTrimmedStringSchema,
  type: ProviderTypeSchema,
  baseUrl: HttpUrlSchema,
  apiKeySecret: SecretKeySchema,
  models: z.array(ModelConfigSchema).superRefine((models, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < models.length; i++) {
      const id = models[i]!.id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate model id "${id}"`,
          path: [i, "id"],
        });
      } else {
        seen.add(id);
      }
    }
  }),
});
export type ProviderProfile = z.infer<typeof ProviderProfileSchema>;

export const ProvidersArraySchema = z
  .array(ProviderProfileSchema)
  .superRefine((providers, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < providers.length; i++) {
      const id = providers[i]!.id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate provider id "${id}"`,
          path: [i, "id"],
        });
      } else {
        seen.add(id);
      }
    }
  });

export const MCPStdioServerConfigSchema = z.object({
  id: MCPServerIdSchema,
  transport: z.literal("stdio"),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(SafeRecordKeySchema, SafeHeaderOrEnvValueSchema).optional(),
  enabled: z.boolean().default(true),
});
export type MCPStdioServerConfig = z.infer<typeof MCPStdioServerConfigSchema>;

export const MCPHttpServerConfigSchema = z.object({
  id: MCPServerIdSchema,
  transport: z.literal("http"),
  url: HttpUrlSchema,
  headers: z.record(SafeRecordKeySchema, SafeHeaderOrEnvValueSchema).optional(),
  enabled: z.boolean().default(true),
});
export type MCPHttpServerConfig = z.infer<typeof MCPHttpServerConfigSchema>;

export const MCPServerConfigSchema = z.discriminatedUnion("transport", [
  MCPStdioServerConfigSchema,
  MCPHttpServerConfigSchema,
]);
export type MCPServerConfig = z.infer<typeof MCPServerConfigSchema>;

export const MCPServersArraySchema = z
  .array(MCPServerConfigSchema)
  .superRefine((servers, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < servers.length; i++) {
      const id = servers[i]!.id;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate MCP server id "${id}"`,
          path: [i, "id"],
        });
      } else {
        seen.add(id);
      }
    }
  });

export const NavisConfigSchema = z.object({
  providers: ProvidersArraySchema.default([]),
  defaultProviderId: NonEmptyTrimmedStringSchema.optional(),
  defaultModelId: NonEmptyTrimmedStringSchema.optional(),
  mcpServers: MCPServersArraySchema.default([]),
  skillPaths: z.array(NonEmptyTrimmedStringSchema).default([]),
  disabledSkills: z.array(z.string()).default([]),
  defaultAutoApprove: z.boolean().default(false),
});
export type NavisConfig = z.infer<typeof NavisConfigSchema>;

export const DEFAULT_NAVIS_CONFIG: NavisConfig = {
  providers: [],
  mcpServers: [],
  skillPaths: [],
  disabledSkills: [],
  defaultAutoApprove: false,
};

export const SecretStatusSchema = z.object({
  key: z.string().min(1),
  configured: z.boolean(),
  last4: z.string().optional(),
});
export type SecretStatus = z.infer<typeof SecretStatusSchema>;

export const DaemonInfoSchema = z.object({
  pid: z.number().int().positive(),
  host: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535),
  token: z.string().min(1),
  startedAt: z.string().min(1),
  version: z.string().min(1),
});
export type DaemonInfo = z.infer<typeof DaemonInfoSchema>;
