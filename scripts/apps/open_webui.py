"""Open WebUI: sign up on a running server, press the read-aloud endpoint. argv: server text out"""
import json, sys, urllib.request as u
base, text, out = sys.argv[1:4]
def post(path, body, token=None):
    h = {"content-type": "application/json", **({"authorization": f"Bearer {token}"} if token else {})}
    return u.urlopen(u.Request(base + path, json.dumps(body).encode(), h), timeout=60)
who = {"email": "a@example.com", "password": "local-Pass-1", "name": "Local"}
try: token = json.load(post("/api/v1/auths/signup", who))["token"]
except u.HTTPError: token = json.load(post("/api/v1/auths/signin", who))["token"]
open(out, "wb").write(post("/api/v1/audio/speech", {"input": text, "voice": "alloy"}, token).read())
