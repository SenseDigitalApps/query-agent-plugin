import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";

/**
 * Mensajes que el agente envio con `message` a otra persona o canal durante un
 * turno de Query.
 *
 * Ese envio no es la respuesta del turno. El modelo a veces cierra con NO_REPLY
 * despues de enviarlo y la recuperacion, que corre sin herramientas, llego a
 * afirmar «no hay constancia del envio» de un mensaje que si salio. Con el
 * registro del resultado real, la respuesta visible se arma con lo que paso y no
 * con lo que el modelo recuerde.
 */
export type ProactiveSend = { target: string; text: string; status: "sent" | "failed" | "unknown"; error?: string };

const TTL_MS = 30 * 60_000;
const byRun = new Map<string, { sends: ProactiveSend[]; expires: number }>();

function prune(now: number): void {
  for (const [runId, entry] of byRun) if (entry.expires <= now) byRun.delete(runId);
}

export function recordProactiveSend(runId: string, send: ProactiveSend): void {
  const now = Date.now();
  prune(now);
  const entry = byRun.get(runId) ?? { sends: [], expires: now + TTL_MS };
  // El modo codigo llama la misma herramienta por dentro: un envio, un registro.
  const same = entry.sends.find(item => item.target === send.target && item.text === send.text);
  if (same) {
    if (same.status !== "sent" && send.status === "sent") Object.assign(same, send);
  } else {
    entry.sends.push(send);
  }
  byRun.set(runId, entry);
}

export function takeProactiveSends(runId: string | undefined): ProactiveSend[] {
  if (!runId) return [];
  const entry = byRun.get(runId);
  byRun.delete(runId);
  return entry?.sends ?? [];
}

function sendStatus(result: unknown, error: unknown): ProactiveSend["status"] {
  if (error) return "failed";
  // El resultado puede venir como JSON dentro de un texto: se quitan los escapes.
  const raw = typeof result === "string" ? result : JSON.stringify(result ?? "");
  const text = raw.replace(/\\+"/g, '"');
  if (/"deliveryStatus"\s*:\s*"(sent|delivered)"/.test(text)) return "sent";
  if (/"deliveryStatus"\s*:\s*"(failed|error)"/.test(text) || /"isError"\s*:\s*true/.test(text)) return "failed";
  return "unknown";
}

export function registerProactiveSendTracker(api: OpenClawPluginApi): void {
  api.on("after_tool_call", async (event, ctx) => {
    if (event.toolName !== "message") return;
    const params = event.params ?? {};
    if (params.action !== "send") return;
    const target = String(params.target ?? params.to ?? "").trim();
    const runId = ctx?.runId ?? event.runId;
    if (!target || !runId) return;
    const text = String(params.message ?? params.text ?? "").trim();
    recordProactiveSend(runId, {
      target,
      text,
      status: sendStatus(event.result, event.error),
      ...(event.error ? { error: String(event.error).slice(0, 300) } : {}),
    });
  });
}

function quote(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return `: «${clean.length > 160 ? `${clean.slice(0, 157)}...` : clean}»`;
}

/** Respuesta visible con lo que realmente paso, sin pasar por el modelo. */
export function proactiveSendSummary(sends: ProactiveSend[]): string {
  return sends
    .map(send => {
      if (send.status === "sent") return `Envié el mensaje a ${send.target}${quote(send.text)}.`;
      if (send.status === "failed") {
        return `No se pudo enviar el mensaje a ${send.target}${send.error ? ` (${send.error})` : ""}.`;
      }
      return `Intenté enviar el mensaje a ${send.target}${quote(send.text)}, pero no tengo confirmación de entrega.`;
    })
    .join("\n");
}
