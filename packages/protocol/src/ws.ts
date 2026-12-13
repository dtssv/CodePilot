/**
 * WebSocket transport/server — barrel. Implementation lives
 * in ws{Transport,Server,Upgrade,Static}.ts; exact original export surface.
 */

export {
  WebSocketTransport,
} from "./wsTransport.js";
export type {
  WebSocketBackpressureOptions,
} from "./wsTransport.js";
export {
  startWebSocketServer,
} from "./wsServer.js";
export type {
  WebSocketServerHandle,
  WebSocketServerOptions,
} from "./wsServer.js";
export {
  authorizeUpgrade,
  checkUpgrade,
  originAllowed,
} from "./wsUpgrade.js";
export type {
  AuthorizeUpgradeVerdict,
  UpgradeVerdict,
} from "./wsUpgrade.js";
export {
  withHostConnectSrc,
} from "./wsStatic.js";
