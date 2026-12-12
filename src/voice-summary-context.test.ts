import { describe, expect, it } from "vitest";
import { runOutsideGatewayRequest } from "./voice-register.js";

describe("runOutsideGatewayRequest", () => {
  it("prefers the host detached context over the hello snapshot", async () => {
    const used: string[] = [];
    const snapshot = <T>(fn: () => T) => { used.push("snapshot"); return fn(); };
    const out = await runOutsideGatewayRequest(snapshot, async () => "ok",
      async () => ({ runInDetachedAsyncContext: <T>(fn: () => T) => { used.push("detached"); return fn(); } }));
    expect(out).toBe("ok");
    expect(used).toEqual(["detached"]);
  });
  it("falls back to the snapshot on hosts without the SDK helper", async () => {
    const used: string[] = [];
    const snapshot = <T>(fn: () => T) => { used.push("snapshot"); return fn(); };
    expect(await runOutsideGatewayRequest(snapshot, async () => 1, async () => { throw new Error("missing"); })).toBe(1);
    expect(await runOutsideGatewayRequest(snapshot, async () => 2, async () => ({}))).toBe(2);
    expect(used).toEqual(["snapshot", "snapshot"]);
  });
  it("runs directly without snapshot or helper", async () => {
    expect(await runOutsideGatewayRequest(undefined, async () => 3, async () => ({}))).toBe(3);
  });
});
