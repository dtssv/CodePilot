/**
 * Gateway dialect translation — barrel. Implementation
 * lives in translate{Parse,Serialize,Response}.ts; exact original export surface.
 */

export {
  GatewayBadRequest,
  parseRequest,
} from "./translateParse.js";
export type {
  ParsedRequest,
} from "./translateParse.js";
export {
  createSerializer,
  renderFrame,
} from "./translateSerialize.js";
export type {
  SseFrame,
  StreamSerializer,
} from "./translateSerialize.js";
export {
  buildResponseBody,
} from "./translateResponse.js";
export type {
  ResponsePayload,
} from "./translateResponse.js";
