import test from "node:test";
import assert from "node:assert/strict";
import { maskSecret } from "../llm/logger.js";
import { redactSecrets } from "../llm/coding-plan-region.js";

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
