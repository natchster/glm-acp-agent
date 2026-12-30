# GLM Coding Plan regions

`ACP_GLM_REGION` binds every Coding Plan surface — model calls, quota, web
search, web reader, and vision — to the documented endpoints of one region.
The behavior is opt-in: when the variable is unset, the agent keeps its
pre-region behavior (default Z.ai endpoints, custom `ACP_GLM_BASE_URL`
honored, quota origin allowlist, `HTTP_PROXY` respected).

Official endpoints, verified 2026-12-08:

| Surface | `cn` (BigModel) | `global` (Z.ai) |
| --- | --- | --- |
| Model (OpenAI-compatible) | `https://open.bigmodel.cn/api/coding/paas/v4` | `https://api.z.ai/api/coding/paas/v4` |
| Web search MCP | `https://open.bigmodel.cn/api/mcp/web_search_prime/mcp` | `https://api.z.ai/api/mcp/web_search_prime/mcp` |
| Web reader MCP | `https://open.bigmodel.cn/api/mcp/web_reader/mcp` | `https://api.z.ai/api/mcp/web_reader/mcp` |
| Vision mode | `Z_AI_MODE=ZHIPU` | `Z_AI_MODE=ZAI` |

Sources: [BigModel Coding Plan quick start](https://docs.bigmodel.cn/cn/coding-plan/quick-start),
[Z.ai Devpack quick start](https://docs.z.ai/devpack/quick-start), and the
respective MCP server pages linked from those guides.

## Accepted values

`cn`, `china`, `zhipu`, `bigmodel` select the China region.
`global`, `zai`, `z.ai` (or leaving the variable unset) select the global
default. Any other value throws a `CodingPlanConfigError` at startup: unknown
regions stay disabled instead of guessing.

## What a bound region enforces

With `ACP_GLM_REGION` set:

- `ACP_GLM_BASE_URL` must be that region's Coding Plan URL (same hostname and
  `/api/coding/paas/v4` path) or a loopback URL used as a local mock. Loopback
  URLs additionally require `ACP_GLM_TEST_MODE=1`; a production key is never
  sent to a local mock.
- Pay-as-you-go paths (`/api/paas/v4` outside the Coding Plan prefix) are
  refused for model calls, quota, and MCP endpoints. There is no fallback.
- Quota lookup contacts only the selected origin, and quota traffic bypasses
  `HTTP_PROXY` so a bound session cannot be rerouted through an intermediary.
- Web search/reader MCP endpoint overrides (`ACP_GLM_WEB_SEARCH_MCP_ENDPOINT`,
  `ACP_GLM_WEB_READER_MCP_ENDPOINT`) must be the verified region endpoint,
  the same region origin, or a loopback URL while the model endpoint is a
  loopback mock.
- Model requests are refused if they target another host, embed credentials,
  or redirect to a different host.

Without `ACP_GLM_REGION`, none of the above applies: the agent behaves as it
did before this feature existed.

## Checking the active capability

`glm-acp-agent --print-coding-plan-capability` prints a JSON blob such as
`{"id":"glm-coding-plan-region-v1","regions":["cn","global"],"legacyMode":true}`
and exits without reading any credentials.
