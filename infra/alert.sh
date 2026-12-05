#!/usr/bin/env bash
# Runs every minute (sh-alert.timer). Reads /health; if overall status or tradingOk has been false for more than
# ALERT_AFTER_S (default 300 s), sends one alert to ntfy.sh/$ALERT_NTFY_TOPIC, then one recovery message when it
# is healthy again. State lives in $STATE_DIR/status/alert.json. A daily reset (~15 s down) never alerts.
set -uo pipefail
APP_DIR="${APP_DIR:-/opt/solana-hack}"
set -a; source "$APP_DIR/infra/config.env"; set +a
: "${ALERT_NTFY_TOPIC:?set ALERT_NTFY_TOPIC in config.env}"
AFTER="${ALERT_AFTER_S:-300}"
STATE="$STATE_DIR/status/alert.json"
now=$(date +%s)

h=$(curl -s -m 20 "http://127.0.0.1:$API_PORT/health" || true)
read -r ok trading reason <<<"$(printf '%s' "$h" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
    c = d.get("checks", {})
    bad = [k for k, v in c.items() if v is False]
    t = d.get("trading", {})
    why = ",".join(bad) or "none"
    if t.get("reason"): why += "|" + t["reason"].replace(" ", "_")
    print(str(bool(d.get("ok"))).lower(), str(bool(c.get("tradingOk"))).lower(), why)
except Exception:
    print("false false gateway_unreachable")
')"
healthy=$([ "$ok" = true ] && [ "$trading" = true ] && echo 1 || echo 0)

badSince=0; alerted=0
[ -f "$STATE" ] && read -r badSince alerted <<<"$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("badSince",0), int(d.get("alerted",False)))' "$STATE" 2>/dev/null || echo "0 0")"

notify() { # $1 title, $2 priority, $3 tags, $4 body
  curl -s -m 15 -H "Title: $1" -H "Priority: $2" -H "Tags: $3" -d "$4" "https://ntfy.sh/$ALERT_NTFY_TOPIC" >/dev/null && echo "$(date -u +%FT%TZ) alert: sent '$1'"
}
host="${PUBLIC_SITE_HOST:-$PUBLIC_HOST}"
if [ "$healthy" = 1 ]; then
  if [ "$alerted" = 1 ]; then
    notify "Trest recovered" default white_check_mark "Health is green again after $(( (now - badSince) / 60 )) min. https://$host/health"
  fi
  badSince=0; alerted=0
else
  [ "$badSince" = 0 ] && badSince=$now
  if [ "$alerted" = 0 ] && [ $(( now - badSince )) -ge "$AFTER" ]; then
    notify "Trest health red for $(( (now - badSince) / 60 )) min" high warning "Failing: ${reason//|/ ; }. ok=$ok tradingOk=$trading. https://$host/health" && alerted=1
  fi
fi
printf '{"badSince":%s,"alerted":%s,"lastCheck":%s,"healthy":%s,"reason":"%s"}\n' "$badSince" "$([ "$alerted" = 1 ] && echo true || echo false)" "$now" "$([ "$healthy" = 1 ] && echo true || echo false)" "$reason" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"
