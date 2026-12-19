"""End-to-end timing check: the real server process, the official openai Python SDK, real ffmpeg decoding.

What is real: `node src/node.ts` started as its own process and spoken to over HTTP; the client is the official
`openai` Python SDK with only base_url changed; WAV and MP3 uploads (MP3 goes through the bridge's ffmpeg decoder);
the VAD, retries, concurrency and the CTC aligner exactly as deployed.

What is not: OpenAI itself. Without a live key the upstream is a local "perfect ASR" HTTP server. It finds each clip the
bridge uploads inside the original fixture (FFT cross-correlation, so it also works on MP3-decoded audio) and answers with
the true sentence text (with punctuation and capitals, like gpt-transcribe) of the words whose midpoint is in the clip.
So recognition errors are zero by construction and the numbers measure the bridge's own timing only.

  pip install openai numpy
  python scripts/timing/e2e.py --fixtures <dir with *.wav + *.truth.json> --ffmpeg <path> [--aligned] [--mp3] --json out.json
"""
import argparse
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
from email.parser import BytesParser
from email.policy import HTTP
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
from openai import OpenAI

RATE = 16_000
ROOT = Path(__file__).resolve().parents[2]


def decode16k(ffmpeg: str, path: Path) -> np.ndarray:
    raw = subprocess.run([ffmpeg, "-hide_banner", "-loglevel", "error", "-i", str(path), "-ac", "1", "-ar", str(RATE),
                          "-f", "f32le", "-"], check=True, capture_output=True).stdout
    return np.frombuffer(raw, dtype=np.float32)


def wav16_to_float(data: bytes) -> np.ndarray:
    # The bridge sends canonical 16-bit mono WAV clips at 16 kHz; find the "data" chunk instead of assuming 44 bytes.
    at = data.find(b"data")
    if at < 0:
        raise ValueError("no data chunk")
    return np.frombuffer(data[at + 8:], dtype="<i2").astype(np.float32) / 32768


class PerfectAsr:
    def __init__(self, reference: np.ndarray, truth: dict):
        self.ref = reference
        self.truth = truth
        # Punctuated, capitalised tokens: truth words are the alphanumeric tokens of the sentence texts, in order.
        tokens = [t for s in truth["segments"] for t in s["text"].split() if any(c.isalnum() for c in t)]
        assert len(tokens) == len(truth["words"]), (len(tokens), len(truth["words"]))
        self.tokens = tokens
        self.calls = 0
        self.lock = threading.Lock()

    def locate(self, clip: np.ndarray) -> int:
        n = len(self.ref) + len(clip)
        size = 1 << (n - 1).bit_length()
        corr = np.fft.irfft(np.fft.rfft(self.ref, size) * np.conj(np.fft.rfft(clip, size)), size)
        return int(np.argmax(corr[: len(self.ref) - len(clip) + 1]))

    def transcribe(self, clip: np.ndarray) -> str:
        start = self.locate(clip) / RATE
        end = start + len(clip) / RATE
        with self.lock:
            self.calls += 1
        return " ".join(t for t, w in zip(self.tokens, self.truth["words"]) if start <= (w["start"] + w["end"]) / 2 < end)


def stub_server(asr_ref: dict) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, body: dict):
            data = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            body = self.rfile.read(int(self.headers["content-length"]))
            if self.path == "/v1/audio/transcriptions":
                msg = BytesParser(policy=HTTP).parsebytes(
                    f"content-type: {self.headers['content-type']}\r\n\r\n".encode() + body)
                parts = {p.get_param("name", header="content-disposition"): p for p in msg.iter_parts()}
                if parts["model"].get_content().strip() != "gpt-transcribe":
                    self.send_error(400)
                    return
                text = asr_ref["asr"].transcribe(wav16_to_float(parts["file"].get_payload(decode=True)))
                self.reply({"text": text, "languages": [{"code": "en"}]})
            elif self.path == "/v1/chat/completions":
                segments = json.loads(json.loads(body)["messages"][1]["content"])["segments"]
                # Identity "translation": the audio is English already; this checks the segment plumbing only.
                self.reply({"choices": [{"message": {"role": "assistant",
                                                     "content": json.dumps({"translations": segments})}}]})
            else:
                self.send_error(404)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_bridge(upstream: int, ffmpeg: str, timing: str) -> tuple[subprocess.Popen, int]:
    port = free_port()
    env = {**os.environ, "PORT": str(port), "HOST": "127.0.0.1", "SPEECH_BRIDGE_UPSTREAM": f"http://127.0.0.1:{upstream}",
           "SPEECH_BRIDGE_FFMPEG": ffmpeg, "SPEECH_BRIDGE_WORD_TIMING": timing, "SPEECH_BRIDGE_ACCESS_LOG": "off"}
    proc = subprocess.Popen(["node", "src/node.ts"], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True)
    line = proc.stdout.readline()
    if "listening" not in line:
        raise SystemExit(f"bridge did not start: {line}{proc.stdout.read()}")
    return proc, port


def cue_times(text: str) -> list[tuple[float, float, str]]:
    out = []
    for m in re.finditer(r"(\d+):(\d\d):(\d\d)[,.](\d{3}) --> (\d+):(\d\d):(\d\d)[,.](\d{3})[^\n]*\n(.+?)(?:\n\n|\Z)", text, re.S):
        g = [int(x) for x in m.groups()[:8]]
        out.append((g[0] * 3600 + g[1] * 60 + g[2] + g[3] / 1000, g[4] * 3600 + g[5] * 60 + g[6] + g[7] / 1000,
                    m.group(9).strip()))
    return out


def stats(errors: list[float]) -> dict:
    a = np.sort(np.abs(np.array(errors)))
    return {"n": int(len(a)), "mae_ms": round(float(a.mean()) * 1000), "median_ms": round(float(np.median(a)) * 1000),
            "p90_ms": round(float(a[int(0.9 * (len(a) - 1))]) * 1000), "max_ms": round(float(a[-1]) * 1000)}


def edge_errors(spans: list[tuple[float, float, str]], words: list[dict], name: str):
    starts, ends, cursor = [], [], 0
    for start, end, text in spans:
        n = len([t for t in text.split() if any(c.isalnum() for c in t)])
        chunk = words[cursor: cursor + n]
        if not chunk:
            raise SystemExit(f"{name}: a cue/segment has no words ({text!r})")
        cursor += n
        starts.append(start - chunk[0]["start"])
        ends.append(end - chunk[-1]["end"])
    if cursor != len(words):
        raise SystemExit(f"{name}: {cursor} words in cues vs {len(words)} true words")
    return starts, ends


def norm(w: str) -> str:
    return re.sub(r"[^\w]", "", w).lower()


def run(args) -> list[dict]:
    asr_ref: dict = {}
    server = stub_server(asr_ref)
    results = []
    names = sorted(p.name[: -len(".truth.json")] for p in Path(args.fixtures).glob("*.truth.json"))
    timings = ["estimated"] + (["aligned"] if args.aligned else [])
    tmp = Path(tempfile.mkdtemp(prefix="sb-e2e-"))
    for timing in timings:
        bridge, port = start_bridge(server.server_address[1], args.ffmpeg, timing)
        client = OpenAI(api_key="sk-local-test", base_url=f"http://127.0.0.1:{port}/v1", max_retries=0, timeout=600)
        try:
            for name in names:
                wav = Path(args.fixtures) / f"{name}.wav"
                truth = json.loads((Path(args.fixtures) / f"{name}.truth.json").read_text())
                asr_ref["asr"] = PerfectAsr(decode16k(args.ffmpeg, wav), truth)
                inputs = [("wav", wav)]
                if args.mp3:
                    mp3 = tmp / f"{name}.mp3"
                    subprocess.run([args.ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", str(wav), "-b:a", "64k",
                                    str(mp3)], check=True)
                    inputs.append(("mp3", mp3))
                for kind, path in inputs:
                    label = f"{Path(args.fixtures).name}/{name}/{kind}/{timing}"
                    t0 = time.perf_counter()
                    with path.open("rb") as f:
                        raw = client.audio.transcriptions.with_raw_response.create(
                            model="whisper-1", file=f, response_format="verbose_json",
                            timestamp_granularities=["segment", "word"])
                    seconds = time.perf_counter() - t0
                    header = raw.headers.get("x-speech-bridge-word-timing")
                    verbose = raw.parse()
                    if type(verbose).__name__ != "TranscriptionVerbose":
                        raise SystemExit(f"{label}: SDK parsed {type(verbose).__name__}")
                    tw = truth["words"]
                    got = verbose.words or []
                    if len(got) != len(tw) or any(norm(a.word) != norm(b["word"]) for a, b in zip(got, tw)):
                        raise SystemExit(f"{label}: word list differs ({len(got)} vs {len(tw)})")
                    word_err = [x for a, b in zip(got, tw) for x in (a.start - b["start"], a.end - b["end"])]
                    seg = [(s.start, s.end, s.text) for s in verbose.segments]
                    seg_start, seg_end = edge_errors(seg, tw, label)
                    longest = max(e - s for s, e, _ in seg)
                    row = {"set": Path(args.fixtures).name, "condition": name, "input": kind, "word_timing": timing,
                           "header": header, "seconds": round(seconds, 1), "duration": round(verbose.duration, 2),
                           "true_duration": round(truth["duration"], 2), "sentences": len(truth["segments"]),
                           "segments": len(seg), "longest_segment_s": round(longest, 1), "upstream_calls": asr_ref["asr"].calls,
                           "segment_start": stats(seg_start), "segment_end": stats(seg_end), "words": stats(word_err),
                           "segment_start_bias_ms": round(float(np.mean(seg_start)) * 1000),
                           "segment_end_bias_ms": round(float(np.mean(seg_end)) * 1000)}
                    if timing == "estimated" and kind == "wav":
                        for fmt in ("srt", "vtt"):
                            with path.open("rb") as f:
                                text = client.audio.transcriptions.create(model="whisper-1", file=f, response_format=fmt)
                            if not isinstance(text, str):
                                raise SystemExit(f"{label}: {fmt} came back as {type(text).__name__}")
                            cues = cue_times(text)
                            if len(cues) != len(seg):
                                raise SystemExit(f"{label}: {len(cues)} {fmt} cues vs {len(seg)} segments")
                            cs, ce = edge_errors(cues, tw, f"{label}/{fmt}")
                            row[f"{fmt}_cue_start"] = stats(cs)
                            row[f"{fmt}_cue_end"] = stats(ce)
                        with path.open("rb") as f:
                            tr = client.audio.translations.create(model="whisper-1", file=f, response_format="verbose_json")
                        row["translation_segments"] = len(tr.segments)
                        row["translation_text_matches"] = tr.text.split() == verbose.text.split()
                    results.append(row)
                    print(f"{label}: {len(seg)} seg (longest {longest:.1f} s), start {row['segment_start']['mae_ms']} ms, "
                          f"end {row['segment_end']['mae_ms']} ms, words {row['words']['mae_ms']} ms [{header}], "
                          f"{seconds:.1f} s", flush=True)
        finally:
            bridge.terminate()
            bridge.wait(10)
    server.shutdown()
    return results


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--fixtures", required=True)
    ap.add_argument("--ffmpeg", required=True)
    ap.add_argument("--aligned", action="store_true")
    ap.add_argument("--mp3", action="store_true")
    ap.add_argument("--json")
    a = ap.parse_args()
    rows = run(a)
    if a.json:
        Path(a.json).write_text(json.dumps(rows, indent=1))
    sys.exit(0)
