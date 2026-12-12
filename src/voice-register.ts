/**
 * Wires Query voice into the Gateway process:
 * - hooks that bind every Talk consult run to its Query actor (always on, so a
 *   Talk session nobody owns can never borrow a thread's text credential);
 * - when `channels.query.voice.enabled`, the Gateway-owned driver, its private
 *   HTTP bridge for Core and a dedicated operator connection to this Gateway.
 *
 * Secrets: QUERY_AGENT_VOICE_BRIDGE_TOKEN (shared with Core, >= 32 chars) comes
 * from the Gateway environment. The connection to this Gateway uses a dedicated
 * operator device (src/voice-device.ts) that asks only for `operator.write` and
 * must be approved once with `openclaw devices approve <requestId>`. No OAuth
 * token or Platform key is read here.
 */
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";
import { GatewayClient } from "openclaw/plugin-sdk/gateway-runtime";
import { isProviderAuthProfileConfigured } from "openclaw/plugin-sdk/provider-auth";
import { resolveAgentDir } from "openclaw/plugin-sdk/agent-runtime";
import { join } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { homedir } from "node:os";
import { getQueryRuntime } from "./runtime.js";
import type { QueryConfig } from "./types.js";
import { QueryVoiceBridge, voiceBridgeHandler, type VoiceScope } from "./voice-bridge.js";
import { checkVoiceOAuthOnly } from "./voice-route.js";
import { voiceRuns, type VoiceDelegationResult } from "./voice-run-binding.js";
import { GatewayTalkDriver, type VoiceCallEnded } from "./voice-talk-driver.js";
import { summarizeEndedCall } from "./voice-call-summary.js";
import { resolveQueryAccount } from "./config.js";
import { resolveVoiceTarget, type VoiceCallTarget, type VoiceRouteConfig } from "./voice-target.js";
import { getRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { voiceGatewayBootstrap } from "./voice-gateway-auth.js";
import { VOICE_OPERATOR_ROLE, VOICE_OPERATOR_SCOPES, VoiceOperatorDevice } from "./voice-device.js";

export type QueryVoiceConfig = {
  enabled?: boolean;
  /** Set true ONLY after the coordinated live test with the server agent. */
  verified?: boolean;
  gatewayUrl?: string;
  gatewayHttpUrl?: string;
  journalDir?: string;
  /** Private directory (0700) for the bridge's own operator device key and token. */
  deviceDir?: string;
  /** Optional overrides. Without them the account is found by Core host + bot id. */
  routes?: VoiceRouteConfig[];
  /** Voice calls open at once on this Gateway (GPT-Live allows 8). Default 6. */
  maxConcurrentCalls?: number;
};

export { coreApiBaseFromSocket, resolveVoiceTarget } from "./voice-target.js";

async function claimDelegation(scope: VoiceScope, target: VoiceCallTarget,
    claim: {consult_id: string; run_id: string; question_digest: string}, bridgeToken: string): Promise<VoiceDelegationResult> {
  const response = await fetch(new URL(`voice/calls/${scope.call_id}/delegation/`, target.coreApiBase), {
    method: "POST",
    headers: {authorization: `Bearer ${bridgeToken}`, "content-type": "application/json"},
    body: JSON.stringify(claim),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw Error(response.status === 403 ? "voice_delegation_refused" : "voice_delegation_unavailable");
  return await response.json() as VoiceDelegationResult;
}

export function registerQueryVoice(api: OpenClawPluginApi): void {
  if (!("on" in api) || typeof api.on !== "function") return;

  api.on("agent_end", (event: {runId?: string; success: boolean}, ctx: {runId?: string}) => {
    voiceRuns.finishRun(event.runId ?? ctx.runId, event.success === true);
  });

  // Question digest for the consult: the run's first model input.
  api.on("llm_input", (event: {runId?: string; prompt?: string}) => { voiceRuns.recordPrompt(event?.runId, event?.prompt); });
  api.on("before_agent_run", (event: {prompt?: string}, ctx: {runId?: string}) => { voiceRuns.recordPrompt(ctx?.runId, event?.prompt); });
  api.on("before_prompt_build", async (event: {prompt?: string}, ctx: {runId?: string; sessionKey?: string}) => {
    try {
      const context = await voiceRuns.speakerContext(ctx, event.prompt);
      return context ? {prependContext: context} : undefined;
    } catch {
      api.logger.warn("query_voice_speaker_identity_unavailable");
      return {prependContext: "No fue posible verificar el nombre del interlocutor de esta llamada con Query. No adivines su identidad."};
    }
  });
  api.on("before_tool_call", async (event: {toolName: string; runId?: string}, ctx: {runId?: string; sessionKey?: string; toolCallId?: string}) => {
    const runId = ctx?.runId ?? event.runId;
    const refusal = await voiceRuns.beforeToolCall({...ctx, runId}, event.toolName);
    if (refusal) return {block: true, blockReason: `No se puede usar ${event.toolName} en esta llamada de voz (${refusal}).`};
    return undefined;
  });

  const cfg = api.config as QueryConfig;
  const voice = (cfg.channels?.query as {voice?: QueryVoiceConfig} | undefined)?.voice;
  if (!voice?.enabled) return;
  // Candidate rehearsals disable channels: retain authorization hooks, but do not
  // create a live voice device, connect to production, or require bootstrap auth.
  if (process.env.OPENCLAW_SKIP_CHANNELS === "1") return;
  const bridgeToken = process.env.QUERY_AGENT_VOICE_BRIDGE_TOKEN?.trim() ?? "";
  const gatewayUrl = voice.gatewayUrl?.trim() || "ws://127.0.0.1:18789";
  const gatewayHttpBase = voice.gatewayHttpUrl?.trim() || gatewayUrl.replace(/^ws/, "http");
  if (bridgeToken.length < 32) {
    api.logger.warn("query_voice_disabled reason=missing_bridge_token");
    return;
  }
  // Registration is also run by Doctor in an isolated, credential-free context.
  // Only the Gateway service lifecycle may create a device or initialize voice.
  let client: GatewayClient | undefined;
  let driver: GatewayTalkDriver | undefined;
  let handler: ReturnType<typeof voiceBridgeHandler> | undefined;
  let deviceLabel = "";
  // Async context of this plugin's own Gateway connection. A call can end inside
  // Core's HTTP close request; once that request finishes, work started from its
  // context is refused as "draining". The post-call summary runs here instead.
  let outsideRequest: (<R>(fn: () => R) => R) | undefined;
  const initialize = () => {
    if (client) return;
    const stateDir = process.env.OPENCLAW_STATE_DIR?.trim() || join(homedir(), ".openclaw");
    const device = new VoiceOperatorDevice(voice.deviceDir?.trim() || join(stateDir, "query-voice-device"));
    const {identity, deps} = device.hostDeps();
    api.logger.info(`query_voice_device device=${identity.deviceId.slice(0, 12)} scopes=${VOICE_OPERATOR_SCOPES.join(",")}`);

    const bootstrap = voiceGatewayBootstrap(gatewayUrl, (getRuntimeConfigSnapshot() ?? cfg).gateway?.auth,
      Boolean(deps.loadDeviceAuthToken({deviceId: identity.deviceId, role: VOICE_OPERATOR_ROLE})));
    client = new GatewayClient({
      url: gatewayUrl,
      ...bootstrap,
      role: VOICE_OPERATOR_ROLE,
      scopes: [...VOICE_OPERATOR_SCOPES],
      deviceIdentity: identity,
      hostDeps: deps,
      clientDisplayName: "Query voice bridge",
      // Default backend mode exempts local gateway-client from device pairing.
      // This app control connection must obtain its own scoped device token.
      clientName: "gateway-client",
      mode: "ui",
      onEvent: (frame: unknown) => driver?.handleGatewayEvent(frame as {event: string; payload?: unknown}),
      onHelloOk: () => { outsideRequest = AsyncLocalStorage.snapshot(); api.logger.info(`query_voice_gateway_connected device=${identity.deviceId.slice(0, 12)} scopes=${VOICE_OPERATOR_SCOPES.join(",")}`); },
      onClose: () => driver?.handleGatewayClosed(),
      // Pending approval shows up here; never log the error body (it may carry tokens).
      onConnectError: () => api.logger.warn(`query_voice_gateway_connect_pending device=${identity.deviceId.slice(0, 12)}`),
    });
    driver = new GatewayTalkDriver({
      verified: voice.verified === true,
      gateway: client,
      gatewayHttpBase,
      fetch,
      registry: voiceRuns,
      maxConcurrentCalls: voice.maxConcurrentCalls,
      resolveTarget: (scope, coreHost) => resolveVoiceTarget(cfg, scope, params =>
        getQueryRuntime().channel.routing.resolveAgentRoute(params as never) as {sessionKey: string; agentId: string},
        coreHost),
      oauthOnly: target => {
        // Same agent store the Talk session will resolve credentials from.
        const agentDir = resolveAgentDir(cfg, target.agentId);
        return checkVoiceOAuthOnly(cfg as Record<string, any>, {
          env: process.env,
          agentDir,
          isProfileConfigured: params => isProviderAuthProfileConfigured(params as never),
        });
      },
      claimDelegation: (scope, target, claim) => claimDelegation(scope, target, claim, bridgeToken),
      log: message => api.logger.info(message),
      onCallEnded: info => new Promise<void>(resolve => setTimeout(resolve, 1500)).then(() => runOutsideGatewayRequest(outsideRequest, () => summarizeEndedCall(info, {
        runAgent: (ended, prompt) => runCallSummaryAgent(cfg, ended, prompt),
        post: async (ended, text) => {
          const { sendOutboundEvent } = await import("./channel.js");
          await sendOutboundEvent({cfg, accountId: ended.target.accountId, to: String(ended.scope.thread_id), text,
            data: {voice_call_summary: ended.scope.call_id}});
        },
        log: message => api.logger.info(message),
      }))).then(() => undefined, error => api.logger.warn(`query_voice_summary_failed call=${info.scope.call_id} error=${String(error).slice(0, 200)}`)),
    });
    const journal = voice.journalDir?.trim() || join(stateDir, "query-voice-journal");
    const bridge = new QueryVoiceBridge(journal, driver);
    handler = voiceBridgeHandler(bridge, bridgeToken);
    deviceLabel = identity.deviceId.slice(0, 12);
  };
  api.registerHttpRoute({
    path: "/plugins/query/voice",
    match: "prefix",
    auth: "plugin",
    handler: async (req, res) => {
      if (!handler) { res.statusCode = 503; res.end("Query voice is not started"); return true; }
      await handler(req, res); return true;
    },
  });
  let started = false;
  const start = () => {
    if (started) return;
    initialize();
    api.logger.info(`query_voice_gateway_start device=${deviceLabel}`);
    client!.start();
    started = true;
  };
  const stop = () => { started = false; client?.stop(); driver?.handleGatewayClosed(); };
  // A full channel runtime can be hydrated after the one-shot gateway_start hook.
  // Services participate in runtime activation/replacement as well as initial boot.
  api.registerService({id: "query-voice-gateway", start, stop});
  api.on("gateway_start", start);
  api.on("gateway_stop", stop);
}

/**
 * Runs post-call work outside the Talk close request. OpenClaw >= 12.9 exposes
 * `runInDetachedAsyncContext`; a context snapshot taken at gateway hello can carry
 * root work that is later released (e.g. after a plugin reload), and every summary
 * dispatched inside it is refused with GatewayDrainingError. Older hosts keep the
 * hello snapshot.
 */
// Host SDK subpath without shipped typings; the host aliases it at runtime.
const CONCURRENCY_RUNTIME: string = "openclaw/plugin-sdk/concurrency-runtime";
export async function runOutsideGatewayRequest<R>(
  snapshot: (<T>(fn: () => T) => T) | undefined,
  fn: () => Promise<R>,
  loadSdk: () => Promise<{runInDetachedAsyncContext?: unknown}> = () => import(CONCURRENCY_RUNTIME) as Promise<{runInDetachedAsyncContext?: unknown}>,
): Promise<R> {
  let detached: (<T>(run: () => T) => T) | undefined;
  try {
    const sdk = await loadSdk();
    if (typeof sdk.runInDetachedAsyncContext === "function") detached = sdk.runInDetachedAsyncContext as <T>(run: () => T) => T;
  } catch { /* host without concurrency-runtime */ }
  return (detached ?? snapshot ?? (run => run()))(fn);
}

/** Runs the chat's own agent, without tools, over the call transcript. */
async function runCallSummaryAgent(cfg: QueryConfig, info: VoiceCallEnded, prompt: string): Promise<string | undefined> {
  const { dispatchQueryMessage } = await import("./inbound.js");
  const account = resolveQueryAccount(cfg, info.target.accountId);
  const threadId = String(info.scope.thread_id);
  const result = await dispatchQueryMessage({
    cfg, account, threadId, toolsAllow: [],
    event: {
      type: "message", role: "user", content: prompt,
      client_msg_id: `voice-summary-${info.scope.call_id}`, thread_id: threadId,
      data: {thread_id: threadId, thread_type: "private", sender: {id: info.scope.user_id, type: "member"}},
    },
  });
  return result.text;
}
