import { describe, expect, it, vi } from "vitest";
import { clearQueryOutboundThreadCache, isPersonTarget, isResolvableTarget, queryThreadResolveUrlFor, resolveQueryOutboundThread } from "./outbound-thread.js";

const account = {accountId: "luisa", url: "wss://apius.test/ws/openclaw-agent/14/?token=x", token: "secret"};

describe("outbound thread resolution", () => {
  it("knows which targets name a person and which name a thread", () => {
    expect(isPersonTarget("user:13")).toBe(true);
    expect(isPersonTarget("username:jvargas")).toBe(true);
    expect(isPersonTarget("direct:149")).toBe(false);
    expect(["user:13", "username:x", "direct:149", "channel:139", "149"].every(isResolvableTarget)).toBe(true);
    expect(isResolvableTarget("telegram:5")).toBe(false);
  });

  it("asks Query with the agent credential and caches the answer", async () => {
    clearQueryOutboundThreadCache();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({thread_id: 149, thread_type: "private"}), {status: 200}));
    expect(queryThreadResolveUrlFor(account.url, 14)).toBe("https://apius.test/api/v4/openclaw-agent/bots/14/threads/resolve/");
    await expect(resolveQueryOutboundThread(account, "user:13", fetchMock as any)).resolves.toEqual({threadId: "149", threadType: "private"});
    await resolveQueryOutboundThread(account, "user:13", fetchMock as any);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("explains an unresolved target without sending anything", async () => {
    clearQueryOutboundThreadCache();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({error: "thread_not_resolved"}), {status: 404}));
    await expect(resolveQueryOutboundThread(account, "user:404", fetchMock as any)).rejects.toThrow(/thread_not_resolved.*acceso a este agente/);
  });
});
