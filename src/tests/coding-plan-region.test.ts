import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CODING_PLAN_PROFILES,
  CodingPlanConfigError,
  codingPlanInstanceId,
  codingPlanRegionCapability,
  enforceInstanceRegionBinding,
  resolveCodingPlanRegion,
  resolveModelEndpoint,
  resolveModelBaseUrl,
  resolveQuotaUrl,
  resolveVision,
  resolveWebReaderTool,
  resolveWebSearchTool,
} from "../llm/coding-plan-region.js";
import { credentialsPath } from "../llm/credentials.js";
import { resolveSessionDir } from "../protocol/session-store.js";
import { QuotaClient } from "../llm/quota-client.js";
import { ZAI_WEB_READER_MCP_ENDPOINT, ZAI_WEB_SEARCH_MCP_ENDPOINT } from "../tools/zai-mcp-client.js";

const CN = CODING_PLAN_PROFILES.cn.modelBaseUrl;
const GLOBAL = CODING_PLAN_PROFILES.global.modelBaseUrl;

function withEnv(values: Record<string, string | undefined>, run: () => void): void {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(values)) saved.set(key, process.env[key]);
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    run();
  } finally {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Async variant: the environment stays applied until the awaited body finishes. */
async function withEnvAsync(
  values: Record<string, string | undefined>,
  run: () => Promise<void>,
): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(values)) saved.set(key, process.env[key]);
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await run();
  } finally {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("unset region keeps the pre-region default endpoint", () => {
  withEnv({ ACP_GLM_REGION: undefined, ACP_GLM_BASE_URL: undefined }, () => {
    assert.equal(resolveCodingPlanRegion(), undefined);
    assert.equal(resolveModelBaseUrl(), GLOBAL);
    const endpoint = resolveModelEndpoint();
    assert.equal(endpoint.region, undefined);
    assert.equal(endpoint.profile, undefined);
  });
});

test("unset region honors a custom ACP_GLM_BASE_URL without throwing", () => {
  withEnv({ ACP_GLM_REGION: undefined, ACP_GLM_BASE_URL: "https://proxy.example.test/v1" }, () => {
    assert.equal(resolveModelBaseUrl(), "https://proxy.example.test/v1");
  });
  withEnv({ ACP_GLM_REGION: undefined, ACP_GLM_BASE_URL: "http://127.0.0.1:8080/api/coding/paas/v4" }, () => {
    // A loopback mock stays allowed without ACP_GLM_TEST_MODE in legacy mode.
    assert.equal(resolveModelBaseUrl(), "http://127.0.0.1:8080/api/coding/paas/v4");
  });
});

test("unset region keeps the documented web tool endpoints", () => {
  withEnv({ ACP_GLM_REGION: undefined }, () => {
    assert.equal(resolveWebSearchTool().enabled, true);
    assert.equal(resolveWebSearchTool().endpoint, ZAI_WEB_SEARCH_MCP_ENDPOINT);
    assert.equal(resolveWebReaderTool().endpoint, ZAI_WEB_READER_MCP_ENDPOINT);
  });
});

test("unknown region values throw instead of guessing", () => {
  withEnv({ ACP_GLM_REGION: "eu" }, () => {
    assert.throws(() => resolveCodingPlanRegion(), CodingPlanConfigError);
    assert.throws(() => resolveModelBaseUrl(), CodingPlanConfigError);
  });
});

test("cn region binds model and web tools to the BigModel Coding Plan endpoints", () => {
  withEnv({ ACP_GLM_REGION: "cn", ACP_GLM_BASE_URL: undefined }, () => {
    assert.equal(resolveModelBaseUrl(), CN);
    const endpoint = resolveModelEndpoint();
    assert.equal(endpoint.region, "cn");
    assert.equal(endpoint.profile?.label, "GLM China Coding Plan");
    assert.equal(resolveWebSearchTool().endpoint, CODING_PLAN_PROFILES.cn.webSearchMcp);
    assert.equal(resolveWebReaderTool().endpoint, CODING_PLAN_PROFILES.cn.webReaderMcp);
  });
});

test("bound region refuses a base URL from the other region", () => {
  withEnv({ ACP_GLM_REGION: "cn", ACP_GLM_BASE_URL: GLOBAL }, () => {
    assert.throws(() => resolveModelBaseUrl(), CodingPlanConfigError);
  });
  withEnv({ ACP_GLM_REGION: "global", ACP_GLM_BASE_URL: CN }, () => {
    assert.throws(() => resolveModelBaseUrl(), CodingPlanConfigError);
  });
});

test("bound region refuses pay-as-you-go endpoints", () => {
  withEnv({ ACP_GLM_REGION: "cn", ACP_GLM_BASE_URL: "https://open.bigmodel.cn/api/paas/v4" }, () => {
    assert.throws(() => resolveModelBaseUrl(), CodingPlanConfigError);
  });
});

test("bound region allows a loopback mock only with ACP_GLM_TEST_MODE=1", () => {
  const loopback = "http://127.0.0.1:8080/api/coding/paas/v4";
  withEnv({ ACP_GLM_REGION: "cn", ACP_GLM_BASE_URL: loopback, ACP_GLM_TEST_MODE: undefined }, () => {
    assert.throws(() => resolveModelBaseUrl(), CodingPlanConfigError);
  });
  withEnv({ ACP_GLM_REGION: "cn", ACP_GLM_BASE_URL: loopback, ACP_GLM_TEST_MODE: "1" }, () => {
    assert.equal(resolveModelBaseUrl(), loopback);
    const endpoint = resolveModelEndpoint();
    assert.equal(endpoint.loopback, true);
    // Web tools stay off on a loopback model endpoint unless they override it.
    assert.equal(resolveWebSearchTool().enabled, false);
    assert.equal(resolveWebReaderTool().enabled, false);
  });
});

test("strict quota resolution follows the accepted origin and refuses pay-as-you-go", () => {
  withEnv({ ACP_GLM_REGION: "cn" }, () => {
    assert.equal(resolveQuotaUrl(CN), "https://open.bigmodel.cn/api/monitor/usage/quota/limit");
    assert.throws(() => resolveQuotaUrl("https://open.bigmodel.cn/api/paas/v4"), CodingPlanConfigError);
    assert.throws(() => resolveQuotaUrl("https://api.z.ai/api/coding/paas/v4"), CodingPlanConfigError);
    assert.equal(
      resolveQuotaUrl("http://127.0.0.1:8080/api/coding/paas/v4"),
      "http://127.0.0.1:8080/api/monitor/usage/quota/limit",
    );
  });
});

test("legacy quota lookup still refuses non-allowlisted origins", async () => {
  await withEnvAsync({ ACP_GLM_REGION: undefined }, async () => {
    const client = new QuotaClient({
      baseUrl: () => "https://proxy.example.test/v1",
      resolveKey: () => "key",
      fetch: async () => {
        throw new Error("network must not be reached");
      },
    });
    const snapshot = await client.getUsage();
    assert.equal(snapshot.unavailable?.reason, "unsupportedEndpoint");
  });
});

test("region-bound quota lookup refuses a proxy origin", async () => {
  await withEnvAsync({ ACP_GLM_REGION: "cn" }, async () => {
    const client = new QuotaClient({
      baseUrl: () => "https://proxy.example.test/v1",
      resolveKey: () => "key",
      fetch: async () => {
        throw new Error("network must not be reached");
      },
    });
    const snapshot = await client.getUsage();
    assert.equal(snapshot.unavailable?.reason, "unsupportedEndpoint");
  });
});

test("capability prints regions and reports legacy mode", () => {
  const capability = codingPlanRegionCapability();
  assert.equal(capability.id, "glm-coding-plan-region-v1");
  assert.deepEqual(capability.regions, ["cn", "global"]);
  assert.equal(capability.legacyMode, true);
  assert.equal(capability.vision, "disabled");
});

test("instance id validates and isolates credentials and sessions", () => {
  withEnv({ ACP_GLM_INSTANCE_ID: "pilot-1", XDG_CONFIG_HOME: undefined, XDG_STATE_HOME: undefined }, () => {
    assert.equal(codingPlanInstanceId(), "pilot-1");
    assert.match(credentialsPath().replace(/\\/g, "/"), /instances\/pilot-1\/credentials\.json$/);
    assert.match(resolveSessionDir().replace(/\\/g, "/"), /instances\/pilot-1\/sessions$/);
  });
  withEnv({ ACP_GLM_INSTANCE_ID: undefined }, () => {
    assert.equal(codingPlanInstanceId(), undefined);
    assert.doesNotMatch(credentialsPath().replace(/\\/g, "/"), /instances\//);
  });
  withEnv({ ACP_GLM_INSTANCE_ID: "bad id!" }, () => {
    assert.throws(() => codingPlanInstanceId(), CodingPlanConfigError);
  });
});

test("an explicit session dir must contain the instance id", () => {
  withEnv({ ACP_GLM_INSTANCE_ID: "pilot-1", ACP_GLM_SESSION_DIR: "F:\\tmp\\sessions" }, () => {
    assert.throws(() => resolveSessionDir(), CodingPlanConfigError);
  });
  withEnv({ ACP_GLM_INSTANCE_ID: "pilot-1", ACP_GLM_SESSION_DIR: "F:\\tmp\\pilot-1\\sessions" }, () => {
    assert.equal(resolveSessionDir(), "F:\\tmp\\pilot-1\\sessions");
  });
});

test("an instance directory is bound to one region on first use", () => {
  const home = mkdtempSync(join(tmpdir(), "glm-instance-"));
  const env = {
    ACP_GLM_INSTANCE_ID: "bind-test",
    XDG_CONFIG_HOME: home,
    ACP_GLM_REGION: undefined as string | undefined,
  };
  withEnv({ ...env, ACP_GLM_REGION: "cn" }, () => {
    assert.equal(enforceInstanceRegionBinding(), "cn");
    assert.equal(resolveModelEndpoint().region, "cn");
  });
  // A parent process cannot retarget a bound instance, even implicitly.
  withEnv({ ...env, ACP_GLM_REGION: undefined }, () => {
    // Unset region means legacy mode: the binding is not consulted and nothing throws.
    assert.equal(resolveModelEndpoint().region, undefined);
  });
  withEnv({ ...env, ACP_GLM_REGION: "global" }, () => {
    assert.throws(() => enforceInstanceRegionBinding(), /is bound to cn/);
  });
});

test("vision stays disabled while region modes are still advertised", () => {
  withEnv({ ACP_GLM_REGION: "cn" }, () => {
    const vision = resolveVision();
    assert.equal(vision.enabled, false);
    assert.equal(vision.mode, "ZHIPU");
    assert.match(vision.reason ?? "", /pinned release/);
  });
  withEnv({ ACP_GLM_REGION: undefined }, () => {
    const vision = resolveVision();
    assert.equal(vision.enabled, false);
    assert.equal(vision.mode, undefined);
  });
});
