/**
 * GLM Coding Plan regions.
 *
 * Official endpoints, verified 2026-12-08. Do not substitute hosts.
 * China: https://docs.bigmodel.cn/cn/coding-plan/quick-start
 *        https://docs.bigmodel.cn/cn/coding-plan/mcp/search-mcp-server
 *        https://docs.bigmodel.cn/cn/coding-plan/mcp/reader-mcp-server
 *        Vision mode on that page is Z_AI_MODE=ZHIPU.
 * International: https://docs.z.ai/devpack/quick-start
 *        https://docs.z.ai/devpack/mcp/search-mcp-server
 *        https://docs.z.ai/devpack/mcp/reader-mcp-server
 *        Vision mode on that page is Z_AI_MODE=ZAI.
 *
 * Behavior is opt-in: when ACP_GLM_REGION is unset every code path keeps the
 * pre-region behavior. When it is set, pay-as-you-go paths such as
 * /api/paas/v4 are refused, there is no fallback from one region to the
 * other, and no fallback onto a metered endpoint.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type CodingPlanRegionId = "cn" | "global";

export interface CodingPlanProfile {
  readonly id: CodingPlanRegionId;
  readonly label: string;
  readonly modelBaseUrl: string;
  readonly webSearchMcp: string;
  readonly webReaderMcp: string;
  /** Official platform switch for the region. China is ZHIPU; Z.ai is ZAI. */
  readonly visionMode: VisionPlatformMode;
}

export const CODING_PLAN_PROFILES = {
  cn: {
    id: "cn",
    label: "GLM China Coding Plan",
    modelBaseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
    webSearchMcp: "https://open.bigmodel.cn/api/mcp/web_search_prime/mcp",
    webReaderMcp: "https://open.bigmodel.cn/api/mcp/web_reader/mcp",
    visionMode: "ZHIPU",
  },
  global: {
    id: "global",
    label: "GLM Z.ai Coding Plan",
    modelBaseUrl: "https://api.z.ai/api/coding/paas/v4",
    webSearchMcp: "https://api.z.ai/api/mcp/web_search_prime/mcp",
    webReaderMcp: "https://api.z.ai/api/mcp/web_reader/mcp",
    visionMode: "ZAI",
  },
} as const satisfies Record<CodingPlanRegionId, CodingPlanProfile>;

const PAY_AS_YOU_GO = /^\/api\/paas\/v4(?:\/|$)/;
const INSTANCE_ID = /^[A-Za-z0-9._-]{1,64}$/;
export const CODING_PLAN_REGION_CAPABILITY = "glm-coding-plan-region-v1";

export class CodingPlanConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodingPlanConfigError";
  }
}

export interface ResolvedModelEndpoint {
  /** Undefined in legacy mode: ACP_GLM_REGION is unset and behavior is unchanged. */
  readonly region: CodingPlanRegionId | undefined;
  readonly profile: CodingPlanProfile | undefined;
  readonly href: string;
  readonly loopback: boolean;
}

export interface WebToolResolution {
  readonly enabled: boolean;
  readonly endpoint?: string;
  readonly reason?: string;
  /**
   * Set only while a region is bound: the MCP client must refuse redirects
   * instead of following them, so search/reader traffic cannot leave the
   * selected region after the endpoint check. Legacy mode stays undefined.
   */
  readonly redirectPolicy?: "error";
}

export type VisionPlatformMode = "ZHIPU" | "ZAI";

export interface VisionResolution {
  readonly enabled: boolean;
  readonly mode?: VisionPlatformMode;
  readonly reason?: string;
}

/** Vision MCP stays off. @z_ai/mcp-server has no verified pinned release. */
export function resolveVision(env?: NodeJS.ProcessEnv): VisionResolution {
  let mode: VisionPlatformMode | undefined;
  try {
    const region = resolveCodingPlanRegion(envOf(env));
    mode = region ? CODING_PLAN_PROFILES[region].visionMode : undefined;
  } catch {
    mode = undefined;
  }
  return {
    enabled: false,
    ...(mode ? { mode } : {}),
    reason:
      "Vision MCP stays off. @z_ai/mcp-server has no verified pinned release, so the agent does not run a floating npx package. Model, quota, web search, and web reader are unchanged.",
  };
}

function envOf(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  return env ?? process.env;
}

export function trimEnvValue(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

export function parseCodingPlanRegion(value: string | undefined): CodingPlanRegionId | undefined {
  const raw = value?.trim().toLowerCase();
  if (!raw) return undefined;
  if (raw === "global" || raw === "zai" || raw === "z.ai") return "global";
  if (raw === "cn" || raw === "china" || raw === "zhipu" || raw === "bigmodel") return "cn";
  throw new CodingPlanConfigError(
    "ACP_GLM_REGION must be cn or global. Unknown regions stay disabled.",
  );
}

export function resolveCodingPlanRegion(env?: NodeJS.ProcessEnv): CodingPlanRegionId | undefined {
  return parseCodingPlanRegion(envOf(env)["ACP_GLM_REGION"]);
}

export function codingPlanProfile(region: CodingPlanRegionId): CodingPlanProfile {
  return CODING_PLAN_PROFILES[region];
}

function configHome(env: NodeJS.ProcessEnv): string {
  const xdg = trimEnvValue(env["XDG_CONFIG_HOME"]);
  return xdg && xdg.length > 0 ? xdg : join(homedir(), ".config");
}

export function codingPlanInstanceId(env?: NodeJS.ProcessEnv): string | undefined {
  const raw = trimEnvValue(envOf(env)["ACP_GLM_INSTANCE_ID"]);
  if (!raw) return undefined;
  // "." and ".." pass the charset check but collapse out of the instance
  // directory in join(), pointing credentials and sessions at the default
  // instance's files. Reject them before any path is built.
  if (raw === "." || raw === ".." || !INSTANCE_ID.test(raw)) {
    throw new CodingPlanConfigError(
      "ACP_GLM_INSTANCE_ID must be 1-64 letters, numbers, dots, underscores, or hyphens, and must not be . or ..",
    );
  }
  return raw;
}

export function instanceRegionPath(env?: NodeJS.ProcessEnv): string | undefined {
  const source = envOf(env);
  const instance = codingPlanInstanceId(source);
  return instance
    ? join(configHome(source), "glm-acp-agent", "instances", instance, "region")
    : undefined;
}

/**
 * An instance directory is bound to one region on first use. A later
 * ACP_GLM_REGION, including one inherited from a parent process, cannot
 * retarget that key. No-op without ACP_GLM_INSTANCE_ID.
 */
export function enforceInstanceRegionBinding(
  env?: NodeJS.ProcessEnv,
): CodingPlanRegionId | undefined {
  const source = envOf(env);
  const region = resolveCodingPlanRegion(source);
  if (!region) return region;
  const path = instanceRegionPath(source);
  if (!path) return region;
  mkdirSync(dirname(path), { recursive: true });
  let stored: string | undefined;
  try {
    stored = readFileSync(path, "utf8").trim();
  } catch {
    stored = undefined;
  }
  if (!stored) {
    try {
      writeFileSync(path, `${region}\n`, { flag: "wx" });
      return region;
    } catch {
      stored = readFileSync(path, "utf8").trim();
    }
  }
  if (stored !== region) {
    throw new CodingPlanConfigError(
      `Instance ${codingPlanInstanceId(source)} is bound to ${stored}. ACP_GLM_REGION=${region} is refused, including a value inherited from a parent process.`,
    );
  }
  return region;
}

function parseUrl(value: string, label: string): URL {
  const probe = value.toLowerCase();
  if (/[\s\\@]/.test(value) || probe.includes("%00") || probe.includes("%0a") || probe.includes("%0d")) {
    throw new CodingPlanConfigError(`${label} contains a hostname or credential bypass.`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CodingPlanConfigError(`${label} is not a valid URL.`);
  }
  if (url.username || url.password) {
    throw new CodingPlanConfigError(`${label} must not embed credentials.`);
  }
  if (url.hostname.endsWith(".") || url.hostname.includes("%")) {
    throw new CodingPlanConfigError(`${label} uses a hostname that can bypass the region check.`);
  }
  return url;
}

export function isLoopbackUrl(url: URL): boolean {
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]" || url.hostname === "::1")
  );
}

export function isPayAsYouGoUrl(url: URL): boolean {
  return PAY_AS_YOU_GO.test(url.pathname);
}

function withoutSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function assertNotPayAsYouGo(url: URL, label: string): void {
  if (isPayAsYouGoUrl(url)) {
    throw new CodingPlanConfigError(
      `${label} is a pay-as-you-go endpoint. Coding Plan does not call it and does not fall back to it.`,
    );
  }
}

/**
 * Model calls. When ACP_GLM_REGION is unset the pre-region behavior applies:
 * ACP_GLM_BASE_URL is honored as-is, and the default stays on the Z.ai
 * Coding Plan endpoint. When a region is set, an explicit ACP_GLM_BASE_URL
 * must be that region's Coding Plan URL or a loopback mock.
 */
export function resolveModelEndpoint(env?: NodeJS.ProcessEnv): ResolvedModelEndpoint {
  const source = envOf(env);
  const region = enforceInstanceRegionBinding(source);
  const override = trimEnvValue(source["ACP_GLM_BASE_URL"]);
  if (!region) {
    return {
      region: undefined,
      profile: undefined,
      href: override ?? CODING_PLAN_PROFILES.global.modelBaseUrl,
      loopback: false,
    };
  }
  const profile = codingPlanProfile(region);
  if (!override) {
    return { region, profile, href: profile.modelBaseUrl, loopback: false };
  }
  const url = parseUrl(override, "ACP_GLM_BASE_URL");
  assertNotPayAsYouGo(url, "ACP_GLM_BASE_URL");
  if (isLoopbackUrl(url)) {
    if (trimEnvValue(source["ACP_GLM_TEST_MODE"]) !== "1") {
      throw new CodingPlanConfigError(
        "ACP_GLM_BASE_URL loopback is only allowed when ACP_GLM_TEST_MODE=1. A production key is not sent to a local mock.",
      );
    }
    return { region, profile, href: withoutSlash(url.href), loopback: true };
  }
  if (url.protocol !== "https:" || url.port) {
    throw new CodingPlanConfigError(
      "ACP_GLM_BASE_URL must be the selected Coding Plan HTTPS endpoint, or a loopback URL for a local mock.",
    );
  }
  const official = new URL(profile.modelBaseUrl);
  if (url.hostname !== official.hostname || withoutSlash(url.pathname) !== withoutSlash(official.pathname)) {
    throw new CodingPlanConfigError(
      `ACP_GLM_BASE_URL does not match the ${region} Coding Plan endpoint. The key is not sent to another region, and there is no automatic fallback.`,
    );
  }
  return { region, profile, href: profile.modelBaseUrl, loopback: false };
}

export function resolveModelBaseUrl(env?: NodeJS.ProcessEnv): string {
  return resolveModelEndpoint(env).href;
}

/**
 * Quota lookup for a bound region follows the already accepted model endpoint.
 * Only the selected region's origin is contacted; pay-as-you-go paths are
 * refused. Legacy mode (region unset) keeps the pre-region allowlist in
 * quota-client.
 */
export function resolveQuotaUrl(modelBaseUrl: string, env?: NodeJS.ProcessEnv): string {
  const url = parseUrl(modelBaseUrl, "Coding Plan model endpoint");
  assertNotPayAsYouGo(url, "Coding Plan model endpoint");
  if (isLoopbackUrl(url)) {
    return new URL("/api/monitor/usage/quota/limit", url.origin).href;
  }
  if (url.protocol !== "https:" || url.port) {
    throw new CodingPlanConfigError("Quota lookup requires the selected Coding Plan HTTPS origin.");
  }
  const region = resolveCodingPlanRegion(envOf(env));
  const profile = region ? codingPlanProfile(region) : undefined;
  if (!profile || new URL(profile.modelBaseUrl).hostname !== url.hostname) {
    throw new CodingPlanConfigError(
      "Quota lookup is refused for this host. Only the selected Coding Plan origin is allowed.",
    );
  }
  return new URL("/api/monitor/usage/quota/limit", url.origin).href;
}

function resolveWebTool(
  kind: "search" | "reader",
  legacyEndpoint: string,
  env?: NodeJS.ProcessEnv,
): WebToolResolution {
  const source = envOf(env);
  const model = resolveModelEndpoint(source);
  if (!model.region) {
    return { enabled: true, endpoint: legacyEndpoint };
  }
  if (trimEnvValue(source["ACP_GLM_DISABLE_WEB_TOOLS"]) === "1") {
    return { enabled: false, reason: "Web tools are disabled by ACP_GLM_DISABLE_WEB_TOOLS." };
  }
  const official = kind === "search" ? model.profile!.webSearchMcp : model.profile!.webReaderMcp;
  const overrideName = kind === "search"
    ? "ACP_GLM_WEB_SEARCH_MCP_ENDPOINT"
    : "ACP_GLM_WEB_READER_MCP_ENDPOINT";
  const override = trimEnvValue(source[overrideName]);
  if (model.loopback) {
    if (!override) {
      return {
        enabled: false,
        reason: "Web tools stay off while the model endpoint is a local mock, so the key is not sent to a public MCP host.",
      };
    }
    const url = parseUrl(override, overrideName);
    if (!isLoopbackUrl(url)) {
      throw new CodingPlanConfigError(
        `${overrideName} must be a loopback URL while ACP_GLM_BASE_URL is a local mock.`,
      );
    }
    return { enabled: true, endpoint: withoutSlash(url.href), redirectPolicy: "error" };
  }
  if (!override) return { enabled: true, endpoint: official, redirectPolicy: "error" };
  const url = parseUrl(override, overrideName);
  assertNotPayAsYouGo(url, overrideName);
  if (isLoopbackUrl(url)) {
    // The model endpoint above is a production host, so the resolved key is a
    // production key. A local override here would receive it; loopback web
    // tools are only allowed through the model-loopback branch, which already
    // enforces ACP_GLM_TEST_MODE=1 and keeps the production key unused.
    throw new CodingPlanConfigError(
      `${overrideName} loopback is only allowed while ACP_GLM_BASE_URL is a local mock with ACP_GLM_TEST_MODE=1. A production key is not sent to a local server.`,
    );
  }
  if (withoutSlash(url.href) !== withoutSlash(official)) {
    throw new CodingPlanConfigError(
      `${overrideName} must be the verified ${model.region} Coding Plan MCP endpoint. Cross-region tools are refused.`,
    );
  }
  return { enabled: true, endpoint: official, redirectPolicy: "error" };
}

export function resolveWebSearchTool(env?: NodeJS.ProcessEnv): WebToolResolution {
  return resolveWebTool("search", CODING_PLAN_PROFILES.global.webSearchMcp, env);
}

export function resolveWebReaderTool(env?: NodeJS.ProcessEnv): WebToolResolution {
  return resolveWebTool("reader", CODING_PLAN_PROFILES.global.webReaderMcp, env);
}

/**
 * Credentials resolved from sources the redactor cannot see (a saved
 * credentials.json key, for example) are registered here so they are masked
 * like the environment values. Nothing is copied into the environment.
 */
const registeredSecrets = new Set<string>();

export function registerSecret(secret: string | undefined): void {
  if (secret && secret.length > 0) registeredSecrets.add(secret);
}

/** Replace the live API key and bearer tokens before anything is written to stderr. */
export function redactSecrets(text: string, env?: NodeJS.ProcessEnv): string {
  const source = envOf(env);
  let out = text;
  for (const name of ["Z_AI_API_KEY", "Z_AI_ORGANIZATION_ID", "Z_AI_PROJECT_ID"]) {
    const secret = source[name];
    if (secret && secret.length > 0) out = out.split(secret).join("****");
  }
  for (const secret of registeredSecrets) {
    out = out.split(secret).join("****");
  }
  return out
    .replace(/Bearer\s+\S+/gi, "Bearer ****")
    .replace(/((?:api[_-]?key|access[_-]?token|secret)=)[^&\s]+/gi, "$1****");
}

export function codingPlanRegionCapability(): {
  readonly id: typeof CODING_PLAN_REGION_CAPABILITY;
  readonly regions: readonly CodingPlanRegionId[];
  readonly legacyMode: true;
  readonly vision: "disabled";
} {
  return {
    id: CODING_PLAN_REGION_CAPABILITY,
    regions: ["cn", "global"],
    legacyMode: true,
    vision: "disabled",
  };
}
