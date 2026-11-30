import {
  createChannelPluginBase,
  createChatChannelPlugin,
  type ChannelPlugin,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/channel-core";
import { inspectQueryAccount, listQueryAccountIds, resolveQueryAccount } from "./config.js";
import { queryAttachmentForMediaSource, queryAttachmentForMediaUrl } from "./media.js";
import {
  isUnsafeArtifactReference,
  rewritePrivateArtifactLinks,
} from "./private-links.js";
import {
  botIdFromSocketUrl,
  isLocalArtifactPath,
  queryOutboundUploadUrlFor,
  uploadOutboundArtifactToQuery,
} from "./query-upload.js";
import {
  isPersonTarget,
  isResolvableTarget,
  resolveQueryOutboundThread,
} from "./outbound-thread.js";
import { getQueryRuntime } from "./runtime.js";
import {
  CHANNEL_ID,
  DEFAULT_ACCOUNT_ID,
  type QueryOutboundEvent,
  type QueryConfig,
  type ResolvedQueryAccount,
} from "./types.js";

async function resolveAccountForOutbound(
  cfg: QueryConfig,
  accountId: string,
): Promise<ResolvedQueryAccount | undefined> {
  const { getQueryAccountForUpload } = await import("./socket.js");
  const liveAccount = getQueryAccountForUpload(accountId);
  if (liveAccount) return liveAccount;
  const configuredAccount = resolveQueryAccount(cfg, accountId);
  return configuredAccount.configured ? configuredAccount : undefined;
}

function newOutboundClientMsgId(deliveryQueueId?: string): string {
  if (deliveryQueueId?.trim()) return deliveryQueueId.trim();
  return `openclaw-outbound-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function uploadTargetForOutbound(to: string, threadId?: string | number | null): string {
  // An explicit private recipient wins over an inherited source conversation.
  if (/^(user:|username:|direct:)/i.test(to.trim())) return to.trim();
  if (threadId !== undefined && threadId !== null && String(threadId).trim()) {
    return String(threadId).trim();
  }
  const target = to.trim();
  const channelMatch = target.match(/^channel:(\d+)$/i);
  return channelMatch?.[1] ?? target;
}

/**
 * Un envio outbound no nace de un turno, asi que no hay credencial delegada:
 * el archivo se sube con la credencial de emparejamiento del agente y viaja con
 * la url oficial. Mandar la ruta del workspace producia un enlace que Query no
 * puede servir y que el navegador resolvia contra su propio dominio.
 */
async function resolveOutboundAttachment(
  cfg: QueryConfig,
  accountId: string | null | undefined,
  to: string,
  threadId: string | number | null | undefined,
  mediaUrl: string,
  options: { audioAsVoice?: boolean; forceDocument?: boolean },
) {
  const localPath = isLocalArtifactPath(mediaUrl);
  const unsafeReference = isUnsafeArtifactReference(mediaUrl);
  if (!localPath && !unsafeReference) {
    return queryAttachmentForMediaSource(mediaUrl, options);
  }
  const account = await resolveAccountForOutbound(cfg, accountId ?? DEFAULT_ACCOUNT_ID);
  const botId = account ? botIdFromSocketUrl(account.url) : "";
  if (!account || !botId) {
    // Sin credencial no se degrada a una ruta local o privada que el navegador
    // no puede abrir. El texto del outbound se conserva en el caller.
    return undefined;
  }
  const upload = async (path: string) =>
    uploadOutboundArtifactToQuery({
      uploadUrl: queryOutboundUploadUrlFor(account.url, botId),
      token: account.token,
      to: uploadTargetForOutbound(to, threadId),
      path,
      attachment: queryAttachmentForMediaUrl(path, options),
    });
  if (localPath) return upload(mediaUrl);
  const rewritten = await rewritePrivateArtifactLinks({ text: mediaUrl, upload });
  return rewritten.attachments[0];
}

async function rewritePrivateLinksForOutbound(
  cfg: QueryConfig,
  accountId: string,
  to: string,
  threadId: string | number | null | undefined,
  text: string,
) {
  if (!text) return { text, attachments: [] };
  const account = await resolveAccountForOutbound(cfg, accountId);
  const botId = account ? botIdFromSocketUrl(account.url) : "";
  return rewritePrivateArtifactLinks({
    text,
    upload: async (path) => {
      if (!account || !botId) throw new Error("Query outbound upload is unavailable.");
      return uploadOutboundArtifactToQuery({
        uploadUrl: queryOutboundUploadUrlFor(account.url, botId),
        token: account.token,
        to: uploadTargetForOutbound(to, threadId),
        path,
        attachment: queryAttachmentForMediaUrl(path),
      });
    },
  });
}

function safeExistingOutboundAttachments(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    if (!candidate || typeof candidate !== "object") return [];
    const attachment = candidate as Record<string, unknown>;
    const url = typeof attachment.url === "string" ? attachment.url : "";
    if (!url || isUnsafeArtifactReference(url)) return [];
    const { local_path: _localPath, ...safeAttachment } = attachment;
    return [safeAttachment];
  });
}

export async function sendOutboundEvent(params: {
  cfg: QueryConfig;
  accountId?: string | null;
  to: string;
  text: string;
  threadId?: string | number | null;
  deliveryQueueId?: string;
  data?: Record<string, unknown>;
}) {
  const accountId = params.accountId?.trim() || DEFAULT_ACCOUNT_ID;
  if (isPersonTarget(params.to)) {
    // A una persona se le escribe en su hilo con este agente: se pregunta cual
    // es antes de enviar, para que el aviso quede en la misma conversacion de
    // la respuesta y para fallar si Query no lo encuentra.
    const account = await resolveAccountForOutbound(params.cfg, accountId);
    if (!account) throw new Error("Query outbound account is unavailable.");
    const thread = await resolveQueryOutboundThread(account, params.to);
    params = {...params, threadId: thread.threadId};
  } else if (/^direct:/i.test(params.to.trim())) {
    params = {...params, threadId: params.to.trim()};
  }
  const { sendQueryOutboundEvent } = await import("./socket.js");
  const rewritten = await rewritePrivateLinksForOutbound(
    params.cfg,
    accountId,
    params.to,
    params.threadId,
    params.text,
  );
  const clientMsgId = newOutboundClientMsgId(params.deliveryQueueId);
  const existingAttachments = safeExistingOutboundAttachments(params.data?.attachments);
  const attachments = [...existingAttachments, ...rewritten.attachments];
  const { attachments: _unsafeAttachments, ...safeData } = params.data ?? {};
  const hadAttachmentCandidates = Array.isArray(params.data?.attachments)
    && params.data.attachments.length > 0;
  const content =
    rewritten.text.trim() ||
    (hadAttachmentCandidates && attachments.length === 0
      ? "No pude adjuntar el archivo generado. Intenta nuevamente."
      : rewritten.text);
  const event: QueryOutboundEvent = {
    type: "message",
    role: "assistant",
    content,
    client_msg_id: clientMsgId,
    thread_id: String(params.threadId ?? params.to),
    data: {
      source: "openclaw_outbound",
      to: params.to,
      ...(params.threadId === undefined || params.threadId === null
        ? {}
        : { thread_id: String(params.threadId) }),
      ...safeData,
      ...(attachments.length > 0 ? { attachments } : {}),
    },
  };
  try {
    sendQueryOutboundEvent(accountId, event);
  } catch (error) {
    const account = await resolveAccountForOutbound(params.cfg, accountId);
    if (!account) throw error;
    const { sendQueryOutboundEventDirect } = await import("./outbound-direct.js");
    await sendQueryOutboundEventDirect(account, event);
  }
  return {
    channel: CHANNEL_ID,
    messageId: clientMsgId,
    chatId: params.to,
    conversationId:
      params.threadId === undefined || params.threadId === null ? params.to : String(params.threadId),
    timestamp: Date.now(),
    meta: { accountId },
  };
}

type ResolveThread = typeof resolveQueryOutboundThread;
type ResolveRoute = (params: {
  cfg: OpenClawConfig;
  channel: string;
  accountId: string;
  peer: { kind: "direct" | "group"; id: string };
}) => { sessionKey: string };

/**
 * Conversacion de OpenClaw donde queda un envio que inicia el agente.
 *
 * Sin esto OpenClaw armaba la clave con el destino tal cual (`user:13` ->
 * `query:direct:13`), distinta de la del hilo por donde entra la respuesta
 * (`query:direct:149`). Se usa la misma ruta que el inbound: tipo y numero del
 * hilo de Query.
 */
export async function resolveQueryOutboundSessionRoute(
  params: { cfg: OpenClawConfig; accountId?: string | null; target: string },
  deps: { resolveThread?: ResolveThread; resolveRoute?: ResolveRoute } = {},
) {
  const target = params.target.trim();
  if (!isResolvableTarget(target)) return null;
  const accountId = params.accountId?.trim() || DEFAULT_ACCOUNT_ID;
  const account = await resolveAccountForOutbound(params.cfg as QueryConfig, accountId);
  if (!account) return null;
  let thread;
  try {
    thread = await (deps.resolveThread ?? resolveQueryOutboundThread)(account, target);
  } catch {
    // El envio falla por su lado con el motivo; aqui solo no se inventa ruta.
    return null;
  }
  const kind: "direct" | "group" = thread.threadType === "private" ? "direct" : "group";
  const peer = { kind, id: thread.threadId };
  const resolveRoute = deps.resolveRoute ??
    ((input: Parameters<ResolveRoute>[0]) => getQueryRuntime().channel.routing.resolveAgentRoute(input));
  const route = resolveRoute({ cfg: params.cfg, channel: CHANNEL_ID, accountId, peer });
  return {
    sessionKey: route.sessionKey,
    baseSessionKey: route.sessionKey,
    recipientSessionExact: true as const,
    peer,
    chatType: kind,
    from: `query:${thread.threadId}`,
    to: thread.threadId,
  };
}

export const queryPlugin: ChannelPlugin<ResolvedQueryAccount> =
  createChatChannelPlugin<ResolvedQueryAccount>({
    base: ({
      ...createChannelPluginBase({
        id: CHANNEL_ID,
        meta: {
          id: CHANNEL_ID,
          label: "Query",
          selectionLabel: "Query (Web/Flutter)",
          docsPath: "/channels/query",
          blurb: "Connect OpenClaw to Query web and Flutter messaging.",
        },
        capabilities: {
          chatTypes: ["direct", "group"],
          media: true,
        },
        config: {
          listAccountIds: (cfg: OpenClawConfig) => listQueryAccountIds(cfg as QueryConfig),
          resolveAccount: (cfg: OpenClawConfig, accountId?: string | null) =>
            resolveQueryAccount(cfg as QueryConfig, accountId),
          inspectAccount: (cfg: OpenClawConfig, accountId?: string | null) =>
            inspectQueryAccount(resolveQueryAccount(cfg as QueryConfig, accountId)),
        },
        setup: {
          applyAccountConfig: ({ cfg, accountId, input }) => {
            const resolvedAccountId = accountId?.trim() || DEFAULT_ACCOUNT_ID;
            const current = (cfg.channels as Record<string, unknown> | undefined)?.query;
            const currentQuery =
              typeof current === "object" && current !== null
                ? (current as Record<string, unknown>)
                : {};
            if (resolvedAccountId !== DEFAULT_ACCOUNT_ID || currentQuery.accounts) {
              const currentAccounts =
                typeof currentQuery.accounts === "object" && currentQuery.accounts !== null
                  ? (currentQuery.accounts as Record<string, unknown>)
                  : {};
              const currentAccount = currentAccounts[resolvedAccountId];
              return {
                ...cfg,
                channels: {
                  ...cfg.channels,
                  query: {
                    ...currentQuery,
                    accounts: {
                      ...currentAccounts,
                      [resolvedAccountId]: {
                        ...(typeof currentAccount === "object" && currentAccount !== null
                          ? currentAccount
                          : {}),
                        ...input,
                      },
                    },
                  },
                },
              };
            }
            return {
              ...cfg,
              channels: {
                ...cfg.channels,
                query: {
                  ...currentQuery,
                  ...input,
                },
              },
            };
          },
        },
      }),
      capabilities: {
        chatTypes: ["direct", "group"],
        media: true,
      },
      reload: { configPrefixes: ["channels.query"] },
      gateway: {
        startAccount: async (ctx) => {
          if (!ctx.account.enabled) return;
          if (!ctx.account.configured) {
            throw new Error(
              "Query is not configured: set channels.query.url and provide its token in the URL, channels.query.token, or QUERY_OPENCLAW_TOKEN.",
            );
          }
          const [{ runPassiveAccountLifecycle }, { QuerySocketMonitor }] = await Promise.all([
            import("openclaw/plugin-sdk/channel-outbound"),
            import("./socket.js"),
          ]);
          await runPassiveAccountLifecycle({
            abortSignal: ctx.abortSignal,
            start: async () => {
              const monitor = new QuerySocketMonitor({
                cfg: ctx.cfg as QueryConfig,
                account: ctx.account,
                runtime: ctx.runtime,
                abortSignal: ctx.abortSignal,
                log: ctx.log,
                getStatus: ctx.getStatus,
                setStatus: ctx.setStatus,
              });
              await monitor.start();
              return monitor;
            },
            stop: async (monitor) => monitor.stop(),
          });
        },
      },
      messaging: {
        resolveOutboundSessionRoute: (params) => resolveQueryOutboundSessionRoute(params),
      },
    } as ChannelPlugin<ResolvedQueryAccount>),
    threading: { topLevelReplyToMode: "off" },
    outbound: {
      deliveryMode: "direct",
      deliveryCapabilities: {
        durableFinal: {
          text: true,
          media: true,
          thread: true,
          batch: false,
        },
      },
      resolveTarget: ({ to }) => {
        const target = to?.trim();
        if (!target) return { ok: false, error: new Error("Query outbound target is required.") };
        return { ok: true, to: target };
      },
      sendText: async (ctx) =>
        sendOutboundEvent({
          cfg: ctx.cfg as QueryConfig,
          accountId: ctx.accountId,
          to: ctx.to,
          text: ctx.text,
          threadId: ctx.threadId,
          deliveryQueueId: ctx.deliveryQueueId,
        }),
      sendMedia: async (ctx) => {
        const attachment = ctx.mediaUrl
          ? await resolveOutboundAttachment(
              ctx.cfg as QueryConfig,
              ctx.accountId,
              ctx.to,
              ctx.threadId,
              ctx.mediaUrl,
              {
                audioAsVoice: ctx.audioAsVoice,
                forceDocument: ctx.forceDocument,
              },
            ).catch(() => undefined)
          : undefined;
        const text =
          ctx.text?.trim() ||
          (ctx.mediaUrl && !attachment
            ? "No pude adjuntar el archivo generado. Intenta nuevamente."
            : ctx.text);
        return sendOutboundEvent({
          cfg: ctx.cfg as QueryConfig,
          accountId: ctx.accountId,
          to: ctx.to,
          text,
          threadId: ctx.threadId,
          deliveryQueueId: ctx.deliveryQueueId,
          data: attachment ? { attachments: [attachment] } : undefined,
        });
      },
    },
  });
