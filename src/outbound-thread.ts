import { botIdFromSocketUrl } from "./query-upload.js";
import type { ResolvedQueryAccount } from "./types.js";

/**
 * Hilo de Query al que va un envio que inicia el agente por su cuenta.
 *
 * El agente suele conocer a la persona (`user:<id>`, `username:<x>`) y no el
 * hilo. Sin resolverlo, OpenClaw guardaba el aviso en una conversacion
 * `query:direct:<id de usuario>` y la respuesta de la persona entraba por
 * `query:direct:<hilo>`: el agente recibia «ya la subi» sin su propio aviso.
 * Ademas, un destino sin acceso al agente se daba por enviado aunque Query lo
 * descartara. Preguntar el hilo antes de enviar resuelve las dos cosas.
 */
export type QueryOutboundThread = { threadId: string; threadType: string };

export class QueryOutboundTargetError extends Error {
  constructor(readonly code: string, readonly target: string, detail?: string) {
    super(
      `query_outbound_target_unresolved: Query no encontro un hilo para ${target}` +
        (detail ? ` (${detail})` : "") +
        ". El destinatario necesita usuario activo con acceso a este agente. No se envio nada.",
    );
    this.name = "QueryOutboundTargetError";
  }
}

const PERSON_TARGET = /^(user|username):/i;
const THREAD_TARGET = /^(?:(direct|channel):)?(\d+)$/i;
const CACHE_TTL_MS = 10 * 60_000;
const cache = new Map<string, { value: QueryOutboundThread; expires: number }>();

/** Destino que nombra a una persona y no a un hilo. */
export function isPersonTarget(to: string): boolean {
  return PERSON_TARGET.test(to.trim());
}

/** Destino que el core sabe resolver: persona o hilo de este agente. */
export function isResolvableTarget(to: string): boolean {
  const target = to.trim();
  return isPersonTarget(target) || THREAD_TARGET.test(target);
}

export function queryThreadResolveUrlFor(socketUrl: string, botId: string | number): string {
  const parsed = new URL(socketUrl);
  parsed.protocol = parsed.protocol === "ws:" ? "http:" : "https:";
  parsed.search = "";
  parsed.hash = "";
  parsed.pathname = `/api/v4/openclaw-agent/bots/${botId}/threads/resolve/`;
  return parsed.toString();
}

export function clearQueryOutboundThreadCache(): void {
  cache.clear();
}

export async function resolveQueryOutboundThread(
  account: Pick<ResolvedQueryAccount, "accountId" | "url" | "token">,
  to: string,
  fetchImpl: typeof fetch = fetch,
): Promise<QueryOutboundThread> {
  const target = to.trim();
  const botId = botIdFromSocketUrl(account.url);
  if (!botId) throw new QueryOutboundTargetError("agent_not_paired", target);
  const key = `${account.accountId}|${botId}|${target.toLowerCase()}`;
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  const response = await fetchImpl(queryThreadResolveUrlFor(account.url, botId), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Token": account.token },
    body: JSON.stringify({ to: target }),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    thread_id?: unknown;
    thread_type?: unknown;
    error?: unknown;
  };
  if (!response.ok || payload.thread_id === undefined || payload.thread_id === null) {
    throw new QueryOutboundTargetError(
      typeof payload.error === "string" ? payload.error : `http_${response.status}`,
      target,
      typeof payload.error === "string" ? payload.error : `HTTP ${response.status}`,
    );
  }
  const value = {
    threadId: String(payload.thread_id),
    threadType: typeof payload.thread_type === "string" ? payload.thread_type : "",
  };
  cache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
  return value;
}
