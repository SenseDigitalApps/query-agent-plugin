import { registerQueryFinalOnlyGuard } from "./src/final-only-guard.js";
import { registerProactiveSendTracker } from "./src/proactive-sends.js";
import { registerRadarExecContext } from "./src/radar-exec-context.js";
import { registerQueryProvision } from "./src/agent-provision.js";
import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { queryPlugin } from "./src/channel.js";
import { setQueryRuntime } from "./src/runtime.js";
import { registerQueryCronSync } from "./src/cron-sync.js";
import { registerQueryGoogleGuard } from "./src/google-guard.js";
import queryToolsEntry from "./src/query-tools.js";
import { registerBrightDataXTool } from "./src/brightdata-x-tool.js";
import { registerQueryVoice } from "./src/voice-register.js";
import { registerQueryUsage } from "./src/usage-report.js";

export default defineChannelPluginEntry({
  id: "query",
  name: "Query",
  description: "Query web and Flutter messaging channel",
  plugin: queryPlugin,
  setRuntime: setQueryRuntime,
  registerFull: (api) => {
    if ("on" in api && typeof api.on === "function") {
      registerQueryFinalOnlyGuard(api);
      registerProactiveSendTracker(api);
      registerQueryCronSync(api);
      registerQueryGoogleGuard(api);
      registerQueryVoice(api);
      registerRadarExecContext(api);
      registerQueryUsage(api);
    }
    queryToolsEntry.register(api);
    registerBrightDataXTool(api);
    registerQueryProvision(api);
  },
});
