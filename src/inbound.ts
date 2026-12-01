import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { proactiveSendSummary, takeProactiveSends } from "./proactive-sends.js";
import {
  onAgentEvent,
  type AgentEventPayload,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { isSilentReplyText } from "openclaw/plugin-sdk/reply-runtime";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {
  QueryAgentActivity,
  QueryConfig,
  QueryUserMessageEvent,
  ResolvedQueryAccount,
} from "./types.js";
import { CHANNEL_ID } from "./types.js";
import { activityForTool } from "./activity-policy.js";
import {
  effortInstruction,
  effortRunOptions,
  resolveEffortMode,
  type EffortResolution,
} from "./effort-policy.js";
import { redactUnsafeArtifactReferences } from "./private-links.js";
import { stripOpenClawControlAnnotations } from "./public-text.js";
import { getQueryRuntime } from "./runtime.js";
import { rememberExternalContext, pinExternalRun } from "./external-context.js";

export type QueryAgentResult = {
  text: string;
  mediaUrls: string[];
  diagnostics?: QueryDispatchDiagnostics;
};

export type QueryDispatchDiagnostics = {
  queuedFinal?: boolean;
  counts?: Record<string, number>;
  failedCounts?: Record<string, number>;
  sourceReplyDeliveryMode?: string;
  observedReplyDelivery?: boolean;
  noVisibleReplyFallbackEligible?: boolean;
  beforeAgentRunBlocked?: boolean;
  recoveredFromEmptyReply?: boolean;
  toolCalls?: number;
  contextChars?: number;
  effortModeConfigured?: string;
  effortModeEffective?: string;
  effortEscalated?: boolean;
  effortEscalationReason?: string;
};

export const QUERY_DELIVERY_POLICY =
  "[Respuesta y archivos en Query: cierra este turno con contenido visible para la persona: texto, attachments o ambos, incluso si usaste herramientas. " +
  "No uses NO_REPLY ni termines unicamente con llamadas de herramientas. " +
  "Un mensaje que envias con message a otra persona o canal no es tu respuesta a este turno: cierra diciendo que enviaste y a quien. " +
  "El usuario final esta en otro computador y no puede acceder al sistema de archivos del agente ni del servidor: una ruta local no cuenta como entrega. " +
  "Si generas o modificas cualquier archivo, publicalo en el topic o canal Query actual con query_attachment_send usando su ruta local interna como file_path. " +
  "Llama query_attachment_send directamente para publicar el archivo; nunca muestres file_path ni ninguna ruta local al usuario. " +
  "Para archivar expresamente un archivo en un campo file/image/img de un registro existente o solicitado, usa query_record_propose con {attachment_id: ID} en el campo: Query creara un asset permanente al aprobar; nunca guardes el enlace temporal del chat como archivo del registro. " +
  "Otra excepcion: un dashboard que la persona pidio fijar en el menu, compartir con usuarios o roles, seguir o tener siempre al dia se publica con query_dashboard_publish (HTML sin datos); un HTML con datos es un reporte y va por query_attachment_send. " +
  "Si la herramienta no aparece en el catalogo de este turno, reporta exactamente esa indisponibilidad sin inventar otra ruta de entrega. " +
  "Puedes usar LocalPath y rutas locales para leer adjuntos recibidos o crear archivos internamente, pero nunca las muestres como entrega final. " +
  "No envies localhost, 127.0.0.1, 0.0.0.0, IP privadas, Tailscale, rutas Windows/Linux ni enlaces privados. No uses registros de negocio para entregar archivos.]";

function boundedText(value: unknown, maxLength = 80): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text ? text.slice(0, maxLength) : undefined;
}

function firstPersonProgress(value: unknown, maxLength = 240): string | undefined {
  const text = boundedText(value, maxLength);
  if (!text) return undefined;
  const gerund = text.match(/^([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+ando|[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+iendo)\b(.*)$/u);
  return gerund ? `Estoy ${gerund[1].toLowerCase()}${gerund[2]}` : text;
}

function activityFromAgentEvent(event: AgentEventPayload): QueryAgentActivity | undefined {
  const phase = boundedText(event.data.phase ?? event.data.state, 32)?.toLowerCase();
  const toolName = boundedText(
    event.data.toolName ?? event.data.tool_name ?? event.data.name ?? event.data.tool,
    64,
  );
  const rawProgress = Number(event.data.progress);
  const progress = Number.isFinite(rawProgress)
    ? Math.max(0, Math.min(100, rawProgress))
    : undefined;

  if (event.stream === "lifecycle") {
    if (phase === "start") return { kind: "routing", source: "lifecycle" };
    if (phase === "finishing") return { kind: "finalizing", source: "lifecycle" };
    if (phase === "fallback_step") return { kind: "retrying", source: "lifecycle" };
    return undefined;
  }
  if (event.stream === "tool") {
    const finished = phase === "end" || phase === "done" || phase === "complete";
    return { ...activityForTool(toolName, finished), toolName, progress, source: "tool" };
  }
  // Los comentarios y planes son texto vivo reemplazable, no pasos de una
  // bitacora. Se enrutan como `message.delta` desde `dispatchQueryMessage`.
  if (event.stream === "item" || event.stream === "plan") return undefined;
  if (event.stream === "compaction") {
    return { kind: "context", source: "lifecycle" };
  }
  if (event.stream === "assistant") {
    return { kind: "finalizing", source: "assistant" };
  }
  // `thinking` es privado. Tampoco lo convertimos en un estado genérico porque
  // podría reemplazar el último comentario público y volver a fingir progreso.
  if (event.stream === "thinking") return undefined;
  return undefined;
}

type QueryLog = {
  debug?: (message: string) => void;
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
};

const DEFAULT_INBOUND_MEDIA_DIR =
  process.env.QUERY_INBOUND_MEDIA_DIR ?? join(homedir(), ".openclaw", "media", "inbound");

function positiveNumberFromEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Un archivo de 200 MB por un enlace lento tarda minutos y es legitimo; lo que
// no puede es quedarse colgado para siempre, que es lo que pasaba sin timeout.
const INBOUND_DOWNLOAD_TIMEOUT_MS = positiveNumberFromEnv(
  "QUERY_INBOUND_DOWNLOAD_TIMEOUT_MS",
  15 * 60 * 1000,
);
const INBOUND_MEDIA_TTL_MS =
  positiveNumberFromEnv("QUERY_INBOUND_MEDIA_TTL_HOURS", 72) * 60 * 60 * 1000;

function mediaKind(
  kind: string | undefined,
): "image" | "audio" | "video" | "document" | "unknown" {
  if (kind === "image" || kind === "audio" || kind === "video") return kind;
  if (kind === "file") return "document" as const;
  return "unknown" as const;
}

function uniqueNonEmpty(values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter(Boolean) as string[])];
}

function isAudioAttachment(attachment: { kind?: string; mime_type?: string }): boolean {
  const mimeType = attachment.mime_type?.toLowerCase() ?? "";
  return attachment.kind === "audio" || mimeType.startsWith("audio/");
}

function isImageAttachment(attachment: { kind?: string; mime_type?: string }): boolean {
  const mimeType = attachment.mime_type?.toLowerCase() ?? "";
  return attachment.kind === "image" || mimeType.startsWith("image/");
}

/**
 * Adjuntos que hay que bajar a disco antes de pasarlos al agente.
 *
 * OpenClaw descarta cualquier adjunto que no traiga una ruta local: en
 * `resolveAgentTurnAttachments` hace `if (!attachment.path) return false`, y en
 * el historial ademas rechaza las rutas remotas. Una URL, por publica que sea,
 * nunca llega al modelo.
 *
 * Vale para todo, no solo para medios. Un xlsx o un pdf enviados desde Query se
 * caian por este mismo `if`, y como ademas no se mencionaban en el cuerpo el
 * agente ni se enteraba de que existian: contestaba como si el mensaje hubiera
 * llegado sin nada.
 */
function needsLocalMaterialization(_attachment: {
  kind?: string;
  mime_type?: string;
}): boolean {
  return true;
}

function audioAttachments(event: QueryUserMessageEvent) {
  return (event.data?.attachments ?? []).filter(isAudioAttachment);
}

function imageAttachments(event: QueryUserMessageEvent) {
  return (event.data?.attachments ?? []).filter(isImageAttachment);
}

/** Todo lo que no es audio ni imagen: hojas de calculo, pdf, csv, texto. */
function documentAttachments(event: QueryUserMessageEvent) {
  return (event.data?.attachments ?? []).filter(
    (attachment) => !isAudioAttachment(attachment) && !isImageAttachment(attachment),
  );
}

// A partir de aca la forma de leer el archivo deja de ser indiferente.
const LARGE_ATTACHMENT_HINT_BYTES = positiveNumberFromEnv(
  "QUERY_LARGE_ATTACHMENT_HINT_BYTES",
  25 * 1024 * 1024,
);

function formatAttachmentSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function attachmentTranscript(attachment: {
  transcript?: string;
  transcription?: string;
  text?: string;
}): string {
  return (
    attachment.transcript?.trim() ||
    attachment.transcription?.trim() ||
    attachment.text?.trim() ||
    ""
  );
}

function attachmentDuration(attachment: {
  duration?: number;
  duration_seconds?: number;
  duration_ms?: number;
}): string {
  const seconds =
    attachment.duration_seconds ??
    attachment.duration ??
    (attachment.duration_ms === undefined ? undefined : attachment.duration_ms / 1000);
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
    ? `${Number(seconds.toFixed(2))}s`
    : "";
}

function originalFilename(attachment: { name?: string; url: string }, index: number): string {
  const cleanName = attachment.name?.trim();
  if (cleanName) return cleanName;
  try {
    const parsed = new URL(attachment.url);
    const fromUrl = basename(parsed.pathname);
    if (fromUrl) return fromUrl;
  } catch {
    const cleanPath = attachment.url.split(/[?#]/, 1)[0]?.replace(/\\/g, "/") ?? "";
    const fromPath = cleanPath.split("/").pop();
    if (fromPath) return fromPath;
  }
  // Neutro a proposito: esta funcion ya no sirve solo para notas de voz, y un
  // xlsx llamado "audio-1" es peor que uno sin nombre.
  return `adjunto-${index + 1}`;
}

function safeFilename(filename: string): string {
  const extension = extname(filename).slice(0, 16);
  const stem = basename(filename, extension)
    .normalize("NFKD")
    .replace(/[^\w.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${stem || "adjunto"}${extension || ".bin"}`;
}

function stableInboundMediaPath(params: {
  event: QueryUserMessageEvent;
  attachment: { id?: string | number; name?: string; url: string };
  index: number;
  mediaDir: string;
}): string {
  const filename = safeFilename(originalFilename(params.attachment, params.index));
  const sourceKey = [
    params.event.client_msg_id,
    params.attachment.id === undefined ? "" : String(params.attachment.id),
    params.attachment.url,
    params.index,
  ].join("|");
  const digest = createHash("sha256").update(sourceKey).digest("hex").slice(0, 12);
  return join(params.mediaDir, `${params.event.client_msg_id}-${digest}-${filename}`);
}

function isDataUrl(value: string): boolean {
  return /^data:/i.test(value);
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function isLocalPath(value: string): boolean {
  if (!isAbsolute(value)) return false;
  return !/^[a-z][a-z0-9+.-]*:/i.test(value) || /^[a-z]:[\\/]/i.test(value);
}

function bufferForDataUrl(url: string): Buffer {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/is.exec(url);
  if (!match) throw new Error("Invalid data URL");
  const payload = decodeURIComponent(match[3] ?? "");
  return match[2] ? Buffer.from(payload, "base64") : Buffer.from(payload, "utf8");
}

/**
 * Baja el adjunto a disco sin pasarlo entero por memoria.
 *
 * Antes esto era un `arrayBuffer()`: un xlsx de 150 MB se convertia en un
 * Buffer de 150 MB antes de tocar el disco, y con varios adjuntos a la vez el
 * proceso del agente se iba al suelo. Con `pipeline` el pico es el del chunk.
 *
 * Se escribe en un temporal y se renombra al final: una descarga cortada a la
 * mitad dejaba un archivo truncado que el chequeo de existencia daba por bueno
 * en el turno siguiente, y el agente leia datos incompletos sin saberlo.
 */
async function downloadAttachmentToFile(
  url: string,
  destination: string,
): Promise<number> {
  const temporary = `${destination}.${randomUUID().slice(0, 8)}.part`;
  try {
    if (isDataUrl(url)) {
      await writeFile(temporary, bufferForDataUrl(url));
    } else if (isLocalPath(url)) {
      await copyFile(url, temporary);
    } else if (isHttpUrl(url)) {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(INBOUND_DOWNLOAD_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
      if (!response.body) throw new Error("Respuesta sin cuerpo");
      await pipeline(
        Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
        createWriteStream(temporary),
      );
    } else {
      throw new Error(`Unsupported media URL: ${url.slice(0, 80)}`);
    }
    await rename(temporary, destination);
    const written = await stat(destination);
    return written.size;
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Borra lo materializado hace mas de `QUERY_INBOUND_MEDIA_TTL_HOURS`.
 *
 * Nadie limpiaba este directorio: con adjuntos de pocos MB tardaba anios en
 * notarse, pero con archivos de 200 MB llena el disco del agente en semanas.
 */
async function cleanupInboundMedia(mediaDir: string, log?: QueryLog): Promise<void> {
  const cutoff = Date.now() - INBOUND_MEDIA_TTL_MS;
  const entries = await readdir(mediaDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(mediaDir, entry.name);
    try {
      const info = await stat(path);
      if (info.mtimeMs >= cutoff) continue;
      await unlink(path);
      log?.debug?.(`query_inbound_media_pruned path=${path} bytes=${info.size}`);
    } catch {
      // Otro turno pudo borrarlo primero: no es un error que valga reportar.
    }
  }
}

export async function materializeInboundMediaAttachments(
  event: QueryUserMessageEvent,
  options: { mediaDir?: string; log?: QueryLog } = {},
): Promise<QueryUserMessageEvent> {
  const attachments = event.data?.attachments ?? [];
  if (attachments.length === 0 || !attachments.some(needsLocalMaterialization)) return event;

  const mediaDir = options.mediaDir ?? DEFAULT_INBOUND_MEDIA_DIR;
  await mkdir(mediaDir, { recursive: true });
  await cleanupInboundMedia(mediaDir, options.log);

  // En serie y no con `Promise.all`: tres adjuntos grandes en paralelo son tres
  // descargas compitiendo por el mismo ancho de banda y disco, y ninguna de las
  // tres termina antes por eso.
  const enrichedAttachments: typeof attachments = [];
  for (const [index, attachment] of attachments.entries()) {
    if (!needsLocalMaterialization(attachment) || attachment.local_path) {
      enrichedAttachments.push(attachment);
      continue;
    }

    const localPath = stableInboundMediaPath({ event, attachment, index, mediaDir });
    try {
      const existing = await stat(localPath).catch(() => null);
      if (existing?.isFile() && existing.size > 0) {
        options.log?.debug?.(
          `query_inbound_media_materialized_existing msg=${event.client_msg_id} path=${localPath} bytes=${existing.size}`,
        );
        enrichedAttachments.push({
          ...attachment,
          local_path: localPath,
          size: attachment.size ?? existing.size,
        });
        continue;
      }

      const bytes = await downloadAttachmentToFile(attachment.url, localPath);
      options.log?.info?.(
        `query_inbound_media_materialized msg=${event.client_msg_id} attachment=${attachment.id ?? index} path=${localPath} bytes=${bytes}`,
      );
      enrichedAttachments.push({
        ...attachment,
        local_path: localPath,
        size: attachment.size ?? bytes,
      });
    } catch (error) {
      options.log?.warn?.(
        `query_inbound_media_materialize_failed msg=${event.client_msg_id} attachment=${attachment.id ?? index} url=${attachment.url} error=${String(error)}`,
      );
      enrichedAttachments.push(attachment);
    }
  }

  return {
    ...event,
    data: {
      ...event.data,
      attachments: enrichedAttachments,
    },
  };
}

function messageRequestsAudio(event: QueryUserMessageEvent): boolean {
  const content = event.content.toLowerCase();
  const asksForAudio =
    /\b(audio|voz|nota de voz|voice note|voice|habl[aá]me|responde(?:me)? en voz|m[aá]ndame .*voz)\b/i.test(
      content,
    );
  return asksForAudio || audioAttachments(event).length > 0;
}

export function rawBodyForAgent(event: QueryUserMessageEvent): string {
  if (event.content.trim()) return event.content.trim();
  if (audioAttachments(event).length > 0) return "[Nota de voz adjunta]";
  return "[Adjunto]";
}

/**
 * Que paso con la propuesta cuando la persona la cerro escribiendo.
 *
 * Sin esta linea el agente sigue creyendo que su propuesta espera aprobacion y
 * responde pidiendo que pulsen un boton que ya no esta.
 */
/**
 * La persona citó un mensaje concreto del hilo. Sin esto el agente ve una
 * respuesta suelta ("¿y sin impuestos?") y tiene que adivinar a qué se refiere.
 */
export function replyToLine(event: QueryUserMessageEvent): string {
  const reply = event.data?.reply_to;
  if (!reply || typeof reply !== "object" || !reply.id) return "";
  const target =
    reply.role === "assistant"
      ? "a tu propio mensaje"
      : `al mensaje de ${reply.author?.trim() || "otra persona"}`;
  const preview = reply.preview?.trim() ? `: «${reply.preview.trim()}»` : "";
  return (
    `La persona esta respondiendo ${target} (message_id=${reply.id})${preview}. ` +
    "Instruction: interpreta su mensaje como respuesta a ese mensaje citado y resuelve contra el las referencias como eso, ahi o lo anterior"
  );
}

function resolvedActionLine(event: QueryUserMessageEvent): string {
  const resolved = event.data?.resolved_action;
  if (!resolved) return "";
  const target = resolved.module_label ? ` en ${resolved.module_label}` : "";
  if (resolved.status === "applied") {
    if (resolved.decision === "cancel") {
      return `Query descarto tu propuesta${target} porque la persona lo pidio en este mensaje. No la vuelvas a proponer salvo que te lo pidan`;
    }
    const record = resolved.record_id ? ` (registro ${resolved.record_id})` : "";
    return `Query ya aplico tu propuesta${target}${record}: la persona la confirmo en este mensaje. Da el cambio por hecho y no vuelvas a proponerlo`;
  }
  if (resolved.status === "ambiguous") {
    const count = resolved.pending?.length ?? 0;
    return `La persona quiso ${resolved.decision === "cancel" ? "descartar" : "confirmar"} una propuesta, pero hay ${count} esperando y no se sabe cual. Preguntale cual antes de nada; siguen pendientes`;
  }
  if (resolved.status === "not_allowed") {
    return `La persona quiso confirmar la propuesta${target} pero no tiene permiso para aplicarla. Dile que la apruebe alguien con ese permiso; sigue pendiente`;
  }
  return `Query intento cerrar tu propuesta${target} con este mensaje y no pudo (${resolved.error ?? "error"}). No des el cambio por hecho: cuentaselo a la persona`;
}

function pendingRecordProposalLines(event: QueryUserMessageEvent): string[] {
  const proposals = event.data?.pending_record_proposals ?? [];
  if (!proposals.length) return [];
  const summaries = proposals.map((proposal) => {
    const target =
      proposal.record_id === null || proposal.record_id === undefined
        ? "registro nuevo"
        : `registro ${proposal.record_id}`;
    const fields = proposal.changed_fields?.length
      ? `; campos: ${proposal.changed_fields.join(", ")}`
      : "";
    const intent = proposal.intent?.trim() ? `; intencion: ${proposal.intent.trim()}` : "";
    return (
      `Propuesta pendiente: action_id=${proposal.action_id}; ` +
      `tool=${proposal.tool || "query_record_propose"}; ` +
      `modulo=${proposal.module || proposal.module_label || "desconocido"}; ` +
      `${target}${fields}${intent}`
    );
  });
  return [
    ...summaries,
    "Instruction: si la persona pide corregir una propuesta pendiente, vuelve a llamar la misma tool con su action_id y los datos corregidos. Query actualizara la misma tarjeta mientras siga pendiente; no le pidas descartarla ni crees otra propuesta. Para quitar campos anteriores de una propuesta individual usa replace_proposal=true y envia la version completa corregida",
  ];
}

const RESULT_STATUS: Record<string, string> = {
  queued: "en cola",
  running: "ejecutandose",
  executed: "terminada",
  failed: "fallida",
  conflict: "en conflicto",
  cancelled: "descartada",
  expired: "caducada",
};

const FOLLOW_UP_STATE: Record<string, string> = {
  awaiting_evidence: "esperando evidencia",
  validating: "validando evidencia",
  correcting: "corrigiendo evidencia",
  blocked: "bloqueado",
};

/**
 * Seguimientos abiertos de quien escribe. Asi un «ya la subi» se entiende aunque
 * el aviso no este en la memoria del chat; si la persona cito el aviso, el caso
 * ya viene en reply_to y no hay que adivinar.
 */
export function openFollowUpLines(event: QueryUserMessageEvent): string[] {
  const cases = event.data?.open_follow_ups ?? [];
  const quoted = event.data?.reply_to?.followup_case_id;
  if (!cases.length && !quoted) return [];
  const lines = cases.map((item) => {
    const parts = [
      `Seguimiento abierto: case_id=${item.case_id}`,
      `proceso=${item.process}`,
      `estado=${FOLLOW_UP_STATE[item.state] ?? item.state}`,
    ];
    if (item.pending) parts.push(`pendiente: ${item.pending}`);
    if (item.target_date) parts.push(`fecha objetivo: ${item.target_date}`);
    if (item.reason) parts.push(`motivo: ${item.reason}`);
    return parts.join("; ");
  });
  const which = quoted
    ? `La persona cito el aviso del seguimiento case_id=${quoted}: su mensaje es sobre ese caso.`
    : cases.length === 1
      ? "Si su mensaje habla de ese pendiente, es sobre ese caso."
      : "Tiene varios seguimientos abiertos: si no es claro a cual se refiere, preguntale antes de registrar nada; no lo asignes al azar.";
  return [
    ...lines,
    `Instruction: ${which} Una respuesta como «ya lo hice» no cierra nada: usa query_followups action=reply o action=check con ese case_id para que Query revise la evidencia, y cuentale el resultado real. ` +
      "Si Query pide verificar el documento (validating), revisalo tu y registra el resultado con action=verify.",
  ];
}

/** Como terminaron (o como van) las propuestas del canal que ya no estan pendientes. */
export function recentActionResultLines(event: QueryUserMessageEvent): string[] {
  const results = event.data?.recent_action_results ?? [];
  if (!results.length) return [];
  const lines = results.map((item) => {
    const parts = [
      `Resultado de propuesta: action_id=${item.action_id}`,
      `tipo=${item.action_type}`,
      `modulo=${item.module || item.module_label || "desconocido"}`,
      `estado=${RESULT_STATUS[item.status] ?? item.status}`,
    ];
    if (item.label) parts.push(`accion=${item.label}`);
    if (item.total) parts.push(`avance=${item.processed ?? 0}/${item.total}`);
    if (item.created) parts.push(`creados=${item.created}`);
    if (item.updated) parts.push(`actualizados=${item.updated}`);
    if (item.succeeded) parts.push(`ejecutados=${item.succeeded}`);
    if (item.failed) parts.push(`fallidos=${item.failed}`);
    if (item.record_count) parts.push(`registros=${item.record_count}`);
    if (item.errors?.length) parts.push(`primeros errores: ${item.errors.join(" / ")}`);
    if (item.message) parts.push(`motivo: ${item.message}`);
    if (item.intent?.trim()) parts.push(`intencion: ${item.intent.trim()}`);
    return parts.join("; ");
  });
  return [
    ...lines,
    "Instruction: estos son los resultados reales de tus propuestas recientes en este canal, segun Query. " +
      "Lo terminado ya esta hecho: no lo vuelvas a proponer ni lo recrees. " +
      "Lo que esta en cola o ejecutandose sigue corriendo: no lo repitas ni digas que fallo; informa el avance y espera. " +
      "Si algo fallo o quedo con fallidos, explica el motivo con estos datos antes de proponer una correccion",
  ];
}

export function bodyForAgent(event: QueryUserMessageEvent): string {
  const rawBody = rawBodyForAgent(event);
  const threadName = event.data?.thread_name || event.thread_id || "desconocido";
  const threadType = event.data?.thread_type || "desconocido";
  const sharedType = threadType === "general" || threadType === "topic";
  const privateThreadId = event.data?.sender?.private_thread_id;
  const audioLines = audioAttachments(event).flatMap((attachment, index) => {
    const transcript = attachmentTranscript(attachment);
    const filename = originalFilename(attachment, index);
    const duration = attachmentDuration(attachment);
    const fields = [
      `AudioAttachment ${index + 1}:`,
      `Filename: ${filename}`,
      `MediaType: ${attachment.mime_type || "audio/unknown"}`,
      attachment.local_path ? `LocalMediaPath: ${attachment.local_path}` : "",
      `MediaPath: ${attachment.url}`,
      isHttpUrl(attachment.url) ? `MediaUrl: ${attachment.url}` : "",
      duration ? `Duration: ${duration}` : "",
      transcript ? `Transcript: [system-generated] ${transcript}` : "",
      "Instruction: usa este audio como entrada directa del usuario e interpreta el audio y el texto escrito como partes de una sola consulta; no reemplaces ni ignores ninguno. Si LocalMediaPath existe, úsalo primero; si no, usa MediaUrl/MediaPath como fallback. No busques transcripts internos ni JSONL de sesión para entender este audio.",
    ].filter(Boolean);
    if (transcript) return [fields.join("\n")];
    return [
      [
        ...fields,
        "Transcript: no disponible; debes acceder al archivo local o a la URL remota para interpretar la nota de voz.",
      ].join("\n"),
    ];
  });
  const imageLines = imageAttachments(event).map((attachment, index) => {
    const filename = originalFilename(attachment, index);
    return [
      `ImageAttachment ${index + 1}:`,
      `Filename: ${filename}`,
      `MediaType: ${attachment.mime_type || "image/unknown"}`,
      attachment.local_path ? `LocalMediaPath: ${attachment.local_path}` : "",
      `MediaPath: ${attachment.url}`,
      isHttpUrl(attachment.url) ? `MediaUrl: ${attachment.url}` : "",
      "Instruction: interpreta esta imagen y el texto escrito como partes de una sola consulta; no reemplaces ni ignores ninguno. La imagen también llega adjunta al turno. Si no puedes verla directamente, abre LocalMediaPath o usa MediaUrl/MediaPath como fallback; si aun así no puedes leerla, dilo claramente.",
    ]
      .filter(Boolean)
      .join("\n");
  });
  const documentLines = documentAttachments(event).map((attachment, index) => {
    const filename = originalFilename(attachment, index);
    const size = typeof attachment.size === "number" ? attachment.size : 0;
    return [
      `DocumentAttachment ${index + 1}:`,
      `Filename: ${filename}`,
      `MediaType: ${attachment.mime_type || "application/octet-stream"}`,
      size > 0 ? `Size: ${formatAttachmentSize(size)}` : "",
      attachment.local_path ? `LocalPath: ${attachment.local_path}` : "",
      isHttpUrl(attachment.url) ? `MediaUrl: ${attachment.url}` : "",
      // Sin esto el agente ve la ruta y responde describiendo el archivo por su
      // nombre, sin abrirlo. Un xlsx es un zip de XML: hay que leerlo con
      // codigo, no de corrido.
      "Instruction: la persona te adjunto este archivo en este mensaje. Abrelo " +
        "desde LocalPath para responder; si es xlsx u otro formato binario, " +
        "leelo con codigo (openpyxl, pandas o equivalente) en vez de suponer su " +
        "contenido. Si no puedes abrirlo, dilo claramente en vez de responder " +
        "como si no hubiera llegado nada.",
      // El tamaño manda sobre la tecnica: `pandas.read_excel` sobre un archivo
      // de cientos de MB se lleva puesto el proceso, y el agente no tiene como
      // saberlo si solo ve una ruta.
      size > LARGE_ATTACHMENT_HINT_BYTES
        ? "Instruction: este archivo es grande. No lo cargues entero en memoria " +
          "ni lo vuelques al contexto: leelo en streaming o por consultas " +
          "(openpyxl en read_only, DuckDB, polars o equivalente), trabaja sobre " +
          "agregados y muestras, y si tienes que entregar un resultado visual " +
          "genera un archivo y subelo en vez de imprimir filas."
        : "",
    ]
      .filter(Boolean)
      .join("\n");
  });

  const context = [
    `Canal actual: ${threadName}`,
    `Tipo de canal: ${threadType}${sharedType ? " compartido" : ""}`,
    privateThreadId ? `Canal privado del remitente: ${privateThreadId}` : "",
    event.data?.sender?.type === "support" &&
    event.data?.delegated_auth?.external_account_identity?.id !== undefined &&
    event.data?.delegated_auth?.external_account_identity?.id !==
      event.data?.delegated_auth?.identity?.id
      ? `Soporte administrativo: para Google y otras cuentas externas, este ` +
        `turno esta autorizado contra el perfil de ${
          event.data.delegated_auth.external_account_identity.display_name ??
          event.data.delegated_auth.external_account_identity.username ??
          "la persona propietaria de este privado"
        }; no pidas vincular la cuenta al perfil del administrador. Si creas ` +
        `una tarea programada desde este privado, Query conservara al ` +
        `administrador como creador y la ejecutara en nombre de esa persona`
      : "",
    replyToLine(event),
    resolvedActionLine(event),
    ...pendingRecordProposalLines(event),
    ...recentActionResultLines(event),
    ...openFollowUpLines(event),
    ...audioLines,
    ...imageLines,
    ...documentLines,
  ]
    .filter(Boolean)
    .join(". ");
  const scheduledDeliveryHint =
    `\n\n[Autorización de tareas Query: usa query_cron_manage para listar, consultar, crear, actualizar, eliminar o ejecutar tareas programadas. ` +
    `Para eliminar usa action=remove con el job_id real; para pausar usa action=update con patch.enabled=false. No sustituyas eliminar por desactivar. ` +
    `La herramienta fuerza sessionTarget=isolated, valida el destino y conserva la identidad del creador. ` +
    `No uses openclaw cron add/edit por CLI: no captura el turno autorizado. ` +
    `Query conserva la identidad del creador separada del destino y resuelve internamente la autenticación y thread_id al ejecutar. ` +
    `No incluyas thread_id en el prompt ni enlaces la ejecución a una sesión humana. ` +
    `Para reparar varios cron sin autorización, enuméralos con action=list, inspecciónalos con action=get y usa action=update_many desde un turno autorizado de su creador, sin recrearlos. ` +
    `Para validarlos inmediatamente usa action=run; esta acción resincroniza al creador antes de forzar la ejecución.]` +
    `\n\n[Destino de tareas programadas: el canal actual autorizado es ` +
    `thread_id=${event.thread_id ?? event.data?.thread_id ?? "desconocido"}. ` +
    `Si el usuario pide publicar aqui, en este canal, o la automatizacion es ` +
    `tematica para este topic, conserva el canal actual como destino directamente y NO llames ` +
    `query_delivery_targets. Solo si pide un canal diferente, no ` +
    `adivines ni reutilices el destino de otra sesion: usa directamente ` +
    `query_delivery_targets antes de crear o mover el cron y copia exactamente ` +
    `el thread_id y query_account_id autorizados que devuelve. Un admin puede ` +
    `elegir otros canales del mismo agente; un usuario normal solo los ` +
    `destinos que la herramienta le autorice. ` +
    (privateThreadId
      ? `Usa el canal privado ${privateThreadId} solo si el usuario pide ` +
        `expresamente una entrega personal o privada. No interpretes la mera ` +
        `existencia de un canal privado como señal de que la tarea es personal. `
      : "") +
    `La palabra "otro" referida a otro cron, watchdog o tarea NO significa ` +
    `otro canal. Si el destino es realmente ambiguo, preguntalo antes de crear la tarea.]`;
  const audioHint = messageRequestsAudio(event)
    ? "\n\n[Respuesta de audio en Query: Query puede convertir tu respuesta final a una nota de voz reproducible. Responde normalmente con el contenido; no digas que no tienes herramienta de audio.]"
    : "";
  const questionHint =
    "\n\n[Preguntas interactivas Query: para pedir una aclaracion o decision usa query_question_ask, " +
    "NO request_user_input_async ni request_user_input: esas herramientas nativas se entregan como texto sin controles en este canal. " +
    "Descubre query_question_ask por nombre si esta diferida. Usa el thread_id autorizado de este turno, " +
    "idempotency_key estable, prompt y mode=single para alternativas excluyentes o multiple para varias respuestas, " +
    "con 2 a 12 opciones {id,label}; text para respuesta abierta. No preselecciones. " +
    "awaiting_answer significa tarjeta publicada, no respondida: espera la respuesta humana antes de actuar sobre esa decision. " +
    "No repitas las opciones como vinetas ni conviertas listas informativas en preguntas. " +
    "Si la herramienta falla, informa el bloqueo real sin simular controles; no sustituye aprobaciones ni sirve para secretos.]";
  return `${rawBody}\n\n[Contexto de Query: ${context}]${scheduledDeliveryHint}${audioHint}${questionHint}`;
}

export function mediaForAgent(event: QueryUserMessageEvent) {
  return (event.data?.attachments ?? []).map((attachment) => ({
    // OpenClaw usa estas rutas y tipos alineados para construir un único turno
    // multimodal. `transcribed` evita volver a transcribir un audio cuando
    // Query ya envió la transcripción que bodyForAgent incluye arriba.
    path: attachment.local_path,
    url: attachment.url,
    contentType: attachment.mime_type,
    kind: mediaKind(attachment.kind),
    transcribed: isAudioAttachment(attachment)
      ? Boolean(attachmentTranscript(attachment))
      : undefined,
    messageId: attachment.id === undefined ? undefined : String(attachment.id),
  }));
}

export async function dispatchQueryMessage(params: {
  cfg: QueryConfig;
  account: ResolvedQueryAccount;
  event: QueryUserMessageEvent;
  threadId: string;
  abortSignal?: AbortSignal;
  isStopRequested?: () => boolean;
  onRunStarted?: (target: { sessionKey: string; runId: string }) => void;
  onProgress?: (detail: string) => void;
  onActivity?: (activity: QueryAgentActivity) => void;
  /** Borrador publico acumulado; nunca incluye el reasoning privado. */
  onPartialReply?: (text: string) => void;
  log?: QueryLog;
  /** Interno: una recuperacion nunca vuelve a abrir otra recuperacion. */
  recoveryAttempt?: boolean;
  /** Permite ejecutar la recuperacion sin repetir herramientas ni acciones. */
  toolsAllow?: string[];
  /** Pre-resolved by the socket so activity and execution use one decision. */
  effort?: EffortResolution;
}): Promise<QueryAgentResult> {
  const core = getQueryRuntime();
  const { cfg, account, threadId } = params;
  const event = await materializeInboundMediaAttachments(params.event, { log: params.log });
  params.abortSignal?.throwIfAborted();
  const peerId = threadId || account.accountId;
  const threadType = event.data?.thread_type;
  const sender = event.data?.sender;
  const senderId =
    sender?.id === undefined || sender?.id === null
      ? "query-user"
      : String(sender.id);
  const senderName = sender?.name?.trim() || "Query user";
  const conversationKind = threadType === "private" ? "direct" : "group";
  const route = core.channel.routing.resolveAgentRoute({
    cfg,
    channel: CHANNEL_ID,
    accountId: account.accountId,
    peer: { kind: conversationKind, id: peerId },
  });
  if (event.data?.delegated_auth?.token && event.client_msg_id) {
    // Additive: legacy stores and tool contracts remain available.
    rememberExternalContext({ sessionKey: route.sessionKey, senderId,
      threadId: String(event.thread_id ?? event.data?.thread_id ?? peerId),
      queryAccountId: account.accountId, socketUrl: account.url, agentToken: account.token,
      clientMsgId: event.client_msg_id, auth: event.data.delegated_auth });
  }
  const rawBody = rawBodyForAgent(event);
  const body = bodyForAgent(event);
  const effort = params.effort ?? resolveEffortMode({
    configuredMode: event.data?.effort_mode ?? account.effortMode,
    content: event.content,
    actionType: typeof event.data?.action_type === "string" ? event.data.action_type : undefined,
    riskSignals: Array.isArray(event.data?.risk_signals)
      ? event.data.risk_signals.filter((value): value is string => typeof value === "string")
      : undefined,
  });
  const policy = effortInstruction(effort.effectiveMode);
  // Query solo entrega un segundo turno mientras hay uno activo cuando la
  // persona pulsa "Intervenir ahora". La directiva hace explicita esa decision
  // aun si la configuracion global de OpenClaw usa otro modo de cola. Los
  // mensajes normales no llevan directiva: Query ya los serializo y OpenClaw
  // debe tratarlos como el turno base, sin recordar ``steer`` en la sesion.
  const deliveryPolicy = QUERY_DELIVERY_POLICY;
  const agentBody =
    event.data?.delivery_mode === "intervene"
      ? `/queue steer\n${body}\n\n${policy}\n${deliveryPolicy}`
      : `${body}\n\n${policy}\n${deliveryPolicy}`;
  const ctxPayload = buildChannelInboundEventContext({
    channel: CHANNEL_ID,
    accountId: route.accountId,
    messageId: event.client_msg_id,
    timestamp: Date.now(),
    from: `query:${peerId}`,
    sender: { id: senderId, name: senderName },
    conversation: {
      kind: conversationKind,
      id: peerId,
      label: event.data?.thread_name?.trim() || "Query",
    },
    route: {
      agentId: route.agentId,
      accountId: route.accountId,
      routeSessionKey: route.sessionKey,
    },
    reply: {
      to: peerId,
      originatingTo: peerId,
    },
    message: {
      body: rawBody,
      bodyForAgent: agentBody,
      rawBody,
      commandBody: agentBody,
    },
    media: mediaForAgent(event),
    access: {
      commands: { authorized: true },
      mentions: { canDetectMention: false, wasMentioned: true },
    },
  });

  const texts: string[] = [];
  const mediaUrls: string[] = [];
  const storePath = core.channel.session.resolveStorePath(cfg.session?.store, {
    agentId: route.agentId,
  });

  let runId: string | undefined;
  let lastAssistantText = "";
  let toolCalls = 0;
  let loggedControlAnnotation = false;
  const seenToolStarts = new Set<string>();
  const publicText = (text: string): string => {
    const sanitized = stripOpenClawControlAnnotations(text);
    if (sanitized !== text && !loggedControlAnnotation) {
      loggedControlAnnotation = true;
      params.log?.info?.(
        `query_control_annotation_filtered msg=${event.client_msg_id} kind=fast_mode`,
      );
    }
    return sanitized;
  };
  // Final-only chat: progress remains activity metadata, never a chat draft.
  const emitPublicDraft = (_value: unknown) => {};
  const unsubscribe = onAgentEvent((agentEvent) => {
    if (agentEvent.sessionKey !== route.sessionKey) return;
    if (agentEvent.agentId && agentEvent.agentId !== route.agentId) return;
    const phase = boundedText(agentEvent.data.phase, 32)?.toLowerCase();
    if (!runId) {
      if (agentEvent.stream !== "lifecycle" || phase !== "start") return;
      runId = agentEvent.runId;
      pinExternalRun(runId, route.sessionKey, senderId, account.accountId);
    }
    if (agentEvent.runId !== runId) return;
    if (agentEvent.stream === "tool") {
      const phase = boundedText(agentEvent.data.phase ?? agentEvent.data.state, 32)?.toLowerCase();
      const callId = boundedText(agentEvent.data.toolCallId ?? agentEvent.data.tool_call_id, 100);
      const signature = callId ?? `${boundedText(agentEvent.data.toolName ?? agentEvent.data.tool, 64) ?? "tool"}:${toolCalls}`;
      if ((phase === "start" || phase === "begin") && !seenToolStarts.has(signature)) {
        seenToolStarts.add(signature);
        toolCalls += 1;
      }
    }
    if (agentEvent.stream === "assistant") {
      const streamedText =
        typeof agentEvent.data.text === "string"
          ? publicText(agentEvent.data.text).trim()
          : "";
      if (streamedText) lastAssistantText = streamedText;
    }
    if (agentEvent.stream === "item") {
      const itemKind = boundedText(agentEvent.data.kind, 32)?.toLowerCase();
      if (itemKind === "preamble" || itemKind === "commentary") {
        emitPublicDraft(
          firstPersonProgress(
            agentEvent.data.progressText ??
              agentEvent.data.progress_text ??
              agentEvent.data.summary,
            240,
          ),
        );
      }
    }
    if (agentEvent.stream === "plan") {
      emitPublicDraft(
        firstPersonProgress(
          agentEvent.data.explanation ?? agentEvent.data.title ?? agentEvent.data.summary,
          240,
        ),
      );
    }
    const activity = activityFromAgentEvent(agentEvent);
    if (activity) params.onActivity?.({ ...activity, runId });
  });

  try {
    const turnResult = await core.channel.inbound.dispatchReply({
      cfg,
      channel: CHANNEL_ID,
      accountId: account.accountId,
      agentId: route.agentId,
      routeSessionKey: route.sessionKey,
      storePath,
      ctxPayload,
      recordInboundSession: core.channel.session.recordInboundSession,
      dispatchReplyWithBufferedBlockDispatcher:
        core.channel.reply.dispatchReplyWithBufferedBlockDispatcher,
      delivery: {
        deliver: async (payload) => {
          const deliveredText = publicText(payload.text ?? "").trim();
          if (deliveredText) {
            texts.push(deliveredText);
            params.onProgress?.("El agente generó parte de la respuesta");
            params.onActivity?.({ kind: "finalizing", runId });
          }
          mediaUrls.push(...(payload.mediaUrls ?? []));
          if (payload.mediaUrl) mediaUrls.push(payload.mediaUrl);
        },
        onError: (error, info) => {
          params.onProgress?.(`Error de entrega ${info.kind}: ${String(error)}`);
        },
      },
      replyPipeline: {},
      replyOptions: {
        abortSignal: params.abortSignal,
        onAgentRunStart: (ownedRunId) => {
          params.onRunStarted?.({ sessionKey: route.sessionKey, runId: ownedRunId });
        },
        sourceReplyDeliveryMode: "automatic",
        ...effortRunOptions(effort.effectiveMode),
        // Effort controls latency, not authorization. Keep tools available even
        // for greetings/short turns: they may include attachments or follow-ups.
        // Do not emit routine commentary as separate chat messages.
        commentaryProgressEnabled: false,
        // Query presenta estos eventos en su propia linea de actividad. Al
        // suprimir el texto tecnico por defecto, OpenClaw exige habilitar
        // expresamente los callbacks publicos para que no queden bloqueados.
        suppressDefaultToolProgressMessages: true,
        suppressToolProgressMessages: true,
        allowToolLifecycleWhenProgressHidden: true,
        allowProgressCallbacksWhenSourceDeliverySuppressed: true,
        onPartialReply: (payload) => {
          emitPublicDraft(payload.text);
        },
        onToolStart: (tool) => {
          const toolName = boundedText(tool.name, 64);
          params.onActivity?.({
            ...activityForTool(toolName, false),
            toolName,
            runId,
            source: "tool",
          });
        },
        onItemEvent: (item) => {
          const itemKind = boundedText(item.kind, 32)?.toLowerCase();
          const commentary = firstPersonProgress(item.progressText ?? item.summary, 240);
          if (commentary) {
            emitPublicDraft(commentary);
            params.onActivity?.({
              kind: "reasoning_summary",
              label: commentary,
              runId,
              source: itemKind === "preamble" ? "commentary" : "item",
            });
            return;
          }
          if (itemKind === "preamble" || itemKind === "commentary") return;
          const toolName = boundedText(item.name, 64);
          if (toolName) {
            const phase = boundedText(item.phase ?? item.status, 24)?.toLowerCase();
            const finished = phase === "end" || phase === "done" || phase === "complete";
            params.onActivity?.({
              ...activityForTool(toolName, finished),
              toolName,
              runId,
              source: "tool",
            });
          }
        },
        onPlanUpdate: (plan) => {
          const summary = firstPersonProgress(plan.explanation ?? plan.title, 240);
          if (summary) {
            emitPublicDraft(summary);
            params.onActivity?.({
              kind: "reasoning_summary",
              label: summary,
              runId,
              source: "plan",
            });
          }
        },
      },
      toolsAllow: params.toolsAllow,
      record: {
        onRecordError: (error) => {
          params.onProgress?.(`No se pudo registrar la sesión: ${String(error)}`);
        },
      },
      messageId: event.client_msg_id,
    });

    const rawDispatchResult =
      turnResult && turnResult.dispatched ? turnResult.dispatchResult : undefined;
    // A cancelled dispatch must never become an automatic recovery turn.
    params.abortSignal?.throwIfAborted();
    if (params.isStopRequested?.()) throw new Error("query_user_stop");
    const diagnostics: QueryDispatchDiagnostics = {
      toolCalls,
      contextChars: agentBody.length,
      effortModeConfigured: effort.configuredMode,
      effortModeEffective: effort.effectiveMode,
      effortEscalated: effort.escalated,
      effortEscalationReason: effort.reason,
      ...(rawDispatchResult
      ? {
          queuedFinal: rawDispatchResult.queuedFinal,
          counts: rawDispatchResult.counts,
          failedCounts: rawDispatchResult.failedCounts,
          sourceReplyDeliveryMode: rawDispatchResult.sourceReplyDeliveryMode,
          observedReplyDelivery: rawDispatchResult.observedReplyDelivery,
          noVisibleReplyFallbackEligible:
            rawDispatchResult.noVisibleReplyFallbackEligible,
          beforeAgentRunBlocked: rawDispatchResult.beforeAgentRunBlocked,
        }
      : {}),
    };
    const deliveredText = publicText(texts.join("\n\n")).trim();
    const streamedFallback =
      lastAssistantText && !isSilentReplyText(lastAssistantText)
        ? publicText(lastAssistantText).trim()
        : "";
    const text = deliveredText || streamedFallback;
    const visibleMedia = uniqueNonEmpty(mediaUrls);

    const proactiveSends = takeProactiveSends(runId);
    if (!text && visibleMedia.length === 0 && proactiveSends.length > 0) {
      // Envio a otra persona o canal sin respuesta propia: se cuenta lo que
      // paso de verdad, sin otra corrida del modelo que pueda negarlo.
      return {
        text: proactiveSendSummary(proactiveSends),
        mediaUrls: [],
        diagnostics: { ...diagnostics, recoveredFromEmptyReply: true },
      };
    }

    if (
      !text &&
      visibleMedia.length === 0 &&
      !params.recoveryAttempt &&
      event.data?.delivery_mode !== "intervene"
    ) {
      params.log?.warn?.(
        `query_empty_reply_recovery msg=${event.client_msg_id} diagnostics=${JSON.stringify(diagnostics ?? {})}`,
      );
      const recovery = await dispatchQueryMessage({
        ...params,
        event: {
          ...event,
          content:
            "El turno anterior termino sin entregar una respuesta visible. No repitas herramientas, consultas ni acciones. Usando solamente los resultados que ya estan en esta conversacion, responde ahora a la solicitud original con una conclusion breve y visible. Si no fue posible terminarla, explica concretamente que falto.",
          client_msg_id: `${event.client_msg_id}:visible-recovery`,
          data: {
            ...(event.data ?? {}),
            attachments: [],
            delivery_mode: "normal",
          },
        },
        recoveryAttempt: true,
        toolsAllow: [],
        effort: resolveEffortMode({
          configuredMode: effort.effectiveMode,
          content: event.content,
          riskSignals: [...effort.signals, "tool_failure"],
        }),
      });
      return {
        ...recovery,
        diagnostics: {
          ...(recovery.diagnostics ?? diagnostics),
          recoveredFromEmptyReply: Boolean(
            recovery.text.trim() || recovery.mediaUrls.length,
          ),
        },
      };
    }

    return {
      text,
      mediaUrls: visibleMedia,
      diagnostics,
    };
  } finally {
    unsubscribe();
  }
}
