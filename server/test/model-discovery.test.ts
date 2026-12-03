/**
 * Model discovery for custom servers (POST /custom-models/discover).
 *
 * The route is what the card calls, so the test drives it end to end against
 * an injected fake server: the listing shapes, the auth header per protocol,
 * and the failures the card has to explain (no listing endpoint, bad key).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";

import { discoverModels } from "../src/agent/model-discovery.ts";
import { registerModelProviderRoutes } from "../src/api/model-providers.ts";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "kady-discover-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("discoverModels", () => {
  it("reads the OpenAI listing shape and sends the bearer key", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ id: "llama-3.3-70b" }, { id: "qwen3-32b" }, { id: "" }] }));
    const result = await discoverModels("http://vllm:8000/v1/", "openai-completions", "sk-test", fetchImpl as typeof fetch);
    expect(result).toEqual({ ok: true, models: [{ id: "llama-3.3-70b" }, { id: "qwen3-32b" }] });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://vllm:8000/v1/models");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer sk-test");
  });

  it("sends x-api-key and the version header for an anthropic endpoint", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ data: [{ id: "claude-x", display_name: "Claude X" }, { id: "claude-y" }] }),
    );
    const result = await discoverModels("http://gw:9000", "anthropic-messages", "key-1", fetchImpl as typeof fetch);
    expect(result).toEqual({ ok: true, models: [{ id: "claude-x", name: "Claude X" }, { id: "claude-y" }] });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("key-1");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers.authorization).toBeUndefined();
  });

  it("decodes a literal key the way it was encoded on save", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ id: "m" }] }));
    // Stored form of a literal key containing `$`: `$$` is one `$`.
    await discoverModels("http://x:1", "openai-completions", "sk-$$abc", fetchImpl as typeof fetch);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer sk-$abc");
  });

  it("resolves an $ENV_VAR reference from the environment", async () => {
    process.env.KADY_DISCOVER_TEST_KEY = "from-env";
    try {
      const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ id: "m" }] }));
      await discoverModels("http://x:1", "openai-completions", "${KADY_DISCOVER_TEST_KEY}", fetchImpl as typeof fetch);
      const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer from-env");
    } finally {
      delete process.env.KADY_DISCOVER_TEST_KEY;
    }
  });

  it("sends no auth header for a keyless server", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ id: "m" }] }));
    await discoverModels("http://x:1", "openai-completions", undefined, fetchImpl as typeof fetch);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it("explains a missing listing endpoint instead of a bare 404", async () => {
    const fetchImpl = vi.fn(async () => new Response("", { status: 404 }));
    const result = await discoverModels("http://x:1", "openai-completions", undefined, fetchImpl as typeof fetch);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/does not publish a model list/) });
  });

  it("names a rejected key", async () => {
    const fetchImpl = vi.fn(async () => new Response("", { status: 401 }));
    const result = await discoverModels("http://x:1", "openai-completions", "bad", fetchImpl as typeof fetch);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/refused the key/) });
  });

  it("reports an empty listing rather than an empty success", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ data: [] }));
    const result = await discoverModels("http://x:1", "openai-completions", undefined, fetchImpl as typeof fetch);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/listed no models/) });
  });

  it("reports a non-JSON body", async () => {
    const fetchImpl = vi.fn(async () => new Response("<html>hi</html>", { status: 200 }));
    const result = await discoverModels("http://x:1", "openai-completions", undefined, fetchImpl as typeof fetch);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/not JSON/) });
  });
});

describe("POST /custom-models/discover", () => {
  async function build(fetchImpl: typeof fetch) {
    const app = Fastify();
    await registerModelProviderRoutes(app, {
      customModelsDir: dir,
      fetchImpl,
      runtime: {
        checkAuth: vi.fn(async () => ({ type: "api_key", source: "test" })),
        getAvailable: vi.fn(async () => []),
      } as never,
    });
    return app;
  }

  it("returns the discovered ids and rejects a non-http base URL", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ id: "a" }, { id: "b" }] })) as unknown as typeof fetch;
    const app = await build(fetchImpl);
    try {
      const ok = await app.inject({
        method: "POST",
        url: "/custom-models/discover",
        payload: { baseUrl: "http://vllm:8000/v1", api: "openai-completions", apiKey: "k" },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ models: [{ id: "a" }, { id: "b" }] });

      const bad = await app.inject({
        method: "POST",
        url: "/custom-models/discover",
        payload: { baseUrl: "ftp://nope" },
      });
      expect(bad.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("passes a discovery failure through as 502 with a readable reason", async () => {
    const fetchImpl = vi.fn(async () => new Response("", { status: 405 })) as unknown as typeof fetch;
    const app = await build(fetchImpl);
    try {
      const res = await app.inject({
        method: "POST",
        url: "/custom-models/discover",
        payload: { baseUrl: "http://vllm:8000/v1" },
      });
      expect(res.statusCode).toBe(502);
      expect(res.json().detail).toMatch(/does not publish a model list/);
    } finally {
      await app.close();
    }
  });

  it("never echoes the key back in the response", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ data: [{ id: "a" }] })) as unknown as typeof fetch;
    const app = await build(fetchImpl);
    try {
      const res = await app.inject({
        method: "POST",
        url: "/custom-models/discover",
        payload: { baseUrl: "http://vllm:8000/v1", apiKey: "super-secret-key" },
      });
      expect(res.body).not.toContain("super-secret-key");
    } finally {
      await app.close();
    }
  });
});
