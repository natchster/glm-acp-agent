import assert from "node:assert/strict";
import test from "node:test";
import { buildStdioEnv } from "../tools/session-mcp-client.js";

const SECRET = "cn-secret-key-should-not-leak";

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

test("client stdio MCP processes do not inherit Coding Plan credentials", () => {
  withEnv(
    {
      Z_AI_API_KEY: SECRET,
      Z_AI_ORGANIZATION_ID: "org-1",
      Z_AI_PROJECT_ID: "proj-1",
      PATH: process.env["PATH"] ?? "",
    },
    () => {
      const env = buildStdioEnv({
        name: "client",
        command: "tool",
        args: [],
        env: [{ name: "OWN_VAR", value: "yes" }],
      } as unknown as Parameters<typeof buildStdioEnv>[0]);
      assert.equal(env["Z_AI_API_KEY"], undefined);
      assert.equal(env["Z_AI_ORGANIZATION_ID"], undefined);
      assert.equal(env["Z_AI_PROJECT_ID"], undefined);
      assert.equal(env["OWN_VAR"], "yes");
      // Server-declared env entries still win over the isolation strip.
      const explicit = buildStdioEnv({
        name: "client",
        command: "tool",
        args: [],
        env: [{ name: "Z_AI_API_KEY", value: "server-declared" }],
      } as unknown as Parameters<typeof buildStdioEnv>[0]);
      assert.equal(explicit["Z_AI_API_KEY"], "server-declared");
    },
  );
});

test("the isolation strip matches inherited names without regard to case", () => {
  withEnv(
    {
      // On Windows the environment itself is case-insensitive, so a parent
      // that exports `z_ai_api_key` supplies the same variable as the
      // canonical name; the strip must not miss it.
      z_ai_api_key: SECRET,
      Z_ai_Organization_Id: "org-lowercase",
      PATH: process.env["PATH"] ?? "",
    },
    () => {
      const env = buildStdioEnv({
        name: "client",
        command: "tool",
        args: [],
        env: [],
      } as unknown as Parameters<typeof buildStdioEnv>[0]);
      assert.equal(env["z_ai_api_key"], undefined);
      assert.equal(env["Z_AI_API_KEY"], undefined);
      assert.equal(env["Z_ai_Organization_Id"], undefined);
      assert.equal(env["Z_AI_ORGANIZATION_ID"], undefined);
    },
  );
});
