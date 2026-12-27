import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GlmClient, ModelStreamIdleTimeoutError, type GlmStreamChunk } from "../llm/glm-client.js";
import { GlmAcpAgent } from "../protocol/agent.js";
import { SessionStore } from "../protocol/session-store.js";

async function withProvider(
  frames: unknown[], run: (client: GlmClient, requests: unknown[]) => Promise<void>,
): Promise<void> {
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const savedKey = process.env["Z_AI_API_KEY"];
  const savedUrl = process.env["ACP_GLM_BASE_URL"];
  process.env["Z_AI_API_KEY"] = "fixture-key";
  process.env["ACP_GLM_BASE_URL"] = `http://127.0.0.1:${address.port}/v4`;
  try {
    await run(new GlmClient(), requests);
  } finally {
    if (savedKey === undefined) delete process.env["Z_AI_API_KEY"];
    else process.env["Z_AI_API_KEY"] = savedKey;
    if (savedUrl === undefined) delete process.env["ACP_GLM_BASE_URL"];
    else process.env["ACP_GLM_BASE_URL"] = savedUrl;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
}

function delta(content: Record<string, unknown>, reason: string | null = null) {
  return { choices: [{ index: 0, delta: content, finish_reason: reason }] };
}
async function withStalledProvider(run: (client: GlmClient) => Promise<void>): Promise<void> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify(delta({ content: "partial output" }))}\n\n`);
    res.flushHeaders();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const savedKey = process.env["Z_AI_API_KEY"];
  const savedUrl = process.env["ACP_GLM_BASE_URL"];
  process.env["Z_AI_API_KEY"] = "fixture-key";
  process.env["ACP_GLM_BASE_URL"] = `http://127.0.0.1:${address.port}/v4`;
  try {
    await run(new GlmClient());
  } finally {
    if (savedKey === undefined) delete process.env["Z_AI_API_KEY"];
    else process.env["Z_AI_API_KEY"] = savedKey;
    if (savedUrl === undefined) delete process.env["ACP_GLM_BASE_URL"];
    else process.env["ACP_GLM_BASE_URL"] = savedUrl;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
}

test("HTTP idle timeout covers provider next only and retains already yielded text", async () => {
  await withStalledProvider(async client => {
    const partial: string[] = [];
    await assert.rejects(async () => {
      for await (const chunk of client.streamChat([], undefined, { model: "glm-5.3", idleTimeoutMs: 40 })) {
        if (chunk.text) partial.push(chunk.text);
      }
    }, (error: unknown) => error instanceof ModelStreamIdleTimeoutError);
    assert.deepEqual(partial, ["partial output"]);
  });
});

test("HTTP idle timeout preserves external abort as cancellation", async () => {
  await withStalledProvider(async client => {
    const controller = new AbortController();
    const stream = client.streamChat([], controller.signal, { model: "glm-5.3", idleTimeoutMs: 200 });
    try {
      const first = await stream.next();
      assert.equal(first.value?.text, "partial output");
      // The request is established before cancellation, so this exercises an
      // idle provider read regardless of how long HTTP setup took.
      const pending = stream.next();
      controller.abort();
      await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === "AbortError");
    } finally {
      controller.abort();
      await stream.return(undefined);
    }
  });
});

test("HTTP idle timeout aborts the underlying provider connection", async () => {
  let connectionClosed = false;
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify(delta({ content: "partial output" }))}\n\n`);
    res.flushHeaders();
    // The request completes as soon as its body is drained, so its "close"
    // would fire regardless. The response never ends, so observing res
    // instead proves the client tore the unfinished SSE stream down.
    res.on("close", () => { connectionClosed = true; });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const savedKey = process.env["Z_AI_API_KEY"];
  const savedUrl = process.env["ACP_GLM_BASE_URL"];
  process.env["Z_AI_API_KEY"] = "fixture-key";
  process.env["ACP_GLM_BASE_URL"] = `http://127.0.0.1:${address.port}/v4`;
  try {
    const client = new GlmClient();
    await assert.rejects(async () => {
      for await (const chunk of client.streamChat([], undefined, { model: "glm-5.3", idleTimeoutMs: 40 })) void chunk;
    }, (error: unknown) => error instanceof ModelStreamIdleTimeoutError);
    const deadline = Date.now() + 3_000;
    while (!connectionClosed && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(connectionClosed, "the idle watchdog must abort the stalled provider connection");
  } finally {
    if (savedKey === undefined) delete process.env["Z_AI_API_KEY"];
    else process.env["Z_AI_API_KEY"] = savedKey;
    if (savedUrl === undefined) delete process.env["ACP_GLM_BASE_URL"];
    else process.env["ACP_GLM_BASE_URL"] = savedUrl;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test("HTTP idle timeout does not include downstream consumer backpressure", async () => {
  await withProvider([delta({ content: "first" }), delta({}, "stop")], async client => {
    const text: string[] = [];
    for await (const chunk of client.streamChat([], undefined, { model: "glm-5.3", idleTimeoutMs: 20 })) {
      if (chunk.text) {
        text.push(chunk.text);
        await new Promise(resolve => setTimeout(resolve, 60));
      }
    }
    assert.deepEqual(text, ["first"]);
  });
});

for (const frames of [[], [delta({ content: "partial answer" })]]) {
  test(`HTTP EOF without terminal reason rejects (${frames.length} frames)`, async () => {
    await withProvider(frames, async client => {
      await assert.rejects(async () => {
        for await (const chunk of client.streamChat([{ role: "user", content: "hello" }])) {
          assert.equal(chunk.toolCall, undefined);
          assert.notEqual(chunk.done, true);
        }
      }, /incomplete|terminal/i);
    });
  });
}

for (const reason of ["length", "content_filter"]) {
  test(`HTTP ${reason} never executes an assembled write call`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "glm-stream-contract-"));
    const path = join(cwd, "keep.txt");
    writeFileSync(path, "original");
    try {
      await withProvider([delta({ content: "partial", tool_calls: [{ index: 0, id: "write-1", type: "function",
        function: { name: "write_file", arguments: JSON.stringify({ path, content: "changed" }) },
      }] }, reason)], async (client, requests) => {
        const updates: unknown[] = [];
        const agent = new GlmAcpAgent({ sessionUpdate: async (update: unknown) => { updates.push(update); } } as never,
          { glm: client, sessionStore: null, maxTurns: 1, visionClient: null });
        const session = await agent.newSession({ cwd, mcpServers: [] });
        try {
          await agent.setSessionMode({ sessionId: session.sessionId, modeId: "accept_edits" });
          const result = await agent.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "write" }] });
          assert.equal(result.stopReason, reason === "length" ? "max_tokens" : "refusal");
          assert.equal(readFileSync(path, "utf8"), "original");
          assert.equal(requests.length, 1);
          assert.ok(updates.length > 0);
        } finally {
          await agent.closeSession({ sessionId: session.sessionId });
        }
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

for (const calls of [
  [{ index: 0, function: { arguments: "{}" } }],
  [0, 1].map(index => ({ index, id: "duplicate", function: { name: "read_file", arguments: "{}" } })),
]) {
  test(`HTTP tool_calls rejects an invalid ${calls.length}-call batch`, async () => {
    await withProvider([delta({ tool_calls: calls }, "tool_calls")], async client => {
      await assert.rejects(async () => {
        for await (const chunk of client.streamChat([])) assert.equal(chunk.toolCall, undefined);
      }, /tool|batch|incomplete/i);
    });
  });
}

test("HTTP complete tool batch permits repeated function names and retains trailing usage", async () => {
  await withProvider([
    delta({ tool_calls: [0, 1].map(index => ({ index, id: `read-${index}`, function: { name: "read_file", arguments: "{}" } })) }, "tool_calls"),
    { choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } },
  ], async client => {
    const chunks: GlmStreamChunk[] = [];
    for await (const chunk of client.streamChat([])) chunks.push(chunk);
    assert.deepEqual(chunks.flatMap(chunk => chunk.toolCall ? [chunk.toolCall.id] : []), ["read-0", "read-1"]);
    assert.equal(chunks.find(chunk => chunk.usage)?.usage?.totalTokens, 6);
    assert.equal(chunks.at(-1)?.stopReason, "tool_calls");
  });
});

test("HTTP stream rejects a choice after a terminal tool batch", async () => {
  await withProvider([
    delta({ tool_calls: [{ index: 0, id: "read-1", type: "function",
      function: { name: "read_file", arguments: JSON.stringify({ path: "/tmp/keep.txt" }) },
    }] }, "tool_calls"),
    delta({ tool_calls: [{ index: 1, id: "write-1", type: "function",
      function: { name: "write_file", arguments: JSON.stringify({ path: "/tmp/keep.txt", content: "changed" }) },
    }] }),
  ], async client => {
    await assert.rejects(async () => {
      for await (const chunk of client.streamChat([])) void chunk;
    }, /after terminal|incomplete/i);
  });
});

test("HTTP stream rejects a multi-choice frame with a nonzero terminal reason", async () => {
  await withProvider([
    { choices: [
      { index: 0, delta: {}, finish_reason: null },
      { index: 1, delta: { tool_calls: [{ index: 0, id: "read-1", type: "function",
        function: { name: "read_file", arguments: JSON.stringify({ path: "/tmp/keep.txt" }) },
      }] }, finish_reason: "tool_calls" },
    ] },
    delta({ tool_calls: [{ index: 0, id: "write-1", type: "function",
      function: { name: "write_file", arguments: JSON.stringify({ path: "/tmp/keep.txt", content: "changed" }) },
    }] }, "tool_calls"),
  ], async client => {
    await assert.rejects(async () => {
      for await (const chunk of client.streamChat([])) void chunk;
    }, /multiple model choices/i);
  });
});

test("HTTP post-terminal write delta never changes a file in accept_edits mode", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "glm-post-terminal-stream-"));
  const path = join(cwd, "keep.txt");
  writeFileSync(path, "original");
  try {
    await withProvider([
      delta({ tool_calls: [{ index: 0, id: "read-1", type: "function",
        function: { name: "read_file", arguments: JSON.stringify({ path }) },
      }] }, "tool_calls"),
      delta({ tool_calls: [{ index: 1, id: "write-1", type: "function",
        function: { name: "write_file", arguments: JSON.stringify({ path, content: "changed" }) },
      }] }),
    ], async client => {
      const agent = new GlmAcpAgent({ sessionUpdate: async () => {} } as never,
        { glm: client, sessionStore: null, maxTurns: 1, visionClient: null });
      const session = await agent.newSession({ cwd, mcpServers: [] });
      try {
        await agent.setSessionMode({ sessionId: session.sessionId, modeId: "accept_edits" });
        let promptError: unknown;
        try {
          await agent.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "write" }] });
        } catch (err) {
          promptError = err;
        }
        assert.equal(readFileSync(path, "utf8"), "original");
        assert.match(String(promptError), /after terminal|incomplete/i);
      } finally {
        await agent.closeSession({ sessionId: session.sessionId });
      }
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("incomplete HTTP response preserves partial text for close and restore", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "glm-partial-history-"));
  const store = new SessionStore(join(cwd, "sessions"));
  try {
    await withProvider([delta({ content: "received before EOF" })], async client => {
      const agent = new GlmAcpAgent({ sessionUpdate: async () => {} } as never,
        { glm: client, sessionStore: store, visionClient: null });
      const { sessionId } = await agent.newSession({ cwd, mcpServers: [] });
      await assert.rejects(agent.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }] }), /incomplete/i);
      await agent.closeSession({ sessionId });
      assert.ok(store.load(sessionId)?.messages.some(message => message.role === "assistant" && message.content === "received before EOF"));
    });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("a silent provider stream with no reply is retried once before the turn succeeds", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "glm-idle-retry-"));
  const store = new SessionStore(join(cwd, "sessions"));
  const updates: Array<{ sessionUpdate: string; content?: { type: string; text?: string } }> = [];
  const requests: unknown[][] = [];
  let streamCall = 0;
  const agent = new GlmAcpAgent({
    sessionUpdate: async (update: { update: { sessionUpdate: string; content?: { type: string; text?: string } } }) => {
      updates.push(update.update);
    },
  } as never, {
    sessionStore: store,
    visionClient: null,
    glm: {
      async *streamChat(messages: unknown[]): AsyncGenerator<GlmStreamChunk> {
        streamCall += 1;
        requests.push(messages.map(message => structuredClone(message)));
        if (streamCall === 1) {
          yield { text: "checkpoint response" };
          yield { done: true, stopReason: "stop" };
          return;
        }
        if (streamCall === 2) {
          // Reasoning started, then the wire went silent with no reply text.
          yield { thinking: "let me think" };
          throw new ModelStreamIdleTimeoutError("No provider stream data for 25ms");
        }
        yield { text: "recovered response" };
        yield { done: true, stopReason: "stop" };
      },
    },
  });
  let sessionId: string | undefined;
  try {
    sessionId = (await agent.newSession({ cwd, mcpServers: [] })).sessionId;
    const healthy = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "first" }] });
    assert.equal(healthy.stopReason, "end_turn");
    const checkpoint = structuredClone(store.load(sessionId));
    assert.ok(checkpoint);

    // The retry re-sends the same request; the user never sees a failure.
    const retried = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "second" }] });
    assert.equal(retried.stopReason, "end_turn");
    assert.equal(streamCall, 3);
    assert.deepEqual(requests[2], requests[1]);
    const texts = updates.flatMap(update => update.content?.text ? [update.content.text] : []);
    assert.ok(texts.includes("The model stopped responding; retrying once…"));
    assert.ok(!texts.some(text => text.includes("[error]")), texts.join("\n"));

    // Only the recovered reply is in history; the interrupted reasoning is not.
    const persisted = store.load(sessionId);
    assert.ok(persisted?.messages.some(
      message => message.role === "assistant" && message.content === "recovered response",
    ));
    assert.ok(!persisted?.messages.some(
      message => message.role === "assistant" && String(message.content).includes("let me think"),
    ));
    assert.ok(!JSON.stringify(persisted).includes("reasoning_content"));
  } finally {
    if (sessionId) await agent.closeSession({ sessionId });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a silent provider stream after a reply started keeps the text and ends the turn as cancelled", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "glm-idle-keep-work-"));
  const store = new SessionStore(join(cwd, "sessions"));
  const updates: Array<{ sessionUpdate: string; content?: { type: string; text?: string } }> = [];
  let streamCall = 0;
  const agent = new GlmAcpAgent({
    sessionUpdate: async (update: { update: { sessionUpdate: string; content?: { type: string; text?: string } } }) => {
      updates.push(update.update);
    },
  } as never, {
    sessionStore: store,
    visionClient: null,
    glm: {
      async *streamChat(): AsyncGenerator<GlmStreamChunk> {
        streamCall += 1;
        if (streamCall === 1) {
          yield { text: "checkpoint response" };
          yield { done: true, stopReason: "stop" };
          return;
        }
        if (streamCall === 2) {
          // Mirror the GlmClient watchdog: silence on the wire, then the
          // idle-timeout rejection mid-turn with text already delivered.
          yield { text: "partial output" };
          throw new ModelStreamIdleTimeoutError("No provider stream data for 25ms");
        }
        yield { text: "after silence" };
        yield { done: true, stopReason: "stop" };
      },
    },
  });
  let sessionId: string | undefined;
  try {
    sessionId = (await agent.newSession({ cwd, mcpServers: [] })).sessionId;
    const healthy = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "first" }] });
    assert.equal(healthy.stopReason, "end_turn");
    const checkpoint = structuredClone(store.load(sessionId));
    assert.ok(checkpoint);

    // Text had already streamed, so the turn is not retried (the client would
    // see it twice): it ends as cancelled with the partial reply kept.
    const stalled = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "second" }] });
    assert.equal(stalled.stopReason, "cancelled");
    assert.equal(streamCall, 2);
    const texts = updates.flatMap(update => update.content?.text ? [update.content.text] : []);
    assert.ok(texts.includes("partial output"));
    assert.ok(texts.some(text => text.includes("The model stopped responding. Send a message to continue.")));
    assert.ok(!texts.some(text => text.includes("[error]")), texts.join("\n"));
    assert.notDeepEqual(store.load(sessionId), checkpoint);

    // The next prompt continues the same session with the partial reply kept.
    const resumed = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "third" }] });
    assert.equal(resumed.stopReason, "end_turn");
    const persisted = store.load(sessionId);
    assert.ok(persisted?.messages.some(
      message => message.role === "assistant" && message.content === "partial output",
    ));
    assert.ok(persisted?.messages.some(
      message => message.role === "assistant" && message.content === "after silence",
    ));
  } finally {
    if (sessionId) await agent.closeSession({ sessionId });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("two silent provider streams in a row end the prompt as cancelled with the notice stored", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "glm-idle-twice-"));
  const store = new SessionStore(join(cwd, "sessions"));
  const notices: string[] = [];
  let streamCall = 0;
  const agent = new GlmAcpAgent({
    sessionUpdate: async (update: { update: { sessionUpdate: string; content?: { text?: string } } }) => {
      if (update.update.sessionUpdate === "agent_message_chunk" && update.update.content?.text) {
        notices.push(update.update.content.text);
      }
    },
  } as never, {
    sessionStore: store,
    visionClient: null,
    glm: {
      async *streamChat(): AsyncGenerator<GlmStreamChunk> {
        streamCall += 1;
        if (streamCall <= 2) throw new ModelStreamIdleTimeoutError("No provider stream data for 25ms");
        yield { text: "unreachable" };
        yield { done: true, stopReason: "stop" };
      },
    },
  });
  const sessionId = (await agent.newSession({ cwd, mcpServers: [] })).sessionId;
  try {
    const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }] });
    assert.equal(result.stopReason, "cancelled");
    assert.equal(streamCall, 2, "one retry, then the turn ends");
    assert.ok(notices.some(text => text.includes("The model stopped responding before a reply was saved.")));
    const saved = store.load(sessionId);
    assert.deepEqual(
      saved?.messages.filter(message => message.role !== "system").map(message => message.role),
      ["user", "assistant"],
    );
    assert.equal(saved?.messages.at(-1)?.content, "The model stopped responding before a reply was saved. Your message is still in the session. Send another message to continue.");
  } finally {
    await agent.closeSession({ sessionId });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("agent validates injected provider completion before executing its calls", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "glm-injected-stream-"));
  const path = join(cwd, "keep.txt");
  writeFileSync(path, "original");
  const agent = new GlmAcpAgent({ sessionUpdate: async () => {} } as never, {
    sessionStore: null, visionClient: null, maxTurns: 1,
    glm: { async *streamChat() {
      yield { toolCall: { id: "write", name: "write_file", arguments: JSON.stringify({ path, content: "changed" }) } };
      yield { done: true, stopReason: "length" };
    } },
  });
  const { sessionId } = await agent.newSession({ cwd, mcpServers: [] });
  try {
    await agent.setSessionMode({ sessionId, modeId: "accept_edits" });
    const result = await agent.prompt({ sessionId, prompt: [{ type: "text", text: "write" }] });
    assert.equal(readFileSync(path, "utf8"), "original");
    assert.equal(result.stopReason, "max_tokens");
  } finally {
    await agent.closeSession({ sessionId });
    rmSync(cwd, { recursive: true, force: true });
  }
});
