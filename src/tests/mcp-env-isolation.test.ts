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
    for (const [key, value] of Object.entries(values)) {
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
