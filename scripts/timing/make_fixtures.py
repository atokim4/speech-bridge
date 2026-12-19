"""Ground-truth timing fixtures from Piper TTS, with word times read from the voice model itself.

Piper voices are VITS models; inside the graph the duration predictor's `/Ceil` node gives the number of
256-sample frames per phoneme id. We expose that tensor as an extra output, so every word's start and end come
from the generator, not from a second model. Sentences are synthesised one by one and joined with known pauses.

  pip install piper-tts onnx onnxruntime numpy
  python scripts/timing/make_fixtures.py --voice <dir with en_US-ljspeech-medium.onnx(.json)> --out <dir>
  python scripts/timing/make_fixtures.py --voice <dir with another voice> --set scripts/timing/heldout.json --out <dir>

Writes <name>.wav (16-bit mono 22050 Hz) and <name>.truth.json per condition (clean, snr20, snr10).
Nothing here is committed: the voice (public-domain LJSpeech data) is downloaded by the caller.
"""
import argparse
import json
import wave
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
from piper_tts import PiperVoice

# Our own sentences, written for this benchmark. Pauses vary on purpose: some below the 0.5 s split, most above.
PASSAGES = [
    [
        "The harbour opens at six, and the first boats leave before sunrise.",
        "Fishermen check their nets twice.",
        "By noon the market is loud with prices, gulls and arguments about the weather.",
        "Nobody buys the small crabs.",
        "In the evening the lights come on one by one along the pier.",
    ],
    [
        "Restart the server, then wait thirty seconds before you open the dashboard.",
        "If the graph stays flat, the queue is empty.",
        "A red banner means the worker lost its connection to the database.",
        "Check the logs first.",
        "Most of the time it is a password that expired over the weekend.",
        "Write down what you changed.",
    ],
    [
        "My grandmother kept a notebook of every recipe she ever cooked.",
        "Some pages have only three words on them.",
        "Others run for twelve pages, with arrows, crossed out lines and a small drawing of a pot.",
        "She never measured salt.",
        "She said you listen to the soup.",
    ],
    [
        "Subtitles are timed in milliseconds, but people read in phrases.",
        "A cue that starts too early spoils the joke.",
        "One that ends too late covers the next line.",
        "That is why the gaps between sentences matter as much as the words.",
    ],
]
PAUSES = [0.35, 0.6, 0.8, 1.1, 0.45, 0.7, 1.4, 0.55, 0.9]
HOP = 256


def duration_session(model_path: Path) -> ort.InferenceSession:
    model = onnx.load(str(model_path))
    ceil = next(n for n in model.graph.node if n.op_type == "Ceil")
    model.graph.output.append(onnx.helper.make_tensor_value_info(ceil.output[0], onnx.TensorProto.FLOAT, None))
    return ort.InferenceSession(model.SerializeToString(), providers=["CPUExecutionProvider"])


def synth_sentence(voice: PiperVoice, session: ort.InferenceSession, text: str):
    """Returns (float audio, [(word, start_s, end_s)]) for one sentence."""
    cfg = voice.config
    # Phonemize word by word: espeak joins function words ("in the" -> one token), which would hide word edges.
    phonemes = []
    for i, word in enumerate(text.split()):
        if i:
            phonemes.append(" ")
        phonemes += [p for sentence in voice.phonemize(word) for p in sentence]
    ids = voice.phonemes_to_ids(phonemes)
    scales = np.array([cfg.noise_scale, cfg.length_scale, cfg.noise_w_scale], dtype=np.float32)
    audio, durations = session.run(None, {
        "input": np.array([ids], dtype=np.int64),
        "input_lengths": np.array([len(ids)], dtype=np.int64),
        "scales": scales,
    })
    audio = audio.squeeze().astype(np.float32)
    frames = durations.squeeze().astype(int)
    assert len(frames) == len(ids), (len(frames), len(ids))
    # phonemes_to_ids: "^", then for each phoneme its id(s) followed by pad, then "$". Walk ids back to phonemes.
    id_map = cfg.phoneme_id_map
    pad = id_map["_"][0]
    starts = np.concatenate([[0], np.cumsum(frames)]) * HOP
    pos = 1  # skip "^" (its pad comes right after it)
    if pos < len(ids) and ids[pos] == pad:
        pos += 1
    spans = []  # (phoneme, start_sample, end_sample)
    for p in phonemes:
        n = len(id_map.get(p, []))
        if n == 0:
            continue
        a = pos
        pos += n
        b = pos
        if pos < len(ids) and ids[pos] == pad:
            pos += 1
        spans.append((p, starts[a], starts[b]))
    words_text = [w for w in text.split() if any(c.isalnum() for c in w)]
    # Group phoneme spans into words at spaces; punctuation phonemes are not part of a word.
    groups, current = [], []
    for p, a, b in spans:
        if p == " ":
            if current:
                groups.append(current)
            current = []
        elif p not in ".,;:!?—…\"'()":
            current.append((a, b))
    if current:
        groups.append(current)
    if len(groups) != len(words_text):
        raise SystemExit(f"word/phoneme group mismatch in {text!r}: {len(groups)} vs {len(words_text)}")
    rate = cfg.sample_rate
    words = [(w, g[0][0] / rate, g[-1][1] / rate) for w, g in zip(words_text, groups)]
    return audio, words


def strip_punct(word: str) -> str:
    return word.strip(".,;:!?\"'()")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--voice", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--set", type=Path, help="JSON with passages/pauses/seed (e.g. heldout.json) instead of the tuning set")
    args = ap.parse_args()
    passages, pauses, seed, long_run = PASSAGES, PAUSES, args.seed, None
    if args.set:
        spec = json.loads(args.set.read_text())
        passages, pauses, seed, long_run = spec["passages"], spec["pauses"], spec.get("seed", args.seed), spec.get("long_run")
    model = next(args.voice.glob("*.onnx"))
    voice = PiperVoice.load(str(model))
    session = duration_session(model)
    rate = voice.config.sample_rate
    args.out.mkdir(parents=True, exist_ok=True)

    pieces, segments, words = [], [], []
    t = 0.8
    pieces.append(np.zeros(int(t * rate), dtype=np.float32))
    k = 0
    plan = [[(sentence, None) for sentence in passage] for passage in passages]
    if long_run:
        plan.append([(sentence, long_run["pause"]) for sentence in long_run["sentences"]])
    for passage in plan:
        for sentence, fixed_pause in passage:
            audio, sentence_words = synth_sentence(voice, session, sentence)
            # The generator's own first/last voiced word edges are the sentence edges.
            seg_start, seg_end = t + sentence_words[0][1], t + sentence_words[-1][2]
            segments.append({"start": round(seg_start, 4), "end": round(seg_end, 4), "text": sentence})
            words += [{"word": strip_punct(w), "start": round(t + a, 4), "end": round(t + b, 4)} for w, a, b in sentence_words]
            pieces.append(audio)
            t += len(audio) / rate
            pause = fixed_pause if fixed_pause is not None else pauses[k % len(pauses)]
            k += 1
            pieces.append(np.zeros(int(pause * rate), dtype=np.float32))
            t += int(pause * rate) / rate
        pieces.append(np.zeros(int(1.5 * rate), dtype=np.float32))
        t += int(1.5 * rate) / rate
    clean = np.concatenate(pieces)
    clean = clean / max(1e-9, np.abs(clean).max()) * 0.7

    speech_power = float(np.mean(clean[np.abs(clean) > 0.01] ** 2))
    for name, snr in [("clean", None), ("snr20", 20), ("snr10", 10)]:
        signal = clean.copy()
        if snr is not None:
            noise = np.random.default_rng(seed).normal(0, 1, len(signal)).astype(np.float32)
            noise *= np.sqrt(speech_power / 10 ** (snr / 10)) / noise.std()
            signal = np.clip(signal + noise, -1, 1)
        with wave.open(str(args.out / f"{name}.wav"), "wb") as f:
            f.setnchannels(1)
            f.setsampwidth(2)
            f.setframerate(rate)
            f.writeframes((signal * 32767).astype("<i2").tobytes())
        truth = {"condition": name, "snr_db": snr, "sample_rate": rate, "duration": len(signal) / rate,
                 "voice": model.name, "segments": segments, "words": words}
        (args.out / f"{name}.truth.json").write_text(json.dumps(truth, indent=1))
    print(json.dumps({"duration": round(len(clean) / rate, 2), "segments": len(segments), "words": len(words)}))


if __name__ == "__main__":
    main()
