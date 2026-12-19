import { createApp, type Platform } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { nodePlatform } from "../../src/platform-node.ts";

export interface TestApp {
  request(body: unknown, init?: { headers?: Record<string, string>; signal?: AbortSignal; path?: string }): Promise<Response>;
  fetch: (req: Request) => Promise<Response>;
  logs: Array<Record<string, unknown>>;
}

export function makeApp(env: Record<string, string>, platformOverrides: Partial<Platform> = {}): TestApp {
  const logs: Array<Record<string, unknown>> = [];
  const platform = { ...nodePlatform(env), log: (e: Record<string, unknown>) => logs.push(e), ...platformOverrides };
  const app = createApp(loadConfig(env), platform);
  return {
    logs,
    fetch: async (req) => app.fetch(req),
    request: async (body, init = {}) => app.fetch(new Request(`http://bridge.test${init.path ?? "/v1/audio/speech"}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sk-test-123", ...init.headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...(init.signal ? { signal: init.signal } : {}),
    })),
  };
}
