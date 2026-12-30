#!/bin/bash
# n8n: the stock OpenAI node ("Generate Audio") in a real `n8n execute`; the credential's Base URL is the only change.
# usage: n8n.sh <n8n bin> <base url> <text> <out>
set -e; N=$1; B=$2; T=$3; O=$4; D=$(mktemp -d)
export N8N_RUNNERS_BROKER_PORT=$((20000 + RANDOM % 20000)) N8N_USER_FOLDER=$D N8N_DIAGNOSTICS_ENABLED=false N8N_ENCRYPTION_KEY=local-key
python3 - "$B" "$T" "$D" <<'P'
import json, sys
b, t, d = sys.argv[1:]
json.dump([{"id": "cred1", "name": "OpenAI", "type": "openAiApi", "data": {"apiKey": "sk-local", "url": b}}], open(d + "/c.json", "w"))
json.dump([{"id": "wf1", "name": "speak", "active": False, "settings": {}, "nodes": [
  {"id": "1", "name": "Start", "type": "n8n-nodes-base.manualTrigger", "typeVersion": 1, "position": [0, 0], "parameters": {}},
  {"id": "2", "name": "Speak", "type": "@n8n/n8n-nodes-langchain.openAi", "typeVersion": 2, "position": [200, 0],
   "parameters": {"resource": "audio", "operation": "generate", "input": t, "options": {}},
   "credentials": {"openAiApi": {"id": "cred1", "name": "OpenAI"}}}],
  "connections": {"Start": {"main": [[{"node": "Speak", "type": "main", "index": 0}]]}}}], open(d + "/w.json", "w"))
P
$N import:credentials --input=$D/c.json >/dev/null; $N import:workflow --input=$D/w.json >/dev/null
$N execute --id=wf1 --rawOutput > $D/out.json 2>$D/err || { tail -n 20 $D/out.json $D/err; exit 1; }
python3 - "$D" "$O" <<'P'
import base64, glob, json, os, sys
d, o = sys.argv[1:]
s = open(d + "/out.json").read(); r = json.loads(s[s.index("{"):])
run = r["data"]["resultData"]["runData"]["Speak"][0]
if run.get("error"): sys.exit("node error: " + str(run["error"].get("message")))
b = run["data"]["main"][0][0]["binary"]["data"]
if b.get("id"):  # stored on disk
    data = open(glob.glob(d + "/.n8n/**/" + b["id"].split(":", 1)[1], recursive=True)[0], "rb").read()
else: data = base64.b64decode(b["data"])
open(o, "wb").write(data)
P
rm -rf "$D"
