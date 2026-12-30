"""dapr-agents: its own OpenAIAudioClient, default model, with only OPENAI_BASE_URL set. argv: text out"""
import sys
from dapr_agents import OpenAIAudioClient
open(sys.argv[2], "wb").write(OpenAIAudioClient().create_speech({"input": sys.argv[1]}))
