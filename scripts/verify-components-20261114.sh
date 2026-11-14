#!/bin/bash
# Component verification — post 2026.11.3 upgrade (2026-11-14). Read-only, non-destructive.
# Adapted from verify-components-20260930.sh:
#   - version 2026.11.3
#   - 16 plugins loaded (memory-lancedb self-disables: embedding config is a
#     separate, pre-existing gap; the slot stays memory-core)
#   - agent schema v27, ewt control-plane schema v19
#   - health JSON no longer carries plugins.slots (read the slot from config)
#   - bundled dist chunk names are hashed, so fork-stack checks grep dist/ trees
PASS=0; FAIL=0
ck() { # name, command... (exit 0 = pass)
  local name="$1"; shift
  local out; out=$("$@" 2>&1); local rc=$?
  out=${out:0:300}
  if [ $rc -eq 0 ]; then PASS=$((PASS+1)); echo "PASS  $name — ${out:0:120}"
  else FAIL=$((FAIL+1)); echo "FAIL  $name (rc=$rc) — ${out:0:200}"; fi
}
healthjson() {
  (cd "$HOME/openclaw" && ./openclaw.mjs gateway call health --timeout 90000 2>/dev/null) \
    | sed -n '/^{/,$p'
}

echo "== 1. Gateway =="
ck "gateway version (expect 2026.11.3)" bash -c 'cd ~/openclaw && ./openclaw.mjs --version | grep -q "2026.11.3"'
ck "gateway health rpc ok:true" bash -c "$(declare -f healthjson); healthjson | grep -q '\"ok\": true'"
ck "usage.ledger custom RPC (fork patch)" bash -c 'cd ~/openclaw && ./openclaw.mjs gateway call usage.ledger >/dev/null'
ck "paired node runtime alive" bash -c 'launchctl print gui/$(id -u)/ai.openclaw.node 2>/dev/null | grep -q "state = running"'

echo "== 2. Plugins (16 expected loaded, 0 failed) =="
ck "16 plugins loaded, 0 failed" bash -c "$(declare -f healthjson); healthjson | /usr/bin/python3 ~/openclaw/scripts/verify-plugin-count-20261114.py"
ck "memory slot = memory-core (config)" /usr/bin/python3 -c 'import json,os;c=json.load(open(os.path.expanduser("~/.openclaw/openclaw.json")));s=c["plugins"]["slots"];print(s);raise SystemExit(0 if s["memory"]=="memory-core" else 1)'
ck "ewt control plane sqlite live (<30min)" bash -c 'test $(find ~/.openclaw/plugins/ewt-handoff-contracts/control-plane-v2-final.sqlite-wal -mmin -30)'
ck "ewt bridge serves tools" bash -c 'grep -l "reLogFingerprints\|live-assignment" ~/.openclaw/extensions/ewt-handoff-contracts/dist/store-maintenance/session-cap-guard.js >/dev/null'
ck "agent schema v27 live" bash -c '/usr/bin/sqlite3 "$HOME/.openclaw/agents/main/agent/openclaw-agent.sqlite" "PRAGMA user_version;" | grep -qx 27'
ck "ewt control-plane schema v19 live" bash -c '/usr/bin/sqlite3 "file:$HOME/.openclaw/plugins/ewt-handoff-contracts/control-plane-v2-final.sqlite?mode=ro" "PRAGMA user_version;" | grep -qx 19'
ck "memory CLI answers (memory-core)" bash -c 'cd ~/openclaw && ./openclaw.mjs memory search "handoff" --agent oscar >/dev/null'

echo "== 3. Local services =="
ck "reranker :8089" curl -sf -m 4 http://127.0.0.1:8089/health
ck "searxng-fallback :8890" curl -sf -m 4 http://127.0.0.1:8890/healthz
ck "lmstudio embeddings :1234" curl -sf -m 4 http://127.0.0.1:1234/v1/models
ck "lancedb store dir" bash -c 'test -d ~/.openclaw/memory/lancedb/memories.lance'

echo "== 4. rtk stack =="
ck "rtk binary" /opt/homebrew/bin/rtk --version
ck "rtk hook check" bash -c '/opt/homebrew/bin/rtk hook check "git status --short" >/dev/null'
ck "rtk-rewrite decisions fresh (<15min)" bash -c 'test $(find ~/.openclaw/logs/rtk-rewrite.decisions.jsonl -mmin -15)'
ck "model-router decisions fresh (<15min)" bash -c 'test $(find ~/.openclaw/logs/model-router.decisions.jsonl -mmin -15)'

echo "== 5. lossless-claw =="
ck "lcm log fresh (<10min)" bash -c 'find ~/.openclaw/logs/lossless-claw.log -mmin -10 >/dev/null && tail -3 ~/.openclaw/logs/lossless-claw.log | grep -qi "lcm\|afterTurn"'

echo "== 6. Channels =="
ck "slack socket mode connected" bash -c 'grep -a "socket mode connected" ~/Library/Logs/openclaw/gateway.log | tail -1 | grep -q "$(date +%Y-%m-%d)"'

echo "== 7. Fork stack compiled into dist =="
ck "heartbeat turn-receipt" bash -c 'grep -rl "turn-receipt-missing" ~/openclaw/dist/ >/dev/null'
ck "zero-transcript watchdog" bash -c 'grep -rl "zero-transcript" ~/openclaw/dist/ >/dev/null'
ck "BUG-018 pre-stream 5xx retry" bash -c 'grep -rl "retryTransientPreStream5xx" ~/openclaw/dist/ >/dev/null'
ck "mid-stream drop retry" bash -c 'grep -rl "MAX_MIDSTREAM_DROP_RETRIES\|midstream-drop" ~/openclaw/dist/ >/dev/null'
ck "usage ledger RPC handler" bash -c 'grep -rl "usage.ledger" ~/openclaw/dist/ >/dev/null'
ck "loop governor compiled" bash -c 'grep -rl "checkLoopGovernorAdmissionForAdmissionScope" ~/openclaw/dist/ >/dev/null'
ck "session rotation reason in bundle" bash -c 'grep -rl "session-rotation-changed" ~/openclaw/dist/ >/dev/null'
ck "openai-responses transport health" bash -c 'grep -rl "OPENCLAW_OPENAI_RESPONSES_TRANSPORT_HEALTH_DISABLED" ~/openclaw/dist/ >/dev/null'

echo
echo "RESULT: $PASS passed, $FAIL failed"
[ $FAIL -eq 0 ]