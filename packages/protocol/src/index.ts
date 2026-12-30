/**
 * @codepilot/protocol public surface: `Peer` + `StdioTransport` + server.ts
 * wire types. Subpaths avoid extra deps: `…/ws` (WS server, drags in `ws`),
 * `…/rpc` (no @codepilot/core — browser UI imports).
 */

export * from "./rpc.js";
export * from "./server.js";
export * from "./toolMeta.js";
export {
  clearServeInfo,
  readLiveServeInfo,
  serveInfoWsUrl,
  shouldReplaceDaemonByBuildTime,
  type ServeInfo,
} from "./serveInfo.js";
export { BUILD_SHA, BUILD_TIME, buildInfoPayload } from "./buildInfo.js";
export {
  discoverOrSpawnDaemon,
  spawnOrphanDaemon,
  splitDaemonArgs,
  probeBinaryBuildTime,
} from "./engineConnect.js";
