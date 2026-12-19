import opusWasm from "@evan/opus/wasm/opus.wasm";
import mp3Wasm from "wasm-media-encoders/wasm/mp3.wasm";
import { createApp, type Platform } from "./app.ts";
import { loadConfig } from "./config.ts";
import { connectFetch } from "./realtime/fetch-socket.ts";

type Env = Record<string, string | undefined>;

let cached: { env: Env; fetch: (request: Request) => Response | Promise<Response> } | null = null;

/** Cloudflare Worker: the same Hono app, with outbound WebSockets via fetch() and wasm from module imports. */
export default {
  fetch(request: Request, env: Env): Response | Promise<Response> {
    if (!cached || cached.env !== env) {
      const platform: Platform = {
        connect: connectFetch(),
        encoders: { wasm: { opus: async () => opusWasm, mp3: async () => mp3Wasm } },
        fetch: (input, init) => fetch(input, init),
        log: (entry) => console.log(JSON.stringify(entry)),
      };
      const stringEnv = Object.fromEntries(Object.entries(env).filter(([, v]) => typeof v === "string"));
      cached = { env, fetch: createApp(loadConfig(stringEnv), platform).fetch };
    }
    return cached.fetch(request);
  },
};
