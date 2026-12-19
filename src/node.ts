#!/usr/bin/env node
import { serve } from "@hono/node-server";
import { createApp, VERSION } from "./app.ts";
import { loadConfig } from "./config.ts";
import { nodePlatform } from "./platform-node.ts";

let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  process.stderr.write(`speech-bridge: ${(error as Error).message}\n`);
  process.exit(2);
}
const app = createApp(config, nodePlatform());
const port = Number(process.env.PORT ?? 8080);
const hostname = process.env.HOST ?? "0.0.0.0";
const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  process.stdout.write(`speech-bridge ${VERSION} listening on http://${info.address}:${info.port} ` +
    `(realtime ${config.realtimeUrl}, other /v1 paths: ${config.otherPaths})\n`);
});
const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
