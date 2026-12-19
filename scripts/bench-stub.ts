/**
 * Stub benchmark: what the bridge itself adds, with the Realtime API replaced by the local fake server that
 * sends 10 s of audio as fast as the socket allows. It measures bridge overhead (parse, session, encode), NOT
 * OpenAI latency or price; those need a live key. Run: node scripts/bench-stub.ts
 */
import { cpuUsage } from "node:process";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { nodePlatform } from "../src/platform-node.ts";
import { reply, startFakeRealtime, tone } from "../test/helpers/fake-realtime.ts";

const SECONDS = 10;
const RUNS = 7;
const audio = tone(SECONDS, 220, 9000);
const fake = await startFakeRealtime((ws, { text }) => reply(ws, audio, text, { chunk: 4800 }));
const app = createApp(loadConfig({ SPEECH_BRIDGE_REALTIME_URL: fake.url, SPEECH_BRIDGE_ACCESS_LOG: "off" }), nodePlatform({}));

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

async function once(format: string, stream: boolean, speed = 1) {
  const cpu0 = cpuUsage();
  const t0 = performance.now();
  const res = await app.fetch(new Request("http://bench/v1/audio/speech", {
    method: "POST", headers: { authorization: "Bearer sk-bench", "content-type": "application/json" },
    body: JSON.stringify({ model: "tts-1", voice: "alloy", input: "Benchmark sentence.", response_format: format, speed,
      ...(stream ? { stream_format: "audio" } : {}) }),
  }));
  const reader = res.body!.getReader();
  let first = 0;
  let bytes = 0;
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    if (!first) first = performance.now() - t0;
    bytes += r.value.length;
  }
  const total = performance.now() - t0;
  const cpu = cpuUsage(cpu0);
  return { first, total, cpu: (cpu.user + cpu.system) / 1000, bytes };
}

const rows: string[] = [];
const cases: Array<[string, boolean, number]> = [
  ["pcm", false, 1], ["wav", false, 1], ["flac", false, 1], ["opus", false, 1], ["mp3", false, 1],
  ["mp3", true, 1], ["opus", true, 1], ["mp3", false, 3],
];
for (const [format, stream, speed] of cases) {
  await once(format, stream, speed); // warm-up (wasm compile, JIT)
  const runs = [];
  for (let i = 0; i < RUNS; i++) runs.push(await once(format, stream, speed));
  rows.push(`| ${format}${speed !== 1 ? ` speed ${speed}` : ""} | ${stream ? "stream" : "buffer"} | ${median(runs.map((r) => r.first)).toFixed(1)} | ` +
    `${median(runs.map((r) => r.total)).toFixed(1)} | ${median(runs.map((r) => r.cpu)).toFixed(1)} | ${(runs[0]!.bytes / 1024).toFixed(0)} |`);
}
console.log(`Stub, ${SECONDS} s of 24 kHz audio per request, median of ${RUNS}, Node ${process.version}, ${process.arch}`);
console.log("| format | mode | first byte ms | total ms | CPU ms | size KiB |");
console.log("|---|---|---|---|---|---|");
for (const row of rows) console.log(row);
await fake.close();
