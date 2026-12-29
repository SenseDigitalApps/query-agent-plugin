import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetDelegatedAuth, rememberDelegatedAuth } from "./delegated-store.js";
import { readQueryApiForThread } from "./query-tools.js";

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const noSleep = vi.fn(async () => {});
const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name: string) => headers[name] ?? null },
  json: async () => body,
});

describe("query_api_read", () => {
  beforeEach(() => {
    rememberDelegatedAuth("thread-read", { token: "secret-read-token", expires_in: 900 }, "wss://query.test/ws/openclaw-agent/8/", "message-read");
    log.warn.mockClear();
    noSleep.mockClear();
  });
  afterEach(() => { vi.unstubAllGlobals(); forgetDelegatedAuth("thread-read"); });

  it("rejects record files locally without calling Core", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await readQueryApiForThread("thread-read", "/media/public/register_files/x.pdf", log, noSleep);
    expect(result).toMatchObject({ ok: false, error: "path_not_allowed", transient: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not retry a definitive error and records status and request id without the token", async () => {
    const fetchMock = vi.fn(async () => reply(403, { ok: false, error: "permission_denied" }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await readQueryApiForThread("thread-read", "/api/v2/modulos/1/", log, noSleep) as Record<string, unknown>;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, error: "permission_denied", http_status: 403, attempts: 1, transient: false });
    const [, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const sentId = (options.headers as Record<string, string>)["X-Request-ID"];
    expect(result.request_id).toBe(sentId);
    const line = String(log.warn.mock.calls[0]?.[0]);
    expect(line).toContain("http_status=403");
    expect(line).toContain(`request_id=${sentId}`);
    expect(line).not.toContain("secret-read-token");
  });

  it("retries transient failures and returns the later success", async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockResolvedValueOnce(reply(503, { error: "server_error" }, { "Retry-After": "1" }))
      .mockResolvedValueOnce(reply(200, { ok: true, data: { id: 1 } }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await readQueryApiForThread("thread-read", "/api/v2/modulos/1/", log, noSleep);
    expect(result).toMatchObject({ ok: true, data: { id: 1 } });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(noSleep).toHaveBeenNthCalledWith(2, 1000);
  });

  it("gives up after three transient attempts and marks the error transient", async () => {
    const fetchMock = vi.fn(async () => reply(502, undefined));
    vi.stubGlobal("fetch", fetchMock);
    const result = await readQueryApiForThread("thread-read", "/api/v2/modulos/1/", log, noSleep);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ ok: false, error: "http_502", http_status: 502, attempts: 3, transient: true });
  });
});
