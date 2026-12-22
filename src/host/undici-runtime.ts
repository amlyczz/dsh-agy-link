// Isolated runtime entry for `undici`, built as `dist/undici-runtime.cjs` and
// loaded lazily by `src/host/net.ts` so `dist/index.js` pays zero startup cost
// for undici's HTTP/WebSocket/CacheStorage/SQLite modules when no REST call runs.
export { EnvHttpProxyAgent, ProxyAgent, fetch } from 'undici'
