"""LiteLLM SDK: litellm.speech() with only OPENAI_BASE_URL set. argv: text out"""
import sys
import litellm
r = litellm.speech(model="openai/tts-1", voice="alloy", input=sys.argv[1])
open(sys.argv[2], "wb").write(r.content)
