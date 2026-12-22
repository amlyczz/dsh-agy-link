// Build config for dsh-agy-link (tsdown / rolldown), mirroring the layout
// proven by dsh-lark-link:
//  Host half:  src/index.ts  -> dist/index.js (ESM, node), @deepseek-ai/*
//              stays external (provided by the harness host at runtime).
//  Client half: src/client/index.ts -> dist/client.js in the DSH
//              ModuleLoader closure-factory format.
import { defineConfig } from "tsdown";
import { chmodSync, cpSync } from "node:fs";
import { join } from "node:path";

const hostExternals = [/^@deepseek-ai\//, "qrcode", /^node:/];

export default defineConfig([
  {
    entry: { index: "src/index.ts" },
    outDir: "dist",
    format: ["esm"],
    platform: "node",
    target: "es2024",
    dts: true,
    clean: true,
    minify: true,
    fixedExtension: false,
    deps: { neverBundle: hostExternals, onlyBundle: false },
  },
  {
    // Lazy-loaded undici chunk so host boot does not parse/evaluate undici until
    // a REST quota/OAuth call actually executes.
    entry: { "undici-runtime": "src/host/undici-runtime.ts" },
    outDir: "dist",
    format: ["cjs"],
    platform: "node",
    target: "es2024",
    dts: false,
    clean: false,
    minify: true,
    fixedExtension: false,
    deps: { neverBundle: [/^node:/], onlyBundle: false },
    outputOptions: { entryFileNames: "undici-runtime.cjs" },
  },
  {
    // Standalone zero-dep stdio MCP server shipped as a plain asset; agy
    // launches it with the node binary per the workspace .mcp.json.
    entry: { bridge: "src/host/bridge.mjs" },
    outDir: "dist",
    format: ["esm"],
    platform: "node",
    target: "es2024",
    dts: false,
    clean: false,
    fixedExtension: false,
    deps: { neverBundle: [/^node:/] },
    outputOptions: { entryFileNames: "bridge.mjs" },
    onSuccess: () => {
      cpSync(join(import.meta.dirname, "src/host/bridge.mjs"), join(import.meta.dirname, "dist/bridge.mjs"));
    },
  },
  {
    // Schema doctor: a transparent stdio MCP proxy that repairs third-party
    // tool schemas before `agy` forwards them to Google (one array without
    // `items` used to fail every turn with 400 INVALID_ARGUMENT).
    entry: { "mcp-sanitize": "src/host/mcp-sanitize-shim.ts" },
    outDir: "dist",
    format: ["esm"],
    platform: "node",
    target: "es2024",
    dts: false,
    clean: false,
    minify: true,
    fixedExtension: false,
    deps: { neverBundle: [/^node:/] },
    outputOptions: { entryFileNames: "mcp-sanitize.mjs" },
  },
  {
    // Headless image CLI (`dsh-agy-image`): one self-contained ESM file. It
    // deliberately bundles @deepseek-ai/dsh-llm (the adapter's base classes and
    // stream types) so the CLI can drive the SAME AgyAdapter outside the DSH
    // process — account pool, cooldowns, proxy and failure classification
    // included.
    entry: { "cli-image": "src/cli/image.ts" },
    outDir: "dist",
    format: ["esm"],
    platform: "node",
    target: "es2024",
    dts: false,
    clean: false,
    minify: true,
    fixedExtension: false,
    deps: { neverBundle: [/^node:/], onlyBundle: false },
    outputOptions: {
      entryFileNames: "cli-image.mjs",
      banner: "#!/usr/bin/env node",
    },
    onSuccess: () => {
      chmodSync(join(import.meta.dirname, "dist/cli-image.mjs"), 0o755);
    },
  },
  {
    entry: { client: "src/client/index.ts" },
    outDir: "dist",
    format: ["cjs"],
    platform: "browser",
    target: "es2024",
    dts: false,
    clean: false,
    minify: true,
    fixedExtension: false,
    deps: { neverBundle: [/^@deepseek-ai\//, "react", "react-dom", "react/jsx-runtime"] },
    outputOptions: {
      entryFileNames: "client.js",
      banner: `window.__ModuleLoader__.load({ id: "dsh-agy-link", factory: (require) => {`,
      intro: "var module = { exports: {} }; var exports = module.exports;",
      footer: "return module.exports; } });",
    },
  },
]);
