import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maskSecret } from "../llm/logger.js";
import { redactSecrets } from "../llm/coding-plan-region.js";
import { credentialsPath, resolveApiKey, writeCredentials } from "../llm/credentials.js";

function withTmp<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "glm-logger-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("maskSecret does not keep a suffix of the key", () => {
  assert.equal(maskSecret("abcdefgh"), "****");
  assert.equal(maskSecret("abcde"), "****");
  assert.equal(maskSecret("ab"), "****");
  assert.equal(maskSecret(""), "");
});

test("redactSecrets replaces the live key with a fixed mask", () => {
  const out = redactSecrets("resolved key=super-secret-value", {
    Z_AI_API_KEY: "super-secret-value",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(out, "resolved key=****");
});

test("redactSecrets masks bearer tokens and credential query params", () => {
  const out = redactSecrets(
    "POST Authorization: Bearer abc.def.ghi to /x?api_key=zzz&access_token=yyy&ok=1",
    {} as unknown as NodeJS.ProcessEnv,
  );
  assert.equal(out, "POST Authorization: Bearer **** to /x?api_key=****&access_token=****&ok=1");
});

test("a key resolved from credentials.json is masked like an env key", () => {
  withTmp((dir) => {
    const oldConfig = process.env["XDG_CONFIG_HOME"];
    const oldEnvKey = process.env["Z_AI_API_KEY"];
    try {
      process.env["XDG_CONFIG_HOME"] = dir;
      delete process.env["Z_AI_API_KEY"];
      const savedKey = "file-stored-secret-key-9f2";
      writeCredentials(savedKey, credentialsPath());
      // resolveApiKey registers the saved key with the redactor, so a
      // provider error body that embeds it cannot reach stderr unmasked.
      assert.equal(resolveApiKey(), savedKey);
      const out = redactSecrets(`upstream 401 body mentions ${savedKey} verbatim`);
      assert.equal(out, "upstream 401 body mentions **** verbatim");
      // Nothing was copied into the environment to achieve this.
      assert.equal(process.env["Z_AI_API_KEY"], undefined);
    } finally {
      if (oldConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = oldConfig;
      if (oldEnvKey === undefined) delete process.env["Z_AI_API_KEY"];
      else process.env["Z_AI_API_KEY"] = oldEnvKey;
    }
  });
});
