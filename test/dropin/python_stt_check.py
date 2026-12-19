"""Transcriptions/translations through the bridge with the official openai Python SDK, only base_url changed."""
import json
import sys

import openai
from openai import OpenAI

base, wav_path = sys.argv[1], sys.argv[2]
client = OpenAI(api_key="sk-test-python", base_url=f"{base}/v1", max_retries=0)
out = {"sdk": openai.__version__}

with open(wav_path, "rb") as f:
    verbose = client.audio.transcriptions.create(
        model="whisper-1", file=f, response_format="verbose_json", timestamp_granularities=["segment", "word"],
        language="en",
    )
out["verbose_type"] = type(verbose).__name__
out["language"] = verbose.language
out["duration"] = verbose.duration
out["segments"] = [[s.id, s.start, s.end, s.text, s.no_speech_prob, s.avg_logprob] for s in verbose.segments]
out["words"] = [[w.word, w.start, w.end] for w in verbose.words]

with open(wav_path, "rb") as f:
    out["srt"] = client.audio.transcriptions.create(model="whisper-1", file=f, response_format="srt")
with open(wav_path, "rb") as f:
    out["vtt"] = client.audio.transcriptions.create(model="whisper-1", file=f, response_format="vtt")
with open(wav_path, "rb") as f:
    out["text"] = client.audio.transcriptions.create(model="whisper-1", file=f, response_format="text")
with open(wav_path, "rb") as f:
    translation = client.audio.translations.create(model="whisper-1", file=f, response_format="verbose_json")
out["translation_type"] = type(translation).__name__
out["translation_segments"] = len(translation.segments or [])

try:
    with open(wav_path, "rb") as f:
        client.audio.transcriptions.create(model="whisper-1", file=f, response_format="srt", timestamp_granularities=["word"])
except openai.BadRequestError as error:
    out["bad_request"] = {"status": error.status_code, "param": error.body.get("param") if isinstance(error.body, dict) else None}

print(json.dumps(out))
