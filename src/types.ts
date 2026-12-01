import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import type {
  QueryActivityKind,
  QueryActivityMode,
  QueryActivityVisibility,
} from "./activity-policy.js";
import type { QueryEffortMode } from "./effort-policy.js";

export const CHANNEL_ID = "query" as const;
export const DEFAULT_ACCOUNT_ID = "default";

export type QueryChannelConfig = {
  enabled?: boolean;
  url?: string;
  token?: string;
  heartbeatMs?: number;
  origin?: string;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  responseTimeoutMs?: number;
  stateFile?: string;
  /** Realtime call voice only; independent from voice-note TTS. */
  realtimeVoice?: string;
  ttsVoice?: string;
  ttsLang?: string;
  ttsRate?: string;
  /** Cuanta actividad ve la persona mientras el agente trabaja. */
  activityMode?: QueryActivityMode | string;
  /** Esfuerzo base del agente; `auto` escala deterministicamente por riesgo. */
  effortMode?: QueryEffortMode | string;
  accounts?: Record<string, QueryAccountConfig>;
  /** Voz GPT-Live por OAuth; ver src/voice-register.ts. Solo en la raiz del canal. */
  voice?: import("./voice-register.js").QueryVoiceConfig;
};

export type QueryAccountConfig = Omit<QueryChannelConfig, "accounts" | "voice">;

export type ResolvedQueryAccount = {
  accountId: string;
  enabled: boolean;
  configured: boolean;
  url: string;
  token: string;
  heartbeatMs: number;
  origin?: string;
  reconnectMinMs: number;
  reconnectMaxMs: number;
  responseTimeoutMs: number;
  stateFile?: string;
  /** Realtime call voice only; independent from voice-note TTS. */
  realtimeVoice?: string;
  ttsVoice?: string;
  ttsLang?: string;
  ttsRate?: string;
  activityMode: QueryActivityMode;
  /** Optional for binary compatibility with accounts resolved by older hosts. */
  effortMode?: QueryEffortMode;
};

export type QueryConfig = OpenClawConfig & {
  channels?: OpenClawConfig["channels"] & {
    query?: QueryChannelConfig;
  };
};

export type QueryAttachment = {
  id?: string | number;
  kind?: "image" | "file" | "audio" | "video" | string;
  name?: string;
  mime_type?: string;
  local_path?: string;
  transcript?: string;
  transcription?: string;
  text?: string;
  duration?: number;
  duration_seconds?: number;
  duration_ms?: number;
  is_voice_note?: boolean;
  voice?: boolean;
    size?: number;
    is_pinned?: boolean;
    expires_at?: string | null;
    url: string;
};

/**
 * Como habla el agente y para que existe, tal como los escribio una persona en
 * el panel de Query.
 *
 * No son metadatos: se escriben en `SOUL.md` e `IDENTITY.md` del workspace, de
 * donde OpenClaw arma el system prompt. Una cadena vacia es una instruccion
 * explicita —"vuelve al comportamiento por defecto"— y no un valor faltante;
 * por eso lo que decide si hay que tocar archivos es la presencia del objeto
 * entero, no la de cada campo.
 */
export type QueryAgentProfile = {
  personality?: string;
  mission?: string;
};

export type QuerySessionReadyEvent = {
  type: "session.ready";
  role?: "system";
  content?: string;
  data: {
    protocol: "query-openclaw.v1" | "query-openclaw.v2" | string;
    bot_id?: string | number;
    display_name?: string;
    thread_id?: string | number;
    general_thread_id?: string | number;
    multi_thread?: boolean;
    /** Ausente en servidores Query anteriores a esta funcion. */
    agent_profile?: QueryAgentProfile;
    effort_mode?: QueryEffortMode | string;
  };
};

/** Alguien edito el perfil desde Query con el agente ya conectado. */
export type QueryAgentProfileEvent = {
  type: "agent.profile";
  role?: "system";
  content?: string;
  data: QueryAgentProfile & { display_name?: string };
};

export type QueryThreadType = "general" | "topic" | "private";

/**
 * Quien delega, en claro. No es una credencial: no sirve para autenticarse ni
 * para decidir nada del lado de Query, que siempre vuelve a mirar el token.
 * Sirve para que el agente sepa por quien esta actuando sin deducirlo del texto
 * de la conversacion, que es justo donde se equivoca.
 */
export type QueryDelegatedIdentity = {
  id?: number;
  full_name?: string;
  username?: string;
  email?: string;
  display_name?: string;
  /**
   * Quien habla administra el tenant. Es contexto que manda Query, no un
   * permiso: sirve para no imponerle aqui restricciones que Query no le impone.
   * Toda operacion se comprueba igualmente del lado de Query.
   */
  is_tenant_admin?: boolean;
};

/** Credencial corta con la que el agente actua en nombre del usuario. */
export type QueryDelegatedAuth = {
  token: string;
  /** Scheduled execution context returned by Core v2; never the delivery target. */
  thread_id?: string;
  external_id?: string;
  origin_context?: string;
  expires_at?: string;
  expires_in?: number;
  scopes?: string[];
  /** Ausente en servidores Query anteriores a esta funcion. */
  identity?: QueryDelegatedIdentity;
  /**
   * Persona cuyas cuentas externas cubre el turno. En soporte administrativo
   * puede ser el propietario del privado aunque ``identity`` siga siendo el
   * administrador que escribió.
   */
  external_account_identity?: QueryDelegatedIdentity;
  /** ``turn`` cuando la pidio una persona; ``schedule`` cuando la pidio un cron. */
  source?: "turn" | "schedule" | string;
  /**
   * Solo en credenciales de crones. ``blocked`` dice que la persona o el panel
   * ya no tienen tokens de IA del mes: la tarea no debe arrancar el modelo.
   */
  ai_usage?: { blocked?: string | null; message?: string };
};

export type QueryTenant = {
  schema?: string;
  domain?: string;
  subdomain?: string;
  name?: string;
};

export type QueryAuthGrantedEvent = {
  type: "auth.granted";
  role?: "system";
  content?: string;
  client_msg_id?: string;
  thread_id?: string | number;
  data: {
    tenant?: QueryTenant;
    delegated_auth?: QueryDelegatedAuth;
    effort_mode?: QueryEffortMode | string;
    action_type?: string;
    risk_signals?: string[];
    /** Presente cuando la credencial es de una tarea programada, no de un turno. */
    external_id?: string;
  };
};

/**
 * Que hizo Query con una propuesta al leer el mensaje de la persona.
 *
 * La persona puede cerrar una propuesta escribiendo ("confirmo") en vez de
 * pulsar el boton. Lo resuelve Query, no el agente; esto solo cuenta el
 * resultado para no volver a decir que sigue pendiente algo ya aplicado.
 */
export type QueryResolvedAction = {
  status: "applied" | "failed" | "ambiguous" | "not_allowed";
  decision: "confirm" | "cancel";
  action_id?: string;
  action_type?: string;
  module_label?: string;
  record_id?: number | null;
  error?: string;
  pending?: Array<{
    action_id: string;
    module_label?: string;
    intent?: string;
  }>;
};

export type QueryPendingRecordProposal = {
  action_id: string;
  action_type: "create_record" | "update_record" | "bulk_update" | string;
  module?: string;
  module_label?: string;
  record_id?: number | null;
  intent?: string;
  changed_fields?: string[];
  tool?: "query_record_propose" | "query_records_propose_batch" | string;
};

/** Propuesta del canal que ya no esta pendiente: en curso, terminada o fallida. */
export type QueryRecentActionResult = {
  action_id: string;
  action_type: string;
  module?: string;
  module_label?: string;
  /** queued | running | executed | failed | conflict | cancelled | expired */
  status: string;
  intent?: string;
  label?: string;
  total?: number | null;
  processed?: number;
  created?: number;
  updated?: number;
  succeeded?: number;
  failed?: number;
  errors?: string[];
  record_ids?: number[];
  record_count?: number;
  message?: string;
  updated_at?: string | null;
};

/** Mensaje del hilo al que responde la persona; Query arma autor y extracto. */
export type QueryReplyTo = {
  id: number;
  role: "user" | "assistant" | "system" | string;
  author?: string;
  preview?: string;
  timestamp?: string;
  /** El mensaje citado es un aviso de seguimiento: este es su caso. */
  followup_case_id?: number;
};

/** Seguimiento abierto de quien escribe con este agente (core_apps.followups). */
export type QueryOpenFollowUp = {
  case_id: number;
  process: string;
  subject?: string;
  period?: string;
  state: string;
  reason?: string;
  pending?: string;
  target_date?: string | null;
  next_action?: string;
  contacts?: number;
  last_contact_at?: string | null;
};

export type QueryUserMessageEvent = {
  type: "message";
  role: "user";
  content: string;
  client_msg_id: string;
  thread_id?: string | number;
  event_id?: string | number;
  data?: {
    attachments?: QueryAttachment[];
    resolved_action?: QueryResolvedAction;
    pending_record_proposals?: QueryPendingRecordProposal[];
    recent_action_results?: QueryRecentActionResult[];
    open_follow_ups?: QueryOpenFollowUp[];
    reply_to?: QueryReplyTo;
    thread_id?: string | number;
    thread_type?: QueryThreadType;
    thread_name?: string;
    tenant?: QueryTenant;
    delegated_auth?: QueryDelegatedAuth;
    sender?: {
      id?: string | number;
      user_id?: string | number;
      name?: string;
      type?: "member" | "support" | string;
      private_thread_id?: string | number | null;
    };
    [key: string]: unknown;
  };
};

export type QueryScheduleCancelEvent = {
  type: "schedule.cancel";
  role: "system";
  content?: string;
  client_msg_id?: string;
  thread_id?: string | number;
  data: {
    external_ids: string[];
    reason?: string;
  };
};

export type QueryScheduleProbeEvent = {
  type: "schedule.probe";
  role: "system";
  content?: string;
  client_msg_id?: string;
  thread_id: string | number;
  data: {
    probe_id: string;
    external_id: string;
    google_account_id?: string;
  };
};

export type QueryScheduleSyncAck = {
  external_id: string; authorized: boolean; run_as_user_id?: number; error?: string;
};

export type QueryInboundEvent =
  | { type: "turn.abort"; role: "system"; thread_id: string; client_msg_id: string; data: { request_id: string } }
  | import("./schedule-administration.js").ScheduleAdminCommand
  | { type: "schedule.admin.received" | "schedule.admin.polled" | "schedule.admin.error";
      client_msg_id: string; data: Record<string, unknown> }
  | { type: "schedule.synced"; client_msg_id: string; data: QueryScheduleSyncAck }
  | { type: "usage.ack"; data: { report_id: string; key?: string; recorded?: boolean; error?: string } }
  | QuerySessionReadyEvent
  | QueryAgentProfileEvent
  | QueryUserMessageEvent
  | QueryScheduleCancelEvent
  | QueryScheduleProbeEvent
  | QueryAuthGrantedEvent;

export type QueryActivityState = "queued" | "working" | "done" | "error";

export type QueryAgentActivity = {
  state?: QueryActivityState;
  /** Paso canonico del catalogo; el texto sale de ahi, no del agente. */
  kind?: QueryActivityKind;
  label?: string;
  detail?: string;
  stage?: string;
  toolName?: string;
  progress?: number;
  runId?: string;
  source?: string;
  visibility?: QueryActivityVisibility;
  effortModeConfigured?: QueryEffortMode;
  effortModeEffective?: Exclude<QueryEffortMode, "auto">;
  effortEscalated?: boolean;
  effortReason?: string;
};

export type QueryOutboundEvent = {
  type:
    | "turn.abort.result"
    | "activity"
    | "message.delta"
    | "message"
    | "turn.adopted"
    | "error"
    | "schedule.sync"
    | "schedule.admin.poll"
    | "schedule.admin.result"
    | "schedule.probe.result"
    | "profile.seed"
    | "auth.refresh"
    | "auth.request"
    | "usage.report";
  role: "assistant" | "system";
  content: string;
  client_msg_id: string;
  thread_id: string;
  data: Record<string, unknown>;
};

export type CachedResponse = {
  threadId: string;
  clientMsgId: string;
  type: "message" | "turn.adopted" | "error";
  content: string;
  data: Record<string, unknown>;
  completedAt: number;
};
