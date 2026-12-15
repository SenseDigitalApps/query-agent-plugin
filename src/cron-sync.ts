import { execFile } from "node:child_process";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";
import { Type } from "typebox";
import { callGatewayTool } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  queryAccountIdForSocketUrl,
  requestQueryScheduleAuth,
  confirmQueryScheduleSync,
  sendQueryOutboundEvent,
} from "./socket.js";
import {
  forgetDelegatedAuth,
  getDelegatedAuth,
  rememberDelegatedAuth,
} from "./delegated-store.js";
import {
  getQuerySession,
  rememberQuerySession,
} from "./query-session-store.js";
import { inspectGoogleWorkspaceConfiguration } from "./google-accounts.js";
import {
  externalContextForRun,
  externalContextForSessionSender,
  type ExternalContext,
} from "./external-context.js";
import { queryApiUrl } from "./query-api.js";
import {
  checkCronFrequency,
  configureCronFrequencyPolicy,
  CronFrequencyError,
  mergeCronPatch,
} from "./cron-frequency-policy.js";
import type { QueryOutboundEvent } from "./types.js";
import type {
  QueryCronChangedEvent,
  QueryGatewayCronJob,
  QueryGatewayCronService,
} from "./openclaw-compat.js";

type CronDelivery = {
  mode?: string;
  channel?: string;
  to?: string;
  threadId?: string | number;
  accountId?: string;
};

type QueryCronJob = QueryGatewayCronJob & {
  delivery?: CronDelivery;
  payload?: {
    kind?: string;
    message?: string;
    text?: string;
    timeoutSeconds?: number;
    toolsAllow?: string[];
  };
};

const CronScheduleSchema = Type.Union([
  Type.Object({
    kind: Type.Literal("cron"),
    expr: Type.String({ minLength: 1 }),
    tz: Type.Optional(Type.String({ minLength: 1 })),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal("at"),
    at: Type.String({ minLength: 1 }),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal("every"),
    everyMs: Type.Number({ minimum: 1 }),
    anchorMs: Type.Optional(Type.Number()),
  }, { additionalProperties: false }),
]);

const QueryCronDeliverySchema = Type.Object({
  mode: Type.Optional(Type.Literal("announce")),
  channel: Type.Literal("query"),
  to: Type.String({ minLength: 1 }),
  accountId: Type.String({ minLength: 1 }),
}, { additionalProperties: false });

const QueryCronPayloadSchema = Type.Object({
  kind: Type.Literal("agentTurn"),
  message: Type.String({ minLength: 1 }),
  timeoutSeconds: Type.Optional(Type.Number({ minimum: 1 })),
  toolsAllow: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
}, { additionalProperties: false });

const QueryCronCreateSchema = Type.Object({
  name: Type.String({ minLength: 1 }),
  description: Type.Optional(Type.String()),
  enabled: Type.Optional(Type.Boolean()),
  schedule: CronScheduleSchema,
  payload: QueryCronPayloadSchema,
  delivery: QueryCronDeliverySchema,
  wakeMode: Type.Optional(Type.Union([
    Type.Literal("now"),
    Type.Literal("next-heartbeat"),
  ])),
}, { additionalProperties: false });

const QueryCronPatchSchema = Type.Object({
  name: Type.Optional(Type.String({ minLength: 1 })),
  description: Type.Optional(Type.String()),
  enabled: Type.Optional(Type.Boolean()),
  schedule: Type.Optional(CronScheduleSchema),
  payload: Type.Optional(QueryCronPayloadSchema),
  delivery: Type.Optional(QueryCronDeliverySchema),
  wakeMode: Type.Optional(Type.Union([
    Type.Literal("now"),
    Type.Literal("next-heartbeat"),
  ])),
}, { additionalProperties: false });

type SyncedCron = {
  accountId: string;
  threadId: string;
};

type PendingCronMutation = {
  toolCallId?: string;
  action: "added" | "updated" | "removed";
  jobId?: string;
  originThreadId: string;
  originAccountId?: string;
  requestedTarget?: SyncedCron;
  delegatedToken?: string;
  originClientMsgId?: string;
  creatorUserId?: number;
  runAsUserId?: number;
  /**
   * Administrador sin representacion de soporte, segun el contexto firmado
   * que manda Query junto al token.
   *
   * Sin esto se exigia que el editor fuera tambien el ejecutor de la tarea.
   * En una tarea heredada el ejecutor suele ser justo quien ya no esta, asi
   * que el administrador no podia tocarla: fallaba con ``identity_mismatch``
   * y nadie quedaba en condiciones de arreglarla.
   *
   * En soporte este flag es false: el ejecutor debe coincidir con el sujeto.
   * No concede nada. Query es quien decide con que identidad corre un cron y
   * solo emite credencial para esa; aqui unicamente se deja de imponer la del
   * editor. Query ni siquiera lee el ``run_as_user_id`` que enviamos.
   */
  actorIsTenantAdmin?: boolean;
  capturedAt: number;
};

const syncedCrons = new Map<string, SyncedCron>();
/**
 * Crones que existian antes de arrancar y que Query todavia no conoce.
 *
 * ``cron_changed`` solo avisa de lo que cambia, asi que una tarea creada antes
 * de que existiera esta sincronizacion -o mientras Query estaba caido- no se
 * anuncia sola nunca mas. Se guardan aqui con su job entero y se sueltan
 * cuando la sesion de Query queda lista, que es el primer momento en que hay
 * alguien al otro lado escuchando.
 */
const pendingBackfill = new Map<
  string,
  { target: SyncedCron; job: QueryGatewayCronJob }
>();
// Tareas que sabemos de Query aunque no podamos rutearlas. Un cron viejo puede
// no traer ``accountId`` -no existia cuando se creo- y aun asi tiene que
// reconocerse como nuestro: es lo que decide si sus herramientas pasan por el
// control de cuentas externas o se las salta.
const queryCronIds = new Set<string>();
const backfillInFlight = new Set<string>();
// Runtime receipts omit summaries. Keep the structured completion evidence,
// scoped by account and cron, without storing message contents or credentials.
const cronCompletions = new Map<string, {
  runAtMs: number; status?: string; authorizationFailed: boolean;
}>();
const cronCompletionKey = (accountId: string, jobId: string) => JSON.stringify([accountId, jobId]);
type QueryCronService = QueryGatewayCronService & {
  run?: (id: string, mode: "force" | "due") => Promise<unknown>;
};

let cronService: QueryCronService | undefined;
// El programador se guarda también en un holder del proceso. Si el host vuelve a
// instanciar el módulo (p. ej. tras un bloqueo largo del hilo principal), la
// instancia nueva no recibe gateway_start ni service.start y antes quedaba con
// cronService vacío: query_cron_manage devolvía query_cron_service_unavailable y
// las ejecuciones programadas perdían su credencial. Ver diagnóstico 2026-12-15.
type QueryCronHolder = { service?: QueryCronService; getter?: () => unknown };
const CRON_HOLDER_KEY = Symbol.for("openclaw.query-agent-plugin.cronService");
const cronHolder: QueryCronHolder =
  ((globalThis as Record<symbol, unknown>)[CRON_HOLDER_KEY] as QueryCronHolder | undefined) ??
  ((globalThis as Record<symbol, unknown>)[CRON_HOLDER_KEY] = {} as QueryCronHolder) as QueryCronHolder;
function rememberCronService(service: QueryCronService | undefined, getter?: () => unknown): void {
  cronService = service;
  cronHolder.service = service;
  if (getter) cronHolder.getter = getter;
}
/** Devuelve el programador vigente, recuperándolo del holder del proceso si hace falta. */
export function currentCronService(): QueryCronService | undefined {
  if (cronHolder.getter) {
    try {
      const fresh = cronHolder.getter() as QueryCronService | undefined;
      if (fresh) {
        cronService = fresh;
        cronHolder.service = fresh;
        return fresh;
      }
    } catch {
      // Lease revocado o servicio deteniéndose: se intenta con lo último conocido.
    }
  }
  if (!cronService && cronHolder.service) cronService = cronHolder.service;
  return cronService;
}
export function queryScheduleAdministrationService(): QueryGatewayCronService | undefined {
  return currentCronService();
}
const pendingCronMutations: PendingCronMutation[] = [];
const PENDING_MUTATION_TTL_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function trimmed(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).trim();
  return text || undefined;
}

/**
 * OpenClaw 2026.9.4 can omit ``jobId`` from agent hooks while still exposing
 * the scheduler-owned session key. Recover only the native cron segment; the
 * caller must still prove that the id belongs to an adopted Query cron before
 * requesting a scheduled credential.
 */
function cronJobIdFromHookContext(context: {
  jobId?: string;
  sessionKey?: string;
}): string | undefined {
  const explicit = context.jobId?.trim();
  if (explicit) return explicit;
  const sessionKey = context.sessionKey?.trim();
  if (!sessionKey) return undefined;
  return sessionKey.match(/^agent:[^:]+:cron:([^:]+)(?::run:[^:]+)?$/)?.[1]?.trim() || undefined;
}

function prunePendingMutations(now = Date.now()): void {
  while (
    pendingCronMutations.length &&
    now - pendingCronMutations[0].capturedAt > PENDING_MUTATION_TTL_MS
  ) {
    pendingCronMutations.shift();
  }
}

// OpenClaw now emits automations; cron remains a supported legacy alias.
function isSchedulerTool(name: string): boolean {
  return ["cron", "automations"].includes(name.trim().toLowerCase());
}

function mutationAction(value: unknown): PendingCronMutation["action"] | undefined {
  if (value === "add") return "added";
  if (value === "update") return "updated";
  if (value === "remove") return "removed";
  return undefined;
}

function deliveryFromCronParams(
  params: Record<string, unknown>,
  action: PendingCronMutation["action"],
): CronDelivery | undefined {
  const container = action === "added" ? params.job : params.patch;
  if (!isRecord(container) || !isRecord(container.delivery)) return undefined;
  return container.delivery as CronDelivery;
}

function targetFromDelivery(
  delivery: CronDelivery | undefined,
): SyncedCron | undefined {
  if (!delivery || (delivery.channel && delivery.channel !== "query")) return undefined;
  const threadId = trimmed(delivery.threadId ?? delivery.to);
  const accountId = explicitQueryAccountId(delivery);
  if (!threadId || !accountId) return undefined;
  return { threadId, accountId };
}

function captureCronMutation(
  event: { toolName: string; params: Record<string, unknown>; toolCallId?: string },
  context: { sessionKey?: string; toolCallId?: string },
  pinned?: Awaited<ReturnType<typeof externalContextForRun>>,
): void {
  if (!isSchedulerTool(event.toolName)) return;
  const action = mutationAction(event.params.action);
  if (!action) return;
  const session = getQuerySession(context.sessionKey);
  if (!session?.threadId || session.jobId) return;

  const stored = pinned ?? getDelegatedAuth(session.threadId);
  const accountId =
    pinned?.queryAccountId ??
    session.accountId ??
    (stored?.socketUrl ? queryAccountIdForSocketUrl(stored.socketUrl) : undefined);
  const delivery = deliveryFromCronParams(event.params, action);
  if (action === "added" && delivery?.channel && delivery.channel !== "query") {
    return;
  }
  const requestedTarget = targetFromDelivery(delivery);

  prunePendingMutations();
  pendingCronMutations.push({
    toolCallId: context.toolCallId ?? event.toolCallId,
    action,
    jobId: trimmed(event.params.jobId ?? event.params.id),
    originThreadId: pinned?.threadId ?? session.threadId,
    originAccountId: accountId,
    requestedTarget,
    delegatedToken: stored?.auth.token,
    originClientMsgId: stored?.clientMsgId,
    creatorUserId: stored?.auth.identity?.id,
    runAsUserId: (stored?.auth.external_account_identity ?? stored?.auth.identity)?.id,
    capturedAt: Date.now(),
  });
}

function takePendingMutation(
  event: QueryCronChangedEvent,
  target?: SyncedCron,
): PendingCronMutation | undefined {
  prunePendingMutations();
  let index = pendingCronMutations.findIndex(
    (candidate) =>
      candidate.action === event.action &&
      !candidate.toolCallId &&
      Boolean(candidate.jobId) &&
      candidate.jobId === event.jobId,
  );
  if (index < 0 && event.action === "added") {
    index = pendingCronMutations.findIndex(
      (candidate) =>
        candidate.action === "added" &&
        !candidate.toolCallId &&
        (!candidate.requestedTarget ||
          !target ||
          (candidate.requestedTarget.accountId === target.accountId &&
            candidate.requestedTarget.threadId === target.threadId)),
    );
  }
  if (index < 0) return undefined;
  // Older hosts lack a call id. Ambiguity must never assign the next actor.
  if (pendingCronMutations.filter((item) => !item.toolCallId && item.action === event.action).length !== 1) return undefined;
  return pendingCronMutations.splice(index, 1)[0];
}

function explicitQueryAccountId(delivery: CronDelivery): string | undefined {
  const accountId = delivery.accountId?.trim();
  return accountId || undefined;
}

function bareThreadId(value: string): string {
  return value.trim().replace(/^(?:direct|channel):/, "");
}

async function assertAuthorizedCronDestination(
  actor: ExternalContext,
  delivery: CronDelivery,
): Promise<void> {
  const accountId = explicitQueryAccountId(delivery);
  if (!accountId || accountId !== actor.queryAccountId) {
    throw new Error("query_cron_cross_tenant_destination");
  }
  const requested = trimmed(delivery.threadId ?? delivery.to);
  if (!requested) throw new Error("query_cron_destination_required");
  const response = await fetch(
    queryApiUrl(
      actor.socketUrl,
      `threads/${encodeURIComponent(actor.threadId)}/delivery-targets/`,
    ),
    {
      method: "POST",
      headers: {
        "X-Query-Delegated-Token": actor.auth.token,
        "Content-Type": "application/json",
      },
      body: "{}",
    },
  );
  const payload = await response.json().catch(() => undefined) as
    | { targets?: Array<{ thread_id?: string | number }> ; error?: string }
    | undefined;
  if (!response.ok) {
    throw new Error(payload?.error || `query_delivery_targets_http_${response.status}`);
  }
  const allowed = new Set(
    (payload?.targets ?? [])
      .map((item) => trimmed(item.thread_id))
      .filter((item): item is string => Boolean(item))
      .map(bareThreadId),
  );
  if (!allowed.has(bareThreadId(requested))) {
    throw new Error("query_cron_destination_not_authorized");
  }
}

/** Misma política de frecuencia para la herramienta nativa cron/automations usada desde Query. */
async function nativeCronFrequencyError(params: Record<string, unknown>): Promise<string | undefined> {
  if (params.action === "add") return checkCronFrequency(isRecord(params.job) ? params.job : {});
  // cron usa patch; automations manda el parcial en job.
  const patch = isRecord(params.patch) ? params.patch : isRecord(params.job) ? params.job : {};
  const jobId = trimmed(params.jobId ?? params.id);
  const jobs = jobId && currentCronService() ? await cronService!.list({ includeDisabled: true }).catch(() => []) : [];
  const current = jobs.find((job) => job.id === jobId) as Record<string, unknown> | undefined;
  if (current) return checkCronFrequency(mergeCronPatch(current, patch), current);
  // Sin el job actual solo se puede juzgar un patch que traiga horario y payload completos.
  return isRecord(patch.schedule) && isRecord(patch.payload) ? checkCronFrequency(patch, {}) : undefined;
}

function cronJobId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const direct = trimmed(value.id ?? value.jobId);
  if (direct) return direct;
  return isRecord(value.job) ? trimmed(value.job.id ?? value.job.jobId) : undefined;
}

function isManageableQueryCron(
  job: QueryCronJob,
  actor: ExternalContext,
  agentId: string | undefined,
): boolean {
  return (
    job.delivery?.channel === "query" &&
    explicitQueryAccountId(job.delivery) === actor.queryAccountId &&
    (!agentId || job.agentId === agentId)
  );
}

function publicCronSummary(
  job: QueryCronJob,
  detailed = true,
): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    job_id: job.id,
    name: job.name,
    description: job.description,
    enabled: job.enabled,
    agent_id: job.agentId,
    session_target: job.sessionTarget,
    schedule: job.schedule,
    delivery: job.delivery && {
      channel: job.delivery.channel,
      account_id: job.delivery.accountId,
      to: job.delivery.threadId ?? job.delivery.to,
    },
  };
  if (detailed) {
    summary.payload = job.payload && {
      kind: job.payload.kind,
      message: job.payload.message,
      timeout_seconds: job.payload.timeoutSeconds,
    };
    summary.state = job.state;
  }
  return summary;
}

/**
 * Reconoce las tareas de Query que ya existian al arrancar.
 *
 * ``cron_changed`` solo avisa de lo que cambia, asi que un cron creado antes de
 * este arranque -o antes de que existiera este codigo- no estaria en ningun
 * mapa. Sin adoptarlo aqui, su turno no pareceria de Query y sus llamadas a
 * Google se saltarian el control: exactamente el cruce que se quiere evitar,
 * y justo en las tareas mas viejas, que son las que nadie vuelve a mirar.
 *
 * Tambien devuelve la cuenta por la que sincronizar cada tarea, que en una
 * instalacion con varias cuentas de Query es la diferencia entre pedirle la
 * credencial al tenant correcto o al de al lado.
 */
async function adoptExistingQueryCrons(api: OpenClawPluginApi): Promise<void> {
  if (!cronService?.list) return;
  let jobs: Awaited<ReturnType<QueryGatewayCronService["list"]>>;
  try {
    jobs = await cronService.list({ includeDisabled: true });
  } catch (error) {
    api.logger.warn(
      `query cron sync no pudo enumerar las tareas existentes: ${String(error)}`,
    );
    return;
  }
  let adopted = 0;
  for (const job of jobs ?? []) {
    const jobId = String((job as { id?: string })?.id ?? "").trim();
    const delivery = (job as { delivery?: CronDelivery })?.delivery;
    if (!jobId || delivery?.channel !== "query") continue;
    queryCronIds.add(jobId);
    adopted += 1;
    const target = delivery.threadId ?? delivery.to;
    const accountId = explicitQueryAccountId(delivery);
    if (!accountId || target === undefined || target === null) continue;
    const threadId = String(target).trim();
    if (!threadId) continue;
    const resolved = { accountId, threadId };
    syncedCrons.set(jobId, resolved);
    pendingBackfill.set(jobId, {
      target: resolved,
      job: job as QueryGatewayCronJob,
    });
  }
  if (adopted) {
    api.logger.info(
      `query cron sync adopto ${adopted} tarea(s) de Query ya registradas.`,
    );
  }
}

/**
 * Anuncia a Query los crones que ya existian cuando arranco el gateway.
 *
 * Lo llama el socket al quedar lista la sesion: antes de eso no hay a quien
 * mandarselo. Cada tarea se retira solo tras confirmación positiva del backend.
 * Un rechazo o timeout conserva el pendiente para la próxima conexión.
 *
 * La adopción nunca reutiliza la credencial corta que casualmente esté viva en
 * el canal: esa credencial puede pertenecer a una conversación posterior y no
 * prueba quién creó el cron histórico. Query lo registra para que su migración
 * administrativa resuelva la identidad con evidencia durable.
 */
export async function backfillQuerySchedules(
  accountId: string,
  confirm: typeof confirmQueryScheduleSync = confirmQueryScheduleSync,
  log?: { info?: (message: string) => void; warn?: (message: string) => void },
): Promise<void> {
  await Promise.all([...pendingBackfill].map(async ([jobId, entry]) => {
    if (entry.target.accountId !== accountId || backfillInFlight.has(jobId)) return;
    backfillInFlight.add(jobId);
    const outbound: QueryOutboundEvent = {
      type: "schedule.sync", role: "system", content: "", client_msg_id: "",
      thread_id: entry.target.threadId,
      data: {
        action: "added", external_id: jobId, job: entry.job,
        sync_source: "startup_adoption", authorization_version: 2,
        query_account_id: accountId,
      },
    };
    try {
      const ack = await confirm(accountId, outbound);
      if (!ack || ack.external_id !== jobId || ack.authorized !== true) {
        log?.warn?.(`query cron backfill pendiente ${jobId}: ${ack ? "authorization_rejected" : "confirmation_missing"}; reintento en próxima conexión.`);
        return;
      }
      // An update/removal during the request must not be overwritten by a late ACK.
      if (pendingBackfill.get(jobId) === entry) pendingBackfill.delete(jobId);
      log?.info?.(`query cron backfill confirmado ${jobId}.`);
    } catch {
      log?.warn?.(`query cron backfill pendiente ${jobId}: transport_error; reintento en próxima conexión.`);
    } finally {
      backfillInFlight.delete(jobId);
    }
  }));
}

export async function cancelQuerySchedules(
  externalIds: string[],
  log?: { info?: (message: string) => void; warn?: (message: string) => void },
): Promise<void> {
  if (!currentCronService()) {
    log?.warn?.("Query cannot cancel schedules before the cron service is ready.");
    return;
  }
  for (const externalId of [...new Set(externalIds.filter(Boolean))]) {
    try {
      await cronService!.remove(externalId);
      syncedCrons.delete(externalId);
      queryCronIds.delete(externalId);
      log?.info?.(`Query cancelled OpenClaw schedule ${externalId}.`);
    } catch (error) {
      log?.warn?.(
        `Query failed to cancel OpenClaw schedule ${externalId}: ${String(error)}`,
      );
    }
  }
}

export async function probeQuerySchedule(params: {
  externalId: string;
  threadId: string;
  queryAccountId: string;
  googleAccountId?: string;
}): Promise<{ ok: boolean; checks: Record<string, boolean>; detail: string }> {
  let jobs: Awaited<ReturnType<QueryGatewayCronService["list"]>> = [];
  try {
    jobs = (await currentCronService()?.list?.({ includeDisabled: true })) ?? [];
  } catch {
    return {
      ok: false,
      checks: { cron_inventory: false },
      detail: "OpenClaw no pudo leer su inventario de tareas.",
    };
  }
  const job = (jobs ?? []).find(
    (candidate) => String((candidate as { id?: string }).id ?? "") === params.externalId,
  ) as (QueryGatewayCronJob & { delivery?: CronDelivery }) | undefined;
  const delivery = job?.delivery;
  const target = delivery?.threadId ?? delivery?.to;
  const checks: Record<string, boolean> = {
    cron_exists: Boolean(job),
    query_delivery: delivery?.channel === "query",
    query_account: explicitQueryAccountId(delivery ?? {}) === params.queryAccountId,
    delivery_target: String(target ?? "").trim().replace(/^(direct|channel):/, "") === params.threadId.replace(/^(direct|channel):/, ""),
  };
  // Request only against a matching inventory entry; never borrow human auth.
  checks.scheduled_authorization = false;
  if (Object.entries(checks).filter(([key]) => key !== "scheduled_authorization").every(([, value]) => value)) {
    try {
      const granted = await requestQueryScheduleAuth(String(target), params.externalId, params.queryAccountId);
      checks.scheduled_authorization = Boolean(
        granted?.auth.token && granted.auth.source === "schedule" &&
        granted.auth.external_id === params.externalId && granted.auth.identity?.id
      );
    } catch { /* Transport failure is not a healthy authorization. */ }
  }
  const googleAccountId = params.googleAccountId?.trim();
  if (googleAccountId) {
    const google = await inspectGoogleWorkspaceConfiguration(googleAccountId);
    checks.google_plugin = google.pluginConfigured;
    checks.google_account = google.accountConfigured;
    // Gmail y Drive pertenecen al mismo plugin; este chequeo confirma que las
    // tools pueden cargarse para la cuenta, sin ejecutar ninguna de ellas.
    checks.gmail_available = google.pluginConfigured && google.accountConfigured;
    checks.drive_available = google.pluginConfigured && google.accountConfigured;
  } else {
    checks.google_not_required = true;
  }
  const ok = Object.values(checks).every(Boolean);
  return {
    ok,
    checks,
    detail: ok
      ? "La tarea y su destino están configurados y Query confirmó la credencial programada. Las integraciones se revisaron solo a nivel de configuración; no se ejecutó el cron."
      : "La prueba encontró una configuración incompleta; no se ejecutó el cron.",
  };
}

async function currentCronJob(
  api: OpenClawPluginApi,
  event: QueryCronChangedEvent,
): Promise<(QueryGatewayCronJob & { delivery?: CronDelivery }) | undefined> {
  const announced = event.job as
    | (QueryGatewayCronJob & { delivery?: CronDelivery })
    | undefined;
  if (announced?.delivery || event.action === "removed") return announced;
  try {
    const jobs = (await currentCronService()?.list?.({ includeDisabled: true })) ?? [];
    return jobs.find(
      (candidate) => String((candidate as { id?: string }).id ?? "") === event.jobId,
    ) as (QueryGatewayCronJob & { delivery?: CronDelivery }) | undefined;
  } catch (error) {
    api.logger.warn(
      `query cron ${event.jobId}: no se pudo resolver el delivery real: ${String(error)}`,
    );
    return announced;
  }
}

function sameTarget(left: SyncedCron | undefined, right: SyncedCron | undefined): boolean {
  return Boolean(
    left &&
      right &&
      left.accountId === right.accountId &&
      left.threadId === right.threadId,
  );
}

/**
 * Consigue la credencial de la tarea antes de que el agente use sus tools.
 *
 * Un cron no tiene turno humano detras, asi que el store esta vacio para ese
 * hilo y cualquier consulta fallaria con ``no_credential``. Se pide aqui, al
 * arrancar el turno, para que todo lo de abajo funcione igual que en una
 * conversacion normal y ninguna tool tenga que saber que la origino un cron.
 */
const AI_LIMIT_REASON = "query_ai_limit_reached";
const AI_LIMIT_TEXT = "query_ai_limit_reached: la persona que autorizó la tarea o el panel ya usaron sus tokens " +
  "de IA del mes. No se inició el modelo ni se ejecutó el trabajo; vuelve a correr cuando amplíen el límite.";

export async function primeScheduleCredential(
  api: OpenClawPluginApi,
  context: {
    jobId?: string;
    channel?: string;
    chatId?: string;
    channelId?: string;
    sessionKey?: string;
  },
): Promise<"not_query" | "authorized" | "blocked" | "ai_limit"> {
  // OpenClaw normalmente entrega ``jobId``. En 2026.9.4 algunas rutas del
  // scheduler solo preservan el id dentro de la sessionKey nativa.
  const externalId = cronJobIdFromHookContext(context);
  if (!externalId) return "not_query";
  let synced = syncedCrons.get(externalId);
  // ``cron_changed`` is not guaranteed for jobs created through every Gateway
  // surface (the CLI path in 2026.9.4 is one example). Resolve an unknown cron
  // from the scheduler at execution time so a newly-created Query job cannot
  // slip past the gate until the next Gateway restart adopts it.
  if (!synced && !queryCronIds.has(externalId) && currentCronService()?.list) {
    try {
      const jobs = await cronService!.list({ includeDisabled: true });
      const job = (jobs ?? []).find(
        (candidate) => String((candidate as { id?: string })?.id ?? "").trim() === externalId,
      ) as (QueryGatewayCronJob & { delivery?: CronDelivery }) | undefined;
      if (job?.delivery?.channel === "query") {
        queryCronIds.add(externalId);
        const target = targetFromDelivery(job.delivery);
        if (target) {
          syncedCrons.set(externalId, target);
          synced = target;
        }
      }
    } catch (error) {
      api.logger.warn(
        `query cron ${externalId}: no se pudo verificar el inventario antes de ejecutar: ${String(error)}`,
      );
    }
  }
  // Que la tarea es de Query hay que poder afirmarlo, no suponerlo: o el
  // contexto lo dice, o la sincronizacion la registro como nuestra. Lo que se
  // apunta aqui es lo que despues deja al guard bloquear un cron sin autor, asi
  // que adoptar de mas seria bloquear crones de otras integraciones.
  const isQueryCron =
    context.channel === "query" || Boolean(synced) || queryCronIds.has(externalId);
  if (!isQueryCron) return "not_query";
  const contextualThreadId = (context.chatId ?? context.channelId ?? "").trim();
  const threadId = synced?.threadId ?? contextualThreadId;
  if (!threadId) return "blocked";
  if (synced?.threadId && contextualThreadId && synced.threadId !== contextualThreadId) {
    api.logger.warn(
      `query cron ${externalId}: OpenClaw inicio el turno en ${contextualThreadId}, ` +
        `pero el destino canonico es ${synced.threadId}; se usa el destino canonico.`,
    );
  }
  if (isQueryCron) {
    rememberQuerySession(context.sessionKey, {
      threadId,
      jobId: externalId,
      accountId: synced?.accountId,
      authKey: `schedule:${JSON.stringify([synced?.accountId, externalId, context.sessionKey])}`,
      deliveryThreadId: threadId,
    });
  }

  // Nunca reutilices la credencial humana que casualmente este viva en el
  // destino. Una ejecucion programada solo puede correr con la credencial que
  // Query emite para ese cron y su autorizacion durable.
  const authKey = getQuerySession(context.sessionKey)?.authKey;
  if (!authKey || !synced?.accountId) {
    api.logger.warn(`query cron ${externalId}: query_schedule_authorization_missing (cuenta o sesión aislada ausente).`);
    return "blocked";
  }
  forgetDelegatedAuth(authKey);
  try {
    const { requestQueryScheduleAuth } = await import("./socket.js");
    const granted = await requestQueryScheduleAuth(
      threadId,
      externalId,
      synced?.accountId,
    );
    if (!granted) {
      api.logger.warn(
        `query cron ${externalId}: Query no entrego credencial de ejecución; ` +
          `la autorizacion programada no esta vigente. Resincroniza el mismo ID desde su creador.`,
      );
      return "blocked";
    }
    if (granted.auth.source !== "schedule") {
      api.logger.warn(`query cron ${externalId}: Query devolvió una credencial no programada.`);
      return "blocked";
    }
    if (granted.auth.ai_usage?.blocked) {
      // El registro del cron sigue valido; solo esta ejecucion no arranca.
      api.logger.warn(`query cron ${externalId}: ${granted.auth.ai_usage.message || "Sin tokens de IA del mes."} ` +
        "No se inició el modelo.");
      return "ai_limit";
    }
    rememberDelegatedAuth(authKey, granted.auth, granted.socketUrl);
    rememberQuerySession(context.sessionKey, {
      threadId: granted.auth.thread_id ?? threadId,
      deliveryThreadId: threadId,
      jobId: externalId, accountId: synced.accountId, authKey,
    });
    api.logger.info(`query cron ${externalId}: Ejecuta como ${granted.auth.identity?.username ?? "usuario autorizado"}; ` +
      `Creado desde ${granted.auth.origin_context ?? "origen histórico sin confirmar"}; Entrega en ${threadId}; autorización programada vigente.`);
    // Con credencial en mano la tarea es de Query sin lugar a dudas, aunque el
    // contexto no lo dijera y la sincronizacion se hubiera perdido en un
    // reinicio: Query no la habria firmado si no.
    if (!isQueryCron) {
      rememberQuerySession(context.sessionKey, { threadId, jobId: externalId });
    }
    return "authorized";
  } catch (error) {
    api.logger.warn(
      `query cron ${externalId}: fallo pidiendo credencial: ${String(error)}`,
    );
    return "blocked";
  }
}

/**
 * El programador exige la cuenta de inferencia grabada en cada tarea («no recorded inference
 * account»). Query fija el modelo del agente con el único perfil de ese proveedor; si hay varios
 * o ninguno, no adivina y deja que el programador decida.
 */
export function recordedInferenceModel(api: OpenClawPluginApi, agentId: string | undefined): string | undefined {
  try {
    const cfg = (api.runtime as unknown as { config?: { current?: () => unknown } }).config?.current?.() as
      | { agents?: { entries?: Record<string, { model?: unknown }>; list?: Array<{ id?: string; model?: unknown }>;
          defaults?: { model?: unknown } }; auth?: { profiles?: Record<string, { provider?: string }> } }
      | undefined;
    if (!cfg || !agentId) return undefined;
    const entry = cfg.agents?.entries?.[agentId] ?? cfg.agents?.list?.find((item) => item.id === agentId);
    const raw = entry?.model ?? cfg.agents?.defaults?.model;
    const model = typeof raw === "string" ? raw : (raw as { primary?: unknown } | undefined)?.primary;
    if (typeof model !== "string" || !model.includes("/") || model.includes("@")) return undefined;
    const provider = model.split("/")[0];
    const profiles = Object.entries(cfg.auth?.profiles ?? {}).filter(([, profile]) => profile?.provider === provider);
    return profiles.length === 1 ? `${model}@${profiles[0][0]}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Comando de operador que graba la cuenta de inferencia («inferenceBinding»). Usa el mismo
 * Node y el mismo CLI del Gateway en ejecución, sin depender del PATH.
 */
export function inferenceBindingCommand(jobId: string, model: string,
  execPath = process.execPath, entry = process.argv[1]): { command: string; args: string[] } | undefined {
  if (!entry || !/openclaw/i.test(entry) || !/^[0-9a-f-]{36}$/i.test(jobId) || !/^[\w.-]+\/[\w.:-]+@[\w.:@+-]+$/.test(model)) return undefined;
  return { command: execPath, args: [entry, "cron", "edit", jobId, "--model", model] };
}

function runInferenceBindingCommand(jobId: string, model: string): Promise<void> {
  const spec = inferenceBindingCommand(jobId, model);
  if (!spec) return Promise.reject(new Error("comando de operador no disponible"));
  return new Promise((resolve, reject) => {
    execFile(spec.command, spec.args, { timeout: 60_000, maxBuffer: 1024 * 1024 }, (error, _stdout, stderr) => {
      if (error) reject(new Error(`${error.message}${stderr ? `: ${String(stderr).slice(0, 300)}` : ""}`));
      else resolve();
    });
  });
}

/**
 * La cuenta de inferencia («inferenceBinding») solo la graba el método del Gateway
 * cron.update; el servicio en proceso que usa Query no la captura. Sin ella la tarea
 * falla al correr con «no recorded inference account».
 *
 * Con la identidad del agente el Gateway no ve la tarea recién creada («Automation not
 * found ... cross-session», 26-nov-2026), ni siquiera pidiendo alcance de administración.
 * Por eso, si falla, se graba con el CLI de operador (lo mismo que hace el guardián) y
 * siempre ANTES de activar la tarea, para que nunca corra sin cuenta.
 */
async function bindInferenceAccount(api: OpenClawPluginApi, jobId: string, agentId: string | undefined): Promise<boolean> {
  const model = recordedInferenceModel(api, agentId);
  if (!model) return false;
  try {
    await callGatewayTool("cron.update", { timeoutMs: 15_000 },
      { id: jobId, patch: { payload: { kind: "agentTurn", model } } }, { scopes: ["operator.admin"] });
    return true;
  } catch (error) {
    api.logger.info?.(`query cron ${jobId}: cron.update del agente no grabó la cuenta (${
      error instanceof Error ? error.message.slice(0, 120) : String(error)}); se usa el CLI de operador.`);
  }
  try {
    await runInferenceBindingCommand(jobId, model);
    api.logger.info?.(`query cron ${jobId}: cuenta de inferencia grabada con el CLI de operador (${model}).`);
    return true;
  } catch (error) {
    api.logger.warn(`query cron ${jobId}: no se pudo grabar la cuenta de inferencia: ${
      error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export function registerQueryCronSync(
  api: OpenClawPluginApi,
  sendEvent: typeof sendQueryOutboundEvent = sendQueryOutboundEvent,
): void {
  const confirmAuthorization = async (jobId: string, delivery: CronDelivery, expectedRunAs?: number) => {
    const target = targetFromDelivery(delivery);
    if (!target) throw new Error("query_schedule_authorization_unconfirmed");
    const granted = await requestQueryScheduleAuth(target.threadId, jobId, target.accountId);
    if (!granted?.auth.token || granted.auth.source !== "schedule" ||
        granted.auth.external_id !== jobId || !granted.auth.identity?.id) {
      throw new Error("query_schedule_authorization_missing");
    }
    if (expectedRunAs !== undefined && granted.auth.identity.id !== expectedRunAs) {
      throw new Error("query_schedule_authorization_identity_mismatch");
    }
    // This short-lived credential is deliberately not put in any human session store.
    return { authorized: true, run_as_user_id: granted.auth.identity.id };
  };
  configureCronFrequencyPolicy(api.pluginConfig);
  api.on("gateway_start", async (_event, context) => {
    rememberCronService(context.getCron?.() as QueryCronService | undefined, context.getCron);
    await adoptExistingQueryCrons(api);
  });
  // A plugin-only hot reload does not replay gateway_start; services do start on
  // plugin replacement, so re-acquire the scheduler there and after scheduler reloads.
  api.registerService?.({
    id: "query-cron-scheduler",
    start: async (context: { getCron?: () => unknown }) => {
      const acquired = context?.getCron?.() as QueryCronService | undefined;
      if (!acquired) return;
      const hadService = Boolean(cronService);
      rememberCronService(acquired, context.getCron);
      if (!hadService) await adoptExistingQueryCrons(api);
    },
    stop: () => {},
  });
  api.on("cron_reconciled", (_event, context) => {
    const reconciled = context?.getCron?.() as QueryCronService | undefined;
    if (reconciled) rememberCronService(reconciled, context?.getCron);
  });
  api.on("gateway_stop", () => {
    cronService = undefined;
    cronHolder.service = undefined;
    cronHolder.getter = undefined;
    syncedCrons.clear();
    queryCronIds.clear();
    cronCompletions.clear();
    pendingBackfill.clear();
    pendingCronMutations.length = 0;
  });
  api.on("agent_turn_prepare", async (_event, context) => {
    await primeScheduleCredential(api, context ?? {});
  });
  // Some SDK declarations omit the runtime-supported trigger filter. Keep the
  // same options structurally, including priority, without removing the filter.
  const scheduledReplyHookOptions = { eligibleTriggers: ["cron"] as const, priority: 100 };
  api.on("before_agent_reply", async (_event, context) => {
    // Native Codex does not emit before_agent_run. Claim cron turns here so a
    // missing scheduled credential stops before inference on every supported
    // harness. An error payload also makes the scheduler persist a real error
    // instead of a model-authored false `ok` summary.
    const outcome = await primeScheduleCredential(api, context ?? {});
    if (outcome === "not_query" || outcome === "authorized") return;
    const session = getQuerySession(context?.sessionKey);
    if (session?.authKey) forgetDelegatedAuth(session.authKey);
    if (outcome === "ai_limit") {
      return { handled: true, reason: AI_LIMIT_REASON, reply: { isError: true, text: AI_LIMIT_TEXT } };
    }
    return {
      handled: true,
      reason: "query_schedule_authorization_missing",
      reply: {
        isError: true,
        text: "query_schedule_authorization_missing: la tarea no tiene una credencial de ejecución vigente. " +
          "No se inició el modelo ni se ejecutó el trabajo. Revisa la autorización persistida del mismo cron en Query.",
      },
    };
  }, scheduledReplyHookOptions);
  api.on("before_agent_run", async (_event, context) => {
    // A preparation hook cannot stop inference. This gate returns a native
    // hook_block error, which OpenClaw propagates to the cron result and store.
    const outcome = await primeScheduleCredential(api, context ?? {});
    if (outcome === "not_query") return { outcome: "pass" };
    const session = getQuerySession(context?.sessionKey);
    const credential = session?.authKey ? getDelegatedAuth(session.authKey) : undefined;
    const externalId = cronJobIdFromHookContext(context ?? {});
    if (outcome === "authorized" && credential?.auth.source === "schedule" &&
        credential.auth.external_id === externalId && credential.auth.identity?.id) {
      return { outcome: "pass" };
    }
    if (session?.authKey) forgetDelegatedAuth(session.authKey);
    if (outcome === "ai_limit") {
      return { outcome: "block", reason: AI_LIMIT_REASON, category: AI_LIMIT_REASON, message: AI_LIMIT_TEXT };
    }
    return {
      outcome: "block",
      reason: "query_schedule_authorization_missing",
      category: "query_schedule_authorization_missing",
      message: "query_schedule_authorization_missing: la tarea no tiene una credencial de ejecución vigente. " +
        "No se inició el modelo ni se ejecutó el trabajo. Revisa la autorización persistida del mismo cron en Query.",
    };
  });
  api.on("before_tool_call", async (event, context) => {
    const session = getQuerySession(context?.sessionKey);
    if (session && event.toolName === "exec" &&
        /\bopenclaw\s+(cron|automations)\s+(add|edit)\b/i.test(String(event.params?.command ?? ""))) {
      return { block: true, blockReason: "Para crones Query autenticados usa la herramienta nativa cron en modo isolated; la CLI no captura la autorización del creador." };
    }
    if (!isSchedulerTool(event.toolName) || !mutationAction(event.params.action)) return;
    if (session && ["add", "update"].includes(String(event.params.action))) {
      // Cualquier cron creado o editado desde Query, aunque entregue a otro canal.
      const frequencyError = await nativeCronFrequencyError(isRecord(event.params) ? event.params : {});
      if (frequencyError) return { block: true, blockReason: frequencyError };
    }
    let pinned;
    const runId = context?.runId ?? event.runId;
    if (runId && session && !session.jobId) {
      try { pinned = await externalContextForRun(runId); }
      catch { return { block: true, blockReason: "No se pudo renovar la autorización del turno creador de este cron." }; }
      if (!pinned) return { block: true, blockReason: "Falta el contexto autorizado del turno creador. Reintenta desde su conversación Query." };
    }
    captureCronMutation(
      {
        toolName: String(event.toolName ?? ""),
        params: isRecord(event.params) ? event.params : {},
        toolCallId: event.toolCallId,
      },
      context ?? {},
      pinned,
    );
    if (session && !session.jobId && isSchedulerTool(event.toolName) &&
        ["add", "update"].includes(String(event.params.action))) {
      const key = event.params.action === "add" ? "job" : "patch";
      const patch = isRecord(event.params[key]) ? event.params[key] : {};
      const delivery = isRecord(patch.delivery) ? patch.delivery : undefined;
      const isQueryMutation = delivery?.channel === "query" ||
        (!delivery?.channel && (event.params.action === "add" ||
          queryCronIds.has(String(event.params.jobId ?? event.params.id ?? ""))));
      if (isQueryMutation) {
        if (delivery?.accountId && session.accountId && delivery.accountId !== session.accountId) {
          return { block: true, blockReason: "El destino Query debe pertenecer al tenant autorizado del creador." };
        }
        const isolated = { ...patch, sessionTarget: "isolated", sessionKey: null };
        return { params: { ...event.params, [key]: isolated } };
      }
    }
  });
  const syncChanged = async (event: QueryCronChangedEvent, provenMutation?: PendingCronMutation, requireConfirmation = false) => {
    if (!["added", "updated", "removed"].includes(event.action)) return;
    const previous = syncedCrons.get(event.jobId) ?? (event.action === "removed"
      ? targetFromDelivery((event.job as QueryCronJob | undefined)?.delivery) ?? provenMutation?.requestedTarget
      : undefined);
    const job = await currentCronJob(api, event);
    const delivery = job?.delivery;
    const resolvedTarget = targetFromDelivery(delivery);
    const mutation = provenMutation ?? takePendingMutation(event, resolvedTarget);
    const target =
      event.action === "removed" ||
      (delivery?.channel !== undefined && delivery.channel !== "query")
        ? undefined
        : resolvedTarget ?? mutation?.requestedTarget ?? previous;
    if (
      delivery?.channel === "query" &&
      !explicitQueryAccountId(delivery) &&
      (delivery.threadId ?? delivery.to) !== undefined &&
      !mutation?.requestedTarget
    ) {
      api.logger.warn(
        `query cron ${event.jobId} tiene delivery Query sin accountId; ` +
          `no se sincroniza para evitar enrutarlo por una cuenta equivocada.`,
      );
    }
    if (!target && !previous) return;
    if (mutation?.originAccountId && target && mutation.originAccountId !== target.accountId) {
      api.logger.warn(`query cron ${event.jobId}: se rechazó una sincronización entre tenants.`);
      return;
    }
    if (event.action === "added" && !mutation?.delegatedToken) {
      api.logger.warn(
        `query cron ${event.jobId} se registro sin evidencia del turno creador; ` +
          `Query debera resolver su autor mediante migracion administrativa.`,
      );
    }

    const publish = async (destination: SyncedCron, action: "added" | "updated" | "removed") => {
      const outbound: QueryOutboundEvent = {
        type: "schedule.sync",
        role: "system",
        content: "",
        client_msg_id: "",
        thread_id: destination.threadId,
        data: {
          action,
          external_id: event.jobId,
          job: job ?? event.job ?? null,
          sync_source: "live_hook",
          authorization_version: 2,
          request_ack: requireConfirmation,
          query_account_id: destination.accountId,
          delivery: job?.delivery ?? null,
          ...(mutation?.creatorUserId ? { creator_user_id: mutation.creatorUserId } : {}),
          ...(mutation?.runAsUserId ? { run_as_user_id: mutation.runAsUserId } : {}),
          ...(mutation?.originThreadId
            ? { origin_thread_id: mutation.originThreadId }
            : {}),
          ...(mutation?.originClientMsgId
            ? { origin_client_msg_id: mutation.originClientMsgId }
            : {}),
          ...(mutation?.delegatedToken
            ? { delegated_token: mutation.delegatedToken }
            : {}),
        },
      };
      if (requireConfirmation && action !== "removed") {
        const ack = await confirmQueryScheduleSync(destination.accountId, outbound);
        if (!ack) throw new Error("query_schedule_authorization_unconfirmed");
        if (!ack.authorized) throw Object.assign(new Error("query_schedule_authorization_rejected"), {
          authorizationReason: ack.error && /^[a-z_]{1,80}$/.test(ack.error) ? ack.error : undefined,
        });
        // Only ordinary admin edits preserve the original executor; support must match its subject.
        if (!mutation?.actorIsTenantAdmin && ack.run_as_user_id !== mutation?.runAsUserId) {
          throw new Error("query_schedule_authorization_identity_mismatch");
        }
      } else sendEvent(destination.accountId, outbound);
    };

    try {
      if (previous && (event.action === "removed" || !target || previous.accountId !== target.accountId)) {
        await publish(previous, "removed");
      }
      if (target && event.action !== "removed") {
        await publish(target, event.action === "updated" || previous ? "updated" : "added");
      }
      pendingBackfill.delete(event.jobId);
      if (!target || event.action === "removed") {
        syncedCrons.delete(event.jobId);
        queryCronIds.delete(event.jobId);
      } else {
        syncedCrons.set(event.jobId, target);
        queryCronIds.add(event.jobId);
      }
    } catch (error) {
      api.logger.warn(
        `query cron sync failed for ${event.jobId}: ${String(error)}`,
      );
      if (requireConfirmation) throw error;
    }
  };

  if (typeof api.registerTool === "function") api.registerTool((ctx) => {
    if (ctx.messageChannel !== "query" || ctx.sandboxed || ctx.oneShotCliRun) {
      return null;
    }
    return {
      name: "query_cron_manage",
      label: "Query: programar tarea",
      description:
        "Lista, consulta, crea, actualiza, elimina o ejecuta un cron Query desde el turno autorizado del creador. " +
        "Para eliminar usa action=remove con job_id: borra del programador y sincroniza la baja en Query. " +
        "Para pausar usa action=update con patch.enabled=false; desactivar no equivale a eliminar. " +
        "Mantiene la ejecución aislada, valida el destino y sincroniza run_as " +
        "sin depender de que el canal de entrega sea el canal privado.",
      parameters: Type.Union([
        Type.Object({
          action: Type.Literal("list"),
          include_disabled: Type.Optional(Type.Boolean()),
        }, { additionalProperties: false }),
        Type.Object({
          action: Type.Literal("get"),
          job_id: Type.String({ minLength: 1 }),
        }, { additionalProperties: false }),
        Type.Object({
          action: Type.Literal("add"),
          job: QueryCronCreateSchema,
        }, { additionalProperties: false }),
        Type.Object({
          action: Type.Literal("update"),
          job_id: Type.String({ minLength: 1 }),
          patch: QueryCronPatchSchema,
        }, { additionalProperties: false }),
        Type.Object({
          action: Type.Literal("update_many"),
          jobs: Type.Array(Type.Object({
            job_id: Type.String({ minLength: 1 }),
            patch: QueryCronPatchSchema,
          }, { additionalProperties: false }), { minItems: 1, maxItems: 25 }),
        }, { additionalProperties: false }),
        Type.Object({
          action: Type.Literal("run"),
          job_id: Type.String({ minLength: 1 }),
        }, { additionalProperties: false }),
        Type.Object({
          action: Type.Literal("remove"),
          job_id: Type.String({ minLength: 1 }),
        }, { additionalProperties: false }),
      ]),
      execute: async (_toolCallId, rawParams) => {
        const activeCron = currentCronService();
        if (!activeCron) {
          const result = {
            ok: false,
            error: "query_cron_service_unavailable",
          };
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            details: result,
          };
        }
        // Programador vigente de este turno (puede venir del holder del proceso).
        const cronService: QueryCronService = activeCron;
        const params = rawParams as
          | { action: "list"; include_disabled?: boolean }
          | { action: "get"; job_id: string }
          | { action: "add"; job: Record<string, unknown> & { delivery: CronDelivery } }
          | { action: "update"; job_id: string; patch: Record<string, unknown> & { delivery?: CronDelivery } }
          | { action: "update_many"; jobs: Array<{ job_id: string; patch: Record<string, unknown> & { delivery?: CronDelivery } }> }
          | { action: "run"; job_id: string }
          | { action: "remove"; job_id: string };
        // El programador exige delivery.mode explícito; Query solo admite "announce".
        const withMode = (delivery?: CronDelivery) =>
          delivery ? { ...delivery, mode: "announce" as const } : delivery;
        if (params.action === "add") params.job.delivery = withMode(params.job.delivery)!;
        if (params.action === "update" && params.patch.delivery) params.patch.delivery = withMode(params.patch.delivery);
        if (params.action === "update_many") {
          for (const item of params.jobs) if (item.patch.delivery) item.patch.delivery = withMode(item.patch.delivery);
        }
        const session = getQuerySession(ctx.sessionKey);
        const accountId = ctx.agentAccountId ?? session?.accountId;
        let actor: ExternalContext | undefined;
        try {
          actor = await externalContextForSessionSender(
            ctx.sessionKey,
            ctx.requesterSenderId,
            accountId,
          );
        } catch {
          actor = undefined;
        }
        if (!actor || session?.jobId) {
          const result = {
            ok: false,
            error: "query_cron_creator_authorization_missing",
            detail: "Reintenta desde un mensaje reciente del creador en Query.",
          };
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
        }

        const persistedJobIds: string[] = [];
        let createdJobId: string | undefined;
        let activationAttempted = false;
        let removedJobId: string | undefined;
        try {
          const jobs = (await cronService.list({ includeDisabled: true })) as QueryCronJob[];
          const manageable = jobs.filter((job) =>
            isManageableQueryCron(job, actor, ctx.agentId)
          );

          if (params.action === "list") {
            const visible = params.include_disabled === false
              ? manageable.filter((job) => job.enabled !== false)
              : manageable;
            const publicResult = {
              ok: true,
              count: visible.length,
              jobs: visible.map((job) => publicCronSummary(job, false)),
            };
            return { content: [{ type: "text", text: JSON.stringify(publicResult) }], details: publicResult };
          }

          if (params.action === "get") {
            const jobId = params.job_id.trim();
            const current = manageable.find((job) => job.id === jobId);
            if (!current) {
              if (jobs.some((job) => job.id === jobId)) throw new Error("query_cron_not_query_owned");
              throw new Error("query_cron_not_found");
            }
            const publicResult = { ok: true, job: publicCronSummary(current) };
            return { content: [{ type: "text", text: JSON.stringify(publicResult) }], details: publicResult };
          }

          if (params.action === "remove") {
            const jobId = params.job_id.trim();
            const current = manageable.find((job) => job.id === jobId);
            if (!current) {
              if (jobs.some((job) => job.id === jobId)) throw new Error("query_cron_not_query_owned");
              throw new Error("query_cron_not_found");
            }
            const delivery = current.delivery as CronDelivery;
            await assertAuthorizedCronDestination(actor, delivery);
            if (typeof cronService.remove !== "function") throw new Error("query_cron_remove_unavailable");
            const removal = await cronService.remove(jobId);
            if (removal.removed === false) throw new Error("query_cron_remove_failed");
            const after = (await cronService.list({ includeDisabled: true })) as QueryCronJob[];
            if (after.some((job) => job.id === jobId)) throw new Error("query_cron_remove_unconfirmed");
            removedJobId = jobId;
            await syncChanged({ action: "removed", jobId, job: current }, {
              action: "removed", jobId,
              originThreadId: actor.threadId, originAccountId: actor.queryAccountId,
              requestedTarget: targetFromDelivery(delivery), delegatedToken: actor.auth.token,
              originClientMsgId: actor.clientMsgId, creatorUserId: actor.auth.identity?.id,
              runAsUserId: (actor.auth.external_account_identity ?? actor.auth.identity)?.id,
              actorIsTenantAdmin: actor.auth.identity?.is_tenant_admin === true
                && (!actor.auth.external_account_identity
                  || actor.auth.external_account_identity.id === actor.auth.identity.id),
              capturedAt: Date.now(),
            }, true);
            const publicResult = { ok: true, action: "removed", job_id: jobId, removed: true };
            return { content: [{ type: "text", text: JSON.stringify(publicResult) }], details: publicResult };
          }

          if (params.action === "run") {
            const jobId = params.job_id.trim();
            const current = manageable.find((job) => job.id === jobId);
            if (!current) {
              if (jobs.some((job) => job.id === jobId)) throw new Error("query_cron_not_query_owned");
              throw new Error("query_cron_not_found");
            }
            if (current.sessionTarget !== "isolated") {
              throw new Error("query_cron_run_requires_isolated");
            }
            if (typeof cronService.run !== "function") {
              throw new Error("query_cron_run_unavailable");
            }
            const effectiveDelivery = current.delivery as CronDelivery;
            await assertAuthorizedCronDestination(actor, effectiveDelivery);
            const mutation: PendingCronMutation = {
              action: "updated",
              jobId,
              originThreadId: actor.threadId,
              originAccountId: actor.queryAccountId,
              requestedTarget: targetFromDelivery(effectiveDelivery),
              delegatedToken: actor.auth.token,
              originClientMsgId: actor.clientMsgId,
              creatorUserId: actor.auth.identity?.id,
              runAsUserId: (actor.auth.external_account_identity ?? actor.auth.identity)?.id,
              actorIsTenantAdmin: actor.auth.identity?.is_tenant_admin === true
                && (!actor.auth.external_account_identity
                  || actor.auth.external_account_identity.id === actor.auth.identity.id),
              capturedAt: Date.now(),
            };
            await syncChanged({ action: "updated", jobId, job: current }, mutation, true);
            await confirmAuthorization(jobId, effectiveDelivery,
              mutation.actorIsTenantAdmin ? undefined : mutation.runAsUserId);
            const requestedAt = Date.now();
            cronCompletions.delete(cronCompletionKey(actor.queryAccountId, jobId));
            const runResult = await cronService.run(jobId, "force");
            if (JSON.stringify(runResult)?.includes("query_schedule_authorization_missing")) {
              throw new Error("query_schedule_authorization_missing");
            }
            if (isRecord(runResult) && runResult.ok === false) throw new Error("query_cron_run_failed");
            if (!isRecord(runResult) || runResult.ran !== true) throw new Error("query_cron_run_not_started");
            // Native run() returns {ok:true, ran:true} even for failed work.
            // Read the outcome persisted by the scheduler, not that receipt.
            const afterRun = (await cronService.list({ includeDisabled: true })) as QueryCronJob[];
            const state = afterRun.find((job) => job.id === jobId)?.state;
            if (!state || typeof state.lastRunAtMs !== "number" || state.lastRunAtMs < requestedAt ||
                state.runningAtMs !== undefined) throw new Error("query_cron_run_result_unconfirmed");
            const completion = cronCompletions.get(cronCompletionKey(actor.queryAccountId, jobId));
            if (completion?.runAtMs === state.lastRunAtMs && completion.authorizationFailed) {
              throw new Error("query_schedule_authorization_missing");
            }
            if (state.lastError?.includes("query_schedule_authorization_missing")) {
              throw new Error("query_schedule_authorization_missing");
            }
            if (state.lastRunStatus === "error") throw new Error("query_cron_run_failed");
            if (state.lastRunStatus !== "ok") throw new Error("query_cron_run_result_unconfirmed");
            if (completion?.runAtMs !== state.lastRunAtMs || completion.status !== "ok") {
              throw new Error("query_cron_run_result_unconfirmed");
            }
            const publicResult = { ok: true, action: "run", job_id: jobId, run: runResult, state };
            return { content: [{ type: "text", text: JSON.stringify(publicResult) }], details: publicResult };
          }

          if (params.action === "update_many") {
            const ids = params.jobs.map((item) => item.job_id.trim());
            if (new Set(ids).size !== ids.length) throw new Error("query_cron_duplicate_job_id");
            const prepared = [] as Array<{
              jobId: string;
              patch: Record<string, unknown> & { delivery?: CronDelivery };
              delivery: CronDelivery;
            }>;
            for (const item of params.jobs) {
              const jobId = item.job_id.trim();
              const current = manageable.find((job) => job.id === jobId);
              if (!current) {
                if (jobs.some((job) => job.id === jobId)) throw new Error("query_cron_not_query_owned");
                throw new Error("query_cron_not_found");
              }
              const frequencyError = checkCronFrequency(
                mergeCronPatch(current as Record<string, unknown>, item.patch), current as Record<string, unknown>);
              if (frequencyError) throw new CronFrequencyError(frequencyError);
              const delivery = item.patch.delivery ?? current.delivery;
              if (!delivery) throw new Error("query_cron_destination_required");
              await assertAuthorizedCronDestination(actor, delivery);
              prepared.push({ jobId, patch: item.patch, delivery });
            }
            const updated: Array<Record<string, unknown>> = [];
            for (const item of prepared) {
              await cronService.update(item.jobId, {
                ...item.patch,
                sessionTarget: "isolated",
              } as never);
              const after = (await cronService.list({ includeDisabled: true })) as QueryCronJob[];
              const resultingJob = after.find((job) => job.id === item.jobId);
              if (!resultingJob) throw new Error("query_cron_not_persisted");
              persistedJobIds.push(item.jobId);
              const mutation: PendingCronMutation = {
                action: "updated",
                jobId: item.jobId,
                originThreadId: actor.threadId,
                originAccountId: actor.queryAccountId,
                requestedTarget: targetFromDelivery(item.delivery),
                delegatedToken: actor.auth.token,
                originClientMsgId: actor.clientMsgId,
                creatorUserId: actor.auth.identity?.id,
                runAsUserId: (actor.auth.external_account_identity ?? actor.auth.identity)?.id,
                actorIsTenantAdmin: actor.auth.identity?.is_tenant_admin === true
                && (!actor.auth.external_account_identity
                  || actor.auth.external_account_identity.id === actor.auth.identity.id),
                capturedAt: Date.now(),
              };
              await syncChanged({ action: "updated", jobId: item.jobId, job: resultingJob }, mutation, true);
              await confirmAuthorization(item.jobId, item.delivery,
                mutation.actorIsTenantAdmin ? undefined : mutation.runAsUserId);
              updated.push({ job_id: item.jobId, session_target: "isolated" });
            }
            const publicResult = { ok: true, action: "updated_many", count: updated.length, jobs: updated };
            return { content: [{ type: "text", text: JSON.stringify(publicResult) }], details: publicResult };
          }

          let action: PendingCronMutation["action"];
          let jobId: string | undefined;
          let effectiveDelivery: CronDelivery;
          let result: unknown;
          let resultingJob: QueryCronJob | undefined;

          if (params.action === "add") {
            const frequencyError = checkCronFrequency(params.job);
            if (frequencyError) throw new CronFrequencyError(frequencyError);
            effectiveDelivery = params.job.delivery;
            await assertAuthorizedCronDestination(actor, effectiveDelivery);
            action = "added";
            const pinned = recordedInferenceModel(api, ctx.agentId);
            const input = {
              ...params.job,
              ...(pinned ? { payload: { ...(params.job.payload as Record<string, unknown>), model: pinned } } : {}),
              agentId: ctx.agentId,
              // Persist first, but never let the scheduler race authorization.
              enabled: false,
              description: params.job.description ?? "",
              sessionTarget: "isolated",
              wakeMode: params.job.wakeMode ?? "now",
            };
            result = await cronService.add(input as never);
            jobId = cronJobId(result);
            if (!jobId) {
              const after = (await cronService.list({ includeDisabled: true })) as QueryCronJob[];
              const candidates = after.filter((job) =>
                !jobs.some((before) => before.id === job.id) &&
                job.name === params.job.name,
              );
              if (candidates.length === 1) jobId = candidates[0].id;
            }
          } else {
            jobId = params.job_id.trim();
            const current = manageable.find((job) => job.id === jobId);
            if (!current) {
              if (jobs.some((job) => job.id === jobId)) throw new Error("query_cron_not_query_owned");
              throw new Error("query_cron_not_found");
            }
            const currentDelivery = current.delivery;
            if (currentDelivery?.channel !== "query") {
              throw new Error("query_cron_not_query_owned");
            }
            const frequencyError = checkCronFrequency(
              mergeCronPatch(current as Record<string, unknown>, params.patch), current as Record<string, unknown>);
            if (frequencyError) throw new CronFrequencyError(frequencyError);
            effectiveDelivery = params.patch.delivery ?? currentDelivery;
            await assertAuthorizedCronDestination(actor, effectiveDelivery);
            action = "updated";
            result = await cronService.update(jobId, {
              ...params.patch,
              sessionTarget: "isolated",
            } as never);
          }

          if (!jobId) throw new Error("query_cron_id_missing");
          if (params.action === "add") {
            createdJobId = jobId;
            persistedJobIds.push(jobId);
          }
          const after = (await cronService.list({ includeDisabled: true })) as QueryCronJob[];
          resultingJob = after.find((job) => job.id === jobId);
          if (!resultingJob) throw new Error("query_cron_not_persisted");
          if (!persistedJobIds.includes(jobId)) persistedJobIds.push(jobId);
          const mutation: PendingCronMutation = {
            action,
            jobId,
            originThreadId: actor.threadId,
            originAccountId: actor.queryAccountId,
            requestedTarget: targetFromDelivery(effectiveDelivery),
            delegatedToken: actor.auth.token,
            originClientMsgId: actor.clientMsgId,
            creatorUserId: actor.auth.identity?.id,
            runAsUserId:
              (actor.auth.external_account_identity ?? actor.auth.identity)?.id,
            // Crear sigue fijando al autor; editar una tarea ajena, no.
            actorIsTenantAdmin:
              action !== "added" && actor.auth.identity?.is_tenant_admin === true
                && (!actor.auth.external_account_identity
                  || actor.auth.external_account_identity.id === actor.auth.identity.id),
            capturedAt: Date.now(),
          };
          await syncChanged({ action, jobId, job: resultingJob }, mutation, true);
          const authorization = await confirmAuthorization(jobId, effectiveDelivery,
            mutation.actorIsTenantAdmin ? undefined : mutation.runAsUserId);
          // La cuenta del modelo se graba con la tarea aún apagada: nunca debe correr sin ella.
          if (params.action === "add") await bindInferenceAccount(api, jobId, ctx.agentId);
          if (params.action === "add" && params.job.enabled !== false) {
            activationAttempted = true;
            await cronService.update(jobId, { enabled: true });
          }
          const publicResult = {
            ok: true,
            authorization,
            action,
            job_id: jobId,
            session_target: "isolated",
            creator_user_id: mutation.creatorUserId,
            run_as_user_id: authorization.run_as_user_id,
            origin_thread_id: actor.threadId,
            delivery: {
              channel: "query",
              account_id: effectiveDelivery.accountId,
              to: effectiveDelivery.threadId ?? effectiveDelivery.to,
            },
          };
          return {
            content: [{ type: "text", text: JSON.stringify(publicResult) }],
            details: publicResult,
          };
        } catch (error) {
          let disabled = Boolean(createdJobId);
          if (createdJobId && activationAttempted) {
            try {
              await cronService.update(createdJobId, { enabled: false });
            } catch {
              disabled = false;
            }
          }
          const allowed = new Set([
            "query_cron_cross_tenant_destination",
            "query_cron_destination_required",
            "query_cron_destination_not_authorized",
            "query_cron_not_found",
            "query_cron_not_query_owned",
            "query_cron_id_missing",
            "query_cron_not_persisted",
            "query_cron_duplicate_job_id",
            "query_cron_run_requires_isolated",
            "query_cron_run_unavailable",
            "query_cron_run_failed",
            "query_cron_run_not_started",
            "query_cron_run_result_unconfirmed",
            "query_cron_remove_unavailable",
            "query_cron_remove_failed",
            "query_cron_remove_unconfirmed",
            "query_cron_frequency_exceeded",
            "query_schedule_authorization_missing",
            "query_schedule_authorization_rejected",
            "query_schedule_authorization_unconfirmed",
            "query_schedule_authorization_identity_mismatch",
          ]);
          const code = error instanceof Error && allowed.has(error.message)
            ? error.message
            : "query_cron_manage_failed";
          // Sin esto la causa real queda oculta tras el código genérico.
          const cause = error instanceof Error ? error.message : String(error);
          api.logger.warn(`query_cron_manage ${params.action} falló: ${cause}`);
          const publicResult = {
            ok: false, error: code,
            ...(code === "query_cron_manage_failed" ? { cause: cause.slice(0, 300) } : {}),
            ...(error instanceof CronFrequencyError ? { detail: error.detail } : {}),
            ...(removedJobId ? { removed_job_id: removedJobId, removed: true, synchronization_pending: true } : {}),
            ...(error instanceof Error && "authorizationReason" in error
              ? { authorization_reason: error.authorizationReason } : {}),
            ...(persistedJobIds.length ? { persisted_job_ids: persistedJobIds, ready: false } : {}),
            ...(createdJobId ? { disabled, ...(disabled ? {} : { disable_error: "query_cron_disable_unconfirmed" }) } : {}),
          };
          return {
            content: [{ type: "text", text: JSON.stringify(publicResult) }],
            details: publicResult,
          };
        }
      },
    };
  }, { optional: true, names: ["query_cron_manage"] });

  api.on("cron_changed", (event) => {
    if (event.action === "finished") {
      const target = targetFromDelivery((event.job as QueryCronJob | undefined)?.delivery) ?? syncedCrons.get(event.jobId);
      if (target && typeof event.runAtMs === "number") {
        const key = cronCompletionKey(target.accountId, event.jobId);
        const previous = cronCompletions.get(key);
        if (!previous || previous.runAtMs <= event.runAtMs) {
          cronCompletions.set(key, {
            runAtMs: event.runAtMs, status: event.status,
            authorizationFailed: [event.error, event.summary].some((text) =>
              text?.includes("query_schedule_authorization_missing")),
          });
          if (cronCompletions.size > 4096) cronCompletions.delete(cronCompletions.keys().next().value!);
        }
      }
      return;
    }
    return syncChanged(event);
  });
  api.on("after_tool_call", async (event, context) => {
    if (!isSchedulerTool(event.toolName)) return;
    const callId = context?.toolCallId ?? event.toolCallId;
    if (!callId) return;
    const index = pendingCronMutations.findIndex((item) => item.toolCallId === callId);
    if (index < 0) return;
    const mutation = pendingCronMutations.splice(index, 1)[0];
    if (event.error) return;
    let result = event.result;
    if (isRecord(result) && (result.isError || result.ok === false)) return;
    if (isRecord(result) && Array.isArray(result.content)) {
      const text = result.content.find((item) => isRecord(item) && item.type === "text");
      try { result = JSON.parse(text?.text ?? ""); } catch { return; }
    }
    const job = isRecord(result) && isRecord(result.job) ? result.job : result;
    const jobId = trimmed(isRecord(job) ? job.id ?? job.jobId : undefined) ?? mutation.jobId;
    if (!jobId) {
      api.logger.warn("query cron: no se pudo sincronizar la autorización; falta el ID real en el resultado nativo.");
      return;
    }
    await syncChanged({ action: mutation.action, jobId, job: job as QueryGatewayCronJob }, mutation);
  });
}
