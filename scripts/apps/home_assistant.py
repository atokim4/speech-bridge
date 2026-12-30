"""Home Assistant: onboard a running server, add the OpenAI integration through its own config flow, let its TTS
entity speak. argv: server text out"""
import json, os, sys, time, urllib.parse, urllib.request as u
base, text, out = sys.argv[1:4]
CID = base + "/"
def call(path, body=None, token=None, form=False):
    data = None if body is None else (urllib.parse.urlencode(body) if form else json.dumps(body)).encode()
    h = {"content-type": "application/x-www-form-urlencoded" if form else "application/json"}
    if token: h["authorization"] = f"Bearer {token}"
    return u.urlopen(u.Request(base + path, data, h), timeout=90)
saved = os.path.join(os.path.dirname(os.path.abspath(out)), "ha-refresh")
if not os.path.exists(saved):
    code = json.load(call("/api/onboarding/users", {"client_id": CID, "name": "Local", "username": "local",
                                                  "password": "local-Pass-1", "language": "en"}))["auth_code"]
    tok = json.load(call("/auth/token", {"grant_type": "authorization_code", "code": code, "client_id": CID}, form=True))
    open(saved, "w").write(tok["refresh_token"])
    flow = json.load(call("/api/config/config_entries/flow", {"handler": "openai_conversation"}, tok["access_token"]))
    done = json.load(call(f"/api/config/config_entries/flow/{flow['flow_id']}", {"api_key": "sk-local"}, tok["access_token"]))
    print("config flow:", done["type"], done.get("errors"))
    time.sleep(5)
tok = json.load(call("/auth/token", {"grant_type": "refresh_token", "refresh_token": open(saved).read(), "client_id": CID}, form=True))
t = tok["access_token"]
ids = [s["entity_id"] for s in json.load(call("/api/states", token=t)) if s["entity_id"].startswith("tts.")]
print("tts entities:", ids)
url = json.load(call("/api/tts_get_url", {"engine_id": ids[0], "message": text, "cache": False}, t))["path"]
open(out, "wb").write(call(url, token=t).read())
