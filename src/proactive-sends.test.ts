import { describe, expect, it } from "vitest";
import { proactiveSendSummary, recordProactiveSend, registerProactiveSendTracker, takeProactiveSends } from "./proactive-sends.js";

describe("proactive sends", () => {
  const tracker = () => {
    let hook: any;
    registerProactiveSendTracker({on: (_: string, h: any) => {hook = h;}} as any);
    return hook;
  };

  it("records the real outcome of a message sent to someone else", async () => {
    const hook = tracker();
    const result = {content: [{type: "text", text: JSON.stringify({to: "user:13", deliveryStatus: "sent"}, null, 2)}]};
    const call = {toolName: "message", params: {action: "send", channel: "query", target: "user:13", message: "[PRUEBA] Me falta tu soporte PILA"}, result};
    await hook(call, {runId: "run-1"});
    // El modo codigo repite la misma llamada por dentro: sigue siendo un envio.
    await hook(call, {runId: "run-1"});
    const sends = takeProactiveSends("run-1");
    expect(sends).toEqual([{target: "user:13", text: "[PRUEBA] Me falta tu soporte PILA", status: "sent"}]);
    expect(proactiveSendSummary(sends)).toBe("Envié el mensaje a user:13: «[PRUEBA] Me falta tu soporte PILA».");
    expect(takeProactiveSends("run-1")).toEqual([]);
  });

  it("reports a failed send instead of claiming it went out", async () => {
    const hook = tracker();
    await hook({toolName: "message", params: {action: "send", target: "user:404", message: "x"}, error: "query_outbound_target_unresolved"}, {runId: "run-2"});
    expect(proactiveSendSummary(takeProactiveSends("run-2"))).toBe("No se pudo enviar el mensaje a user:404 (query_outbound_target_unresolved).");
  });

  it("ignores other tools and actions", async () => {
    const hook = tracker();
    await hook({toolName: "message", params: {action: "react", target: "user:1"}}, {runId: "run-3"});
    await hook({toolName: "exec", params: {action: "send", target: "user:1"}}, {runId: "run-3"});
    expect(takeProactiveSends("run-3")).toEqual([]);
  });

  it("marks a send without delivery evidence as unconfirmed", () => {
    recordProactiveSend("run-4", {target: "149", text: "hola", status: "unknown"});
    expect(proactiveSendSummary(takeProactiveSends("run-4"))).toMatch(/no tengo confirmación de entrega/);
  });
});
