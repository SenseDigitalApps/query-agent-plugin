import {afterEach, describe, expect, it, vi} from "vitest";
import {readFileSync} from "node:fs";
vi.mock("./cron-sync.js", () => ({primeScheduleCredential: vi.fn()}));
vi.mock("./scheduled-context.js", () => ({scheduledCredential: vi.fn(), scheduledToolContext: {getStore: () => undefined}}));
vi.mock("./delegated-store.js", () => ({getDelegatedAuth: () => ({auth: {token: "delegated-test"}, socketUrl: "wss://query.test/ws/"}), peekDelegatedAuth: () => undefined, delegatedAuthStoreDiagnostics: () => ({keys: [], stateFile: "test"}), rememberDelegatedAuth: vi.fn(), threadsWithDelegatedAuth: () => []}));
import entry from "./query-tools.js";
import {getToolPluginMetadata} from "openclaw/plugin-sdk/tool-plugin";
import {openFollowUpLines} from "./inbound.js";

afterEach(() => vi.unstubAllGlobals());

function registered(name: string) {
  const registerTool = vi.fn();
  entry.register({registerTool, pluginConfig: {}, logger: {info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn()}} as any);
  return registerTool.mock.calls.find(call => call[1]?.name === name)![0]({sessionKey: "followups-test"});
}

describe("query_followups", () => {
  it("is implemented, declared and explains that a message is not the result", () => {
    const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    const tool = getToolPluginMetadata(entry)!.tools.find(t => t.name === "query_followups")!;
    expect(manifest.contracts.tools).toContain("query_followups");
    expect(tool.description).toMatch(/no cierra/);
    expect(tool.description).toMatch(/Enviar un mensaje no es cumplir el objetivo/);
    expect(Object.keys(tool.parameters.properties as object)).not.toContain("user_id");
  });

  it("offers the generic template and a confirmation tied to the person's own turn", () => {
    const tool = getToolPluginMetadata(entry)!.tools.find(t => t.name === "query_followups")!;
    expect(tool.description).toMatch(/seguimiento_registro/);
    expect(tool.description).toMatch(/confirm \(case_id, version/);
    expect(tool.description).toMatch(/Nunca confirmes por ella/);
    expect(Object.keys(tool.parameters.properties as object)).toContain("version");
  });

  it("posts the action to the delegated followups endpoint", async () => {
    const fetchMock = vi.fn(async () => ({ok: true, status: 200, json: async () => ({results: []})}));
    vi.stubGlobal("fetch", fetchMock);
    await registered("query_followups").execute("call", {thread_id: "149", action: "contact", case_id: 7, text: "Hola Ana"});
    const [url, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe("https://query.test/api/v4/openclaw-agent/followups/");
    expect(options.headers).toMatchObject({"X-Query-Delegated-Token": "delegated-test"});
    expect(JSON.parse(String(options.body))).toMatchObject({thread_id: "149", action: "contact", case_id: 7, text: "Hola Ana"});
  });
});

describe("open follow-ups in the turn", () => {
  const base = {type: "message.user", role: "user", content: "ya la subí", client_msg_id: "m1", thread_id: 149} as any;
  const item = {case_id: 7, process: "Planillas", state: "awaiting_evidence", pending: "el soporte PILA de noviembre de 2026", target_date: "3 de diciembre de 2026"};

  it("tells the agent which case a reply is about", () => {
    const lines = openFollowUpLines({...base, data: {open_follow_ups: [item]}});
    expect(lines[0]).toContain("case_id=7");
    expect(lines[0]).toContain("fecha objetivo: 3 de diciembre de 2026");
    expect(lines.at(-1)).toMatch(/no cierra nada/);
  });

  it("never picks one of several cases at random", () => {
    const lines = openFollowUpLines({...base, data: {open_follow_ups: [item, {...item, case_id: 8}]}});
    expect(lines.at(-1)).toMatch(/preguntale.*no lo asignes al azar/);
  });

  it("uses the quoted notice when the person replies to it", () => {
    const lines = openFollowUpLines({...base, data: {open_follow_ups: [item, {...item, case_id: 8}], reply_to: {id: 99, role: "assistant", followup_case_id: 8}}});
    expect(lines.at(-1)).toContain("case_id=8");
  });

  it("adds nothing when the person has no open follow-ups", () => {
    expect(openFollowUpLines({...base, data: {}})).toEqual([]);
  });
});
