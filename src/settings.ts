import { isIP } from "node:net";
import { applicationSettings } from "@themelios/application";
import { customTimeDomainSchema } from "@themelios/core/time";
import { waveProgramSettings } from "./wave/collections/program.js";
import { standardPermissionSchema } from "@themelios/runtime/operations";
import { credentialSchema } from "@themelios/runtime/secrets";
import {
  combineSettings,
  defineSettings,
  settingMetadata,
  type SettingIssue,
  type SettingsValues,
} from "@themelios/runtime/settings";
import { defaultMaxJsonBytes, httpIdleTimeoutSecondsSchema } from "@themelios/transports";
import { z } from "zod";

const loopback = "127.0.0.1";
const listen = z.strictObject({
  host: z.string().min(1).default(loopback),
  port: z.int().min(0).max(65_535),
});
const permissions = z.array(standardPermissionSchema).min(1);
const timeZone = z
  .string()
  .min(1)
  .refine((value) => {
    try {
      return Boolean(new Intl.DateTimeFormat("en", { timeZone: value }));
    } catch {
      return false;
    }
  }, "Expected an IANA time zone");
const schema = z.strictObject({
  time: z
    .strictObject({
      timezone: timeZone.default("UTC"),
      domains: z
        .array(customTimeDomainSchema)
        .default([])
        .refine(
          (values) => new Set(values.map(({ id }) => id)).size === values.length,
          "Time domain IDs must be unique",
        ),
    })
    .prefault({}),
  transports: z
    .strictObject({
      maxJsonBytes: z.int().positive().default(defaultMaxJsonBytes),
      operations: z.array(z.string().min(1)).optional(),
      authTokens: z
        .record(z.string().min(1), z.strictObject({ secret: credentialSchema, permissions }))
        .default({}),
      http: z
        .strictObject({
          listen: listen.optional(),
          idleTimeoutSeconds: httpIdleTimeoutSecondsSchema,
          allowedHosts: z.array(z.string().min(1)).default(["localhost", loopback, "[::1]"]),
          allowedOrigins: z.array(z.url({ protocol: /^https?$/ })).default([]),
        })
        .prefault({}),
      grpc: z
        .strictObject({
          listen: listen.optional(),
          tls: z.strictObject({ key: credentialSchema, cert: credentialSchema }).optional(),
        })
        .prefault({}),
      mcp: z
        .strictObject({
          http: z.boolean().default(false),
          stdioPermissions: permissions.optional(),
        })
        .prefault({}),
    })
    .prefault({}),
});

const fields = {
  "/time/timezone": settingMetadata("settings", "/time/timezone", "next-call"),
  "/time/domains": settingMetadata("settings", "/time/domains", "restart"),
  "/transports/maxJsonBytes": settingMetadata("settings", "/transports/maxJsonBytes", "next-call", {
    unit: "bytes",
  }),
  "/transports/operations": settingMetadata("settings", "/transports/operations", "restart"),
  "/transports/authTokens/*": settingMetadata("settings", "/transports/authTokens/*", "reload"),
  "/transports/authTokens/*/secret": settingMetadata(
    "settings",
    "/transports/authTokens/*/secret",
    "reload",
    { format: "credential" },
  ),
  "/transports/http/listen": settingMetadata("settings", "/transports/http/listen", "restart"),
  "/transports/http/allowedHosts": settingMetadata(
    "settings",
    "/transports/http/allowedHosts",
    "reload",
  ),
  "/transports/http/allowedOrigins": settingMetadata(
    "settings",
    "/transports/http/allowedOrigins",
    "reload",
  ),
  "/transports/http/idleTimeoutSeconds": settingMetadata(
    "settings",
    "/transports/http/idleTimeoutSeconds",
    "restart",
    { unit: "seconds" },
  ),
  "/transports/grpc/listen": settingMetadata("settings", "/transports/grpc/listen", "restart"),
  "/transports/grpc/tls/key": settingMetadata("settings", "/transports/grpc/tls/key", "restart", {
    format: "credential",
  }),
  "/transports/grpc/tls/cert": settingMetadata("settings", "/transports/grpc/tls/cert", "restart", {
    format: "credential",
  }),
  "/transports/mcp/http": settingMetadata("settings", "/transports/mcp/http", "restart"),
  "/transports/mcp/stdioPermissions": settingMetadata(
    "settings",
    "/transports/mcp/stdioPermissions",
    "restart",
  ),
};

function isLoopback(host: string): boolean {
  const value = host.toLowerCase();
  return (
    ["localhost", "::1", "[::1]"].includes(value) || (isIP(value) === 4 && value.startsWith("127."))
  );
}

function listenerIssues({
  http,
  grpc,
  mcp,
  authTokens,
}: z.output<typeof schema>["transports"]): SettingIssue[] {
  const issues: SettingIssue[] = [];
  if (!Object.keys(authTokens).length) {
    for (const [protocol, address] of [
      ["http", http.listen],
      ["grpc", grpc.listen],
    ] as const) {
      if (address && !isLoopback(address.host)) {
        issues.push({
          path: `/transports/${protocol}/listen/host`,
          messageKey: "config.listener_requires_auth",
        });
      }
    }
  }
  if (mcp.http && !http.listen) {
    issues.push({ path: "/transports/mcp/http", messageKey: "config.mcp_requires_http" });
  }
  return issues;
}

const productSettings = defineSettings({
  schema,
  fields,
  validateEffective: ({ transports }) => listenerIssues(transports),
});
export const nousSettings = combineSettings(
  combineSettings(applicationSettings, productSettings),
  waveProgramSettings,
);
export type NousSettings = SettingsValues<typeof nousSettings>;
