import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queryPlugin, resolveQueryOutboundSessionRoute, sendOutboundEvent, uploadTargetForOutbound } from "./channel.js";
import { clearQueryOutboundThreadCache } from "./outbound-thread.js";
import type { QueryConfig, QueryOutboundEvent } from "./types.js";

vi.mock("./socket.js", () => ({
  getQueryAccountForUpload: () => undefined,
  sendQueryOutboundEvent: () => {throw new Error("No monitor in isolated test");},
}));

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanupTasks.splice(0).map((cleanup) => cleanup()));
});

function receive(socket: WebSocket): Promise<QueryOutboundEvent> {
  return new Promise((resolve, reject) => {
    socket.once("message", (data) => {
      socket.close(1000, "test received outbound event");
      resolve(JSON.parse(data.toString()) as QueryOutboundEvent);
    });
    socket.once("error", reject);
  });
}

describe("uploadTargetForOutbound", () => {
  it("uses the concrete thread id when present", () => {
    expect(uploadTargetForOutbound("channel:3", 3)).toBe("3");
    expect(uploadTargetForOutbound("channel:3", "42")).toBe("42");
  });

  it("normalizes OpenClaw channel targets for Query attachment uploads", () => {
    expect(uploadTargetForOutbound("channel:3")).toBe("3");
    expect(uploadTargetForOutbound("user:7")).toBe("user:7");
  });
});

describe("sendOutboundEvent", () => {
  const proactive = async (to: string) => {
    const server = new WebSocketServer({port:0});
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No server');
    cleanupTasks.push(async()=>{for(const client of server.clients) client.terminate();server.close();});
    const event = new Promise<QueryOutboundEvent>((resolve,reject)=>{
      server.once('connection',socket=>receive(socket).then(resolve,reject));
      server.once('error',reject);
    });
    expect(uploadTargetForOutbound(to,999)).toBe(to);
    await sendOutboundEvent({cfg:{channels:{query:{accounts:{private:{enabled:true,url:`ws://127.0.0.1:${address.port}/ws/openclaw-agent/8/`,token:'test-token'}}}}} as QueryConfig,accountId:'private',to,threadId:999,text:'Mensaje privado proactivo'});
    return event;
  };
  it('routes a proactive direct:<thread> to that thread instead of the source thread', async () => {
    await expect(proactive('direct:17')).resolves.toMatchObject({role:'assistant',thread_id:'direct:17',content:'Mensaje privado proactivo',data:{to:'direct:17',thread_id:'direct:17'}});
  });
  it.each(['user:7','username:owner'])('resolves the private thread of %s before sending', async to => {
    clearQueryOutboundThreadCache();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({thread_id: 55, thread_type: 'private'}), {status: 200}));
    vi.stubGlobal('fetch', fetchMock);
    cleanupTasks.push(async()=>{vi.unstubAllGlobals();});
    await expect(proactive(to)).resolves.toMatchObject({thread_id:'55',content:'Mensaje privado proactivo',data:{to,thread_id:'55'}});
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/api\/v4\/openclaw-agent\/bots\/8\/threads\/resolve\/$/);
    expect(init.headers).toMatchObject({'X-Agent-Token':'test-token'});
    expect(JSON.parse(String(init.body))).toEqual({to});
  });
  it('fails instead of reporting sent when Query has no thread for the person', async () => {
    clearQueryOutboundThreadCache();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({error:'thread_not_resolved'}), {status: 404})));
    cleanupTasks.push(async()=>{vi.unstubAllGlobals();});
    await expect(sendOutboundEvent({cfg:{channels:{query:{accounts:{private:{enabled:true,url:'ws://127.0.0.1:9/ws/openclaw-agent/8/',token:'t'}}}}} as QueryConfig,accountId:'private',to:'user:404',text:'x'}))
      .rejects.toThrow(/query_outbound_target_unresolved.*user:404.*No se envio nada/);
  });
  it("falls back to a direct Query socket when no gateway monitor is active", async () => {
    const server = new WebSocketServer({ port: 0 });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No test server address");
    cleanupTasks.push(
      async () => {
        for (const client of server.clients) client.terminate();
        server.close();
      },
    );

    const event = new Promise<QueryOutboundEvent>((resolve, reject) => {
      server.once("connection", (socket) => {
        receive(socket).then(resolve, reject);
      });
      server.once("error", reject);
    });
    const sendResult = sendOutboundEvent({
      cfg: {
        channels: {
          query: {
            accounts: {
              cli: {
                enabled: true,
                url: `ws://127.0.0.1:${address.port}/ws/openclaw-agent/8/`,
                token: "bot-token",
              },
            },
          },
        },
      } as QueryConfig,
      accountId: "cli",
      to: "channel:53",
      threadId: "53",
      text: "Adjunto listo",
      deliveryQueueId: "test-cli-fallback",
    });
    await expect(event).resolves.toMatchObject({
      type: "message",
      role: "assistant",
      content: "Adjunto listo",
      client_msg_id: "test-cli-fallback",
      thread_id: "53",
      data: {
        source: "openclaw_outbound",
        to: "channel:53",
        thread_id: "53",
      },
    });
    await expect(sendResult).resolves.toMatchObject({
      channel: "query",
      messageId: "test-cli-fallback",
      chatId: "channel:53",
      conversationId: "53",
      meta: { accountId: "cli" },
    });
  }, 10_000);

  it("uploads an outbound local artifact with the bot credential and never sends its path", async () => {
    const directory = await mkdtemp(join(tmpdir(), "query-outbound-artifact-"));
    const filePath = join(directory, "reporte.html");
    await writeFile(filePath, "<h1>Reporte</h1>", "utf8");
    let uploadToken = "";
    const httpServer = createServer((request, response) => {
      if (request.url?.includes("/attachments/")) {
        uploadToken = String(request.headers["x-agent-token"] ?? "");
        request.resume();
        response.writeHead(201, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            id: 44,
            kind: "file",
            name: "reporte.html",
            mime_type: "text/html",
            url: "https://query.test/media/agent_chat/reporte.html",
          }),
        );
        return;
      }
      response.writeHead(404);
      response.end();
    });
    const server = new WebSocketServer({ server: httpServer });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const address = httpServer.address();
    if (!address || typeof address === "string") throw new Error("No test server address");
    cleanupTasks.push(async () => {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    });

    const event = new Promise<QueryOutboundEvent>((resolve, reject) => {
      server.once("connection", (socket) => receive(socket).then(resolve, reject));
      server.once("error", reject);
    });
    await sendOutboundEvent({
      cfg: {
        channels: {
          query: {
            accounts: {
              cron: {
                enabled: true,
                url: `ws://127.0.0.1:${address.port}/ws/openclaw-agent/8/`,
                token: "bot-cron-token",
              },
            },
          },
        },
      } as QueryConfig,
      accountId: "cron",
      to: "channel:53",
      threadId: "53",
      text: `Reporte listo: ${filePath}`,
      deliveryQueueId: "cron-artifact-1",
    });

    const sent = await event;
    expect(uploadToken).toBe("bot-cron-token");
    expect(sent.content).toBe(
      "Reporte listo: https://query.test/media/agent_chat/reporte.html",
    );
    expect(sent.content).not.toContain(filePath);
    expect(sent.data.attachments).toEqual([
      expect.objectContaining({
        id: 44,
        name: "reporte.html",
        url: "https://query.test/media/agent_chat/reporte.html",
      }),
    ]);
  }, 10_000);
});

it("declares supported channel reload without changing OpenClaw", () => {
  expect(queryPlugin.reload?.configPrefixes).toEqual(["channels.query"]);
});

describe("resolveQueryOutboundSessionRoute", () => {
  const cfg = {channels:{query:{accounts:{luisa:{enabled:true,url:'wss://q.test/ws/openclaw-agent/14/',token:'t'}}}}} as unknown as QueryConfig;
  const resolveRoute = vi.fn((input: {peer: {kind: string; id: string}}) => ({sessionKey: `agent:luisa:query:${input.peer.kind}:${input.peer.id}`}));

  it("keeps a message to a person in the conversation where the reply arrives", async () => {
    const resolveThread = vi.fn(async () => ({threadId: '149', threadType: 'private'}));
    const route = await resolveQueryOutboundSessionRoute({cfg: cfg as never, accountId: 'luisa', target: 'user:13'}, {resolveThread, resolveRoute});
    expect(route).toMatchObject({sessionKey: 'agent:luisa:query:direct:149', recipientSessionExact: true, peer: {kind: 'direct', id: '149'}, to: '149'});
    expect(resolveThread).toHaveBeenCalledWith(expect.objectContaining({accountId: 'luisa'}), 'user:13');
  });

  it("maps shared Query threads to group conversations", async () => {
    const route = await resolveQueryOutboundSessionRoute({cfg: cfg as never, accountId: 'luisa', target: 'channel:139'},
      {resolveThread: async () => ({threadId: '139', threadType: 'topic'}), resolveRoute});
    expect(route?.sessionKey).toBe('agent:luisa:query:group:139');
  });

  it("does not invent a route for unknown or unresolvable targets", async () => {
    await expect(resolveQueryOutboundSessionRoute({cfg: cfg as never, accountId: 'luisa', target: 'telegram:5'}, {resolveRoute})).resolves.toBeNull();
    await expect(resolveQueryOutboundSessionRoute({cfg: cfg as never, accountId: 'luisa', target: 'user:404'},
      {resolveThread: async () => {throw new Error('nope');}, resolveRoute})).resolves.toBeNull();
  });
});
