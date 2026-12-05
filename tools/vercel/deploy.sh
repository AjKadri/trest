#!/usr/bin/env bash
# Deploy the static landing page (/) and app (/app/) to the Vercel project "trest" (https://trest-finance.vercel.app).
# Token: $VERCEL_TOKEN, or the git-ignored file .vercel-token at the repo root (mode 600). Never committed, never echoed.
# Usage: tools/vercel/deploy.sh check   -> create/find the project and print its assigned domain (no deployment)
#        tools/vercel/deploy.sh deploy  -> build both pages and deploy to production
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PROJECT="${VERCEL_PROJECT:-trest}"
API_URL="${VITE_API_URL:-https://trest-api.ajkadri.dev}"
OUT="$ROOT/.vercel-out"
if [ -z "${VERCEL_TOKEN:-}" ]; then
  [ -f "$ROOT/.vercel-token" ] || { echo "No token: set VERCEL_TOKEN or create $ROOT/.vercel-token"; exit 1; }
  VERCEL_TOKEN="$(tr -d '[:space:]' < "$ROOT/.vercel-token")"
fi
export VERCEL_TOKEN
api() { curl -s -H "Authorization: Bearer $VERCEL_TOKEN" -H "content-type: application/json" "$@"; }

project_json() {
  local p; p=$(api "https://api.vercel.com/v9/projects/$PROJECT")
  if echo "$p" | grep -q '"error"'; then
    p=$(api -X POST "https://api.vercel.com/v11/projects" -d "{\"name\":\"$PROJECT\",\"framework\":null}")
    echo "$p" | grep -q '"error"' && { echo "project create failed: $(echo "$p" | head -c 300)"; exit 1; }
    echo "created project $PROJECT" >&2
  fi
  echo "$p"
}

case "${1:-check}" in
  check)
    p=$(project_json)
    id=$(echo "$p" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
    echo "project: $PROJECT ($id)"
    echo "domains assigned:"; api "https://api.vercel.com/v9/projects/$id/domains" | python3 -c 'import json,sys; [print("  ", d["name"]) for d in json.load(sys.stdin).get("domains", [])]'
    ;;
  deploy)
    p=$(project_json)
    pid=$(echo "$p" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
    org=$(echo "$p" | python3 -c 'import json,sys; print(json.load(sys.stdin)["accountId"])')
    (cd "$ROOT/app" && VITE_API_URL="$API_URL" npx vite build --logLevel error)
    (cd "$ROOT/site" && VITE_API_URL="$API_URL" npx vite build --logLevel error)
    rm -rf "$OUT"; mkdir -p "$OUT/app" "$OUT/.vercel"
    cp -R "$ROOT/site/dist/." "$OUT/"
    cp -R "$ROOT/app/dist/." "$OUT/app/"
    cp "$ROOT/tools/vercel/vercel.json" "$OUT/vercel.json"
    printf '{"projectId":"%s","orgId":"%s"}\n' "$pid" "$org" > "$OUT/.vercel/project.json"
    echo "built: site + app (API $API_URL), $(find "$OUT" -type f | wc -l | tr -d ' ') files"
    cd "$OUT" && "$ROOT/tools/vercel/node_modules/.bin/vercel" deploy --prod --yes
    ;;
  *) echo "usage: $0 check|deploy"; exit 2;;
esac
