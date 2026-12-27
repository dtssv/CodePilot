export type { SearchHit, SearchLocale } from "./types.js";
export { formatFetchError, SEARCH_TIMEOUT_MS } from "./types.js";
export {
  resolveSearchBackend,
  listAutoSearchBackends,
  resolveSearchLocale,
  describeSearchBackend,
} from "./backend.js";
export {
  hitHost,
  hostMatchesDomain,
  filterSearchHitsByDomain,
  formatSearchResultsForModel,
} from "./filter.js";
export { parseDuckDuckGoHtml, parseBingHtml } from "./html.js";
export { listTemplateEnvVars, interpolateEnv } from "./providers/custom.js";
export {
  activeSearchCooldowns,
  classifyBackendSearchError,
  recordSearchFailure,
  recordSearchSuccess,
  searchBackendKey,
} from "./cooldown.js";
export { SearchProviderError, classifySearchError } from "./types.js";
export type { SearchErrorKind } from "./types.js";
export { webSearchTool } from "./tool.js";
