import assert from "node:assert/strict";
import test from "node:test";
import {
  CODING_PLAN_PROFILES,
  CodingPlanConfigError,
  codingPlanRegionCapability,
  resolveCodingPlanRegion,
  resolveModelEndpoint,
  resolveModelBaseUrl,
  resolveQuotaUrl,
  resolveWebReaderTool,
  resolveWebSearchTool,
} from "../llm/coding-plan-region.js";
import { QuotaClient } from "../llm/quota-client.js";
import { ZAI_WEB_READER_MCP_ENDPOINT, ZAI_WEB_SEARCH_MCP_ENDPOINT, ZaiMcpClient } from "../tools/zai-mcp-client.js";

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
    // Restore what the caller had before this helper ran; restoring `values`
    // would leak the test's settings into later tests.
    for (const [key, value] of saved) {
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
    // Restore what the caller had before this helper ran; restoring `values`
    // would leak the test's settings into later tests.
    for (const [key, value] of saved) {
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
});

test("loopback MCP overrides are refused while the model endpoint is production", () => {
  withEnv(
    { ACP_GLM_REGION: "cn", ACP_GLM_WEB_SEARCH_MCP_ENDPOINT: "http://127.0.0.1:8080/mcp" },
    () => {
      assert.throws(() => resolveWebSearchTool(), CodingPlanConfigError);
    },
  );
  withEnv(
    { ACP_GLM_REGION: "global", ACP_GLM_WEB_READER_MCP_ENDPOINT: "http://localhost:8080/mcp" },
    () => {
      assert.throws(() => resolveWebReaderTool(), CodingPlanConfigError);
    },
  );
});

test("region-bound web tools carry a refuse-redirects policy; legacy does not", () => {
  withEnv({ ACP_GLM_REGION: "cn" }, () => {
    assert.equal(resolveWebSearchTool().redirectPolicy, "error");
    assert.equal(resolveWebReaderTool().redirectPolicy, "error");
  });
  withEnv({ ACP_GLM_REGION: undefined }, () => {
    assert.equal(resolveWebSearchTool().redirectPolicy, undefined);
    assert.equal(resolveWebReaderTool().redirectPolicy, undefined);
  });
});

test("the region-bound redirect policy reaches the wire on every MCP request", async () => {
  await withEnvAsync({ ACP_GLM_REGION: "cn" }, async () => {
    const seen: Array<RequestInit | undefined> = [];
    const client = new ZaiMcpClient((async (_input: unknown, init?: RequestInit) => {
      seen.push(init);
      throw new Error("stop-after-first-request");
    }));
    const webSearch = resolveWebSearchTool();
    await assert.rejects(
      client.callTool({
        endpoint: webSearch.endpoint!,
        toolName: "webSearchPrime",
        arguments: { query: "q" },
        apiKey: "test-key",
        redirectPolicy: webSearch.redirectPolicy,
      }),
      /stop-after-first-request/,
    );
    assert.equal(seen[0]?.redirect, "error");
  });
});

test("legacy web tools keep the pre-region redirect behavior on the wire", async () => {
  await withEnvAsync({ ACP_GLM_REGION: undefined }, async () => {
    const seen: Array<RequestInit | undefined> = [];
    const client = new ZaiMcpClient((async (_input: unknown, init?: RequestInit) => {
      seen.push(init);
      throw new Error("stop-after-first-request");
    }));
    const webSearch = resolveWebSearchTool();
    await assert.rejects(
      client.callTool({
        endpoint: webSearch.endpoint!,
        toolName: "webSearchPrime",
        arguments: { query: "q" },
        apiKey: "test-key",
        redirectPolicy: webSearch.redirectPolicy,
      }),
      /stop-after-first-request/,
    );
    assert.equal(seen[0]?.redirect, undefined);
  });
});

test("the environment is restored after each helper scope", () => {
  const probe = "ACP_GLM_REGION";
  const before = process.env[probe];
  withEnv({ [probe]: "cn" }, () => {
    assert.equal(process.env[probe], "cn");
  });
  assert.equal(process.env[probe], before);
});
