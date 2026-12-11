#!/usr/bin/env bash
# Seed a Janus demo scenario into an existing Jira project and Confluence space.
#
#   payments v2.4.0  -> BLOCK  (open security-critical bug in the release)
#   checkout v2.4.1  -> WARN   (rollback runbook stale; see DEMO_SCRIPT.md for timing)
#   search   v2.5.0  -> PASS   (clean)
#
# Required env: JIRA_SITE (yoursite.atlassian.net), ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN
# Optional env: SHIP_PROJECT (default SHIP), CONFLUENCE_SPACE (default REL),
#               TASK_TYPE (default Task), BUG_TYPE (default Bug)
# Needs: curl, jq. Everything created carries the label janus-demo.
set -euo pipefail

: "${JIRA_SITE:?set JIRA_SITE, e.g. yoursite.atlassian.net}"
: "${ATLASSIAN_EMAIL:?set ATLASSIAN_EMAIL}"
: "${ATLASSIAN_API_TOKEN:?set ATLASSIAN_API_TOKEN}"
PROJECT="${SHIP_PROJECT:-SHIP}"
SPACE="${CONFLUENCE_SPACE:-REL}"
TASK_TYPE="${TASK_TYPE:-Task}"
BUG_TYPE="${BUG_TYPE:-Bug}"
case "$JIRA_SITE" in
  http://*|https://*) BASE="$JIRA_SITE" ;;
  *) BASE="https://$JIRA_SITE" ;;
esac
BASE="${BASE%/}"

for bin in curl jq; do
  command -v "$bin" >/dev/null || { echo "missing dependency: $bin" >&2; exit 1; }
done

# Credentials go to curl on stdin, never on the command line (keeps them out of `ps`).
api() {
  local method="$1" path="$2" body="${3:-}"
  local args=(-sS -X "$method" -H "Accept: application/json" -w '\n%{http_code}' -K -)
  [[ -n "$body" ]] && args+=(-H "Content-Type: application/json" --data-binary "$body")
  local out code
  out="$(printf 'user = "%s:%s"\n' "$ATLASSIAN_EMAIL" "$ATLASSIAN_API_TOKEN" | curl "${args[@]}" "$BASE$path")"
  code="${out##*$'\n'}"
  out="${out%$'\n'*}"
  if [[ "$code" -ge 400 ]]; then
    echo "error: $method $path returned HTTP $code" >&2
    echo "$out" | jq -r '.errorMessages[]?, (.errors // {} | to_entries[] | "\(.key): \(.value)"), .message? // empty' >&2 2>/dev/null || true
    exit 1
  fi
  printf '%s' "$out"
}

echo "Checking $PROJECT and Confluence space $SPACE on $BASE ..."
PROJECT_ID="$(api GET "/rest/api/3/project/$PROJECT" | jq -r '.id')"
SPACE_ID="$(api GET "/wiki/api/v2/spaces?keys=$SPACE" | jq -r '.results[0].id // empty')"
[[ -n "$SPACE_ID" ]] || { echo "Confluence space $SPACE not found. Set CONFLUENCE_SPACE to the key of an existing space (default REL)." >&2; exit 1; }

existing="$(api POST /rest/api/3/search/jql "$(jq -nc --arg p "$PROJECT" \
  '{jql: "project = \"\($p)\" AND labels = janus-demo", fields: ["summary"], maxResults: 20}')" \
  | jq -r '[.issues[].key] | join(" ")')"
if [[ -n "$existing" ]]; then
  echo "Already seeded ($existing). Delete issues labelled janus-demo to reseed." >&2
  exit 1
fi

version() {
  local name="$1" id
  id="$(api GET "/rest/api/3/project/$PROJECT/versions" | jq -r --arg n "$name" '.[] | select(.name == $n) | .id' | head -n1)"
  if [[ -z "$id" ]]; then
    api POST /rest/api/3/version "$(jq -nc --arg n "$name" --argjson p "$PROJECT_ID" '{name: $n, projectId: $p}')" >/dev/null
  fi
}

issue() {
  local type="$1" summary="$2" fix="$3"; shift 3
  local labels
  labels="$(printf '%s\n' janus-demo "$@" | jq -R . | jq -sc .)"
  api POST /rest/api/3/issue "$(jq -nc --arg p "$PROJECT" --arg t "$type" --arg s "$summary" --arg v "$fix" --argjson l "$labels" \
    '{fields: {project: {key: $p}, issuetype: {name: $t}, summary: $s, labels: $l, fixVersions: [{name: $v}]}}')" \
    | jq -r '.key'
}

page() {
  local title="$1" service="$2" id
  id="$(api POST /wiki/api/v2/pages "$(jq -nc --arg s "$SPACE_ID" --arg t "$title" --arg svc "$service" '{
      spaceId: $s, status: "current", title: $t,
      body: {representation: "storage", value: ("<h2>Rollback: " + $svc + "</h2><ol><li>Freeze deploys in the release channel.</li><li>Redeploy the previous tag.</li><li>Verify health checks and error rate for 15 minutes.</li><li>Post the incident note.</li></ol>")}
    }')" | jq -r '.id')"
  api POST "/wiki/rest/api/content/$id/label" \
    "$(jq -nc --arg svc "$service" '[{prefix: "global", name: "runbook"}, {prefix: "global", name: "janus-demo"}, {prefix: "global", name: $svc}]')" >/dev/null
  echo "$id"
}

echo "Creating versions ..."
for v in v2.4.0 v2.4.1 v2.5.0; do version "$v"; done

echo "Creating issues ..."
PAY="$(issue "$TASK_TYPE" "Release payments v2.4.0" v2.4.0 service:payments)"
SEC="$(issue "$BUG_TYPE" "SQL injection in refund endpoint" v2.4.0 security-critical service:payments)"
CHK="$(issue "$TASK_TYPE" "Release checkout v2.4.1" v2.4.1 service:checkout)"
SRC="$(issue "$TASK_TYPE" "Release search v2.5.0" v2.5.0 service:search)"

echo "Creating Confluence runbooks ..."
page "Payments rollback runbook" payments >/dev/null
page "Checkout rollback runbook" checkout >/dev/null
page "Search rollback runbook" search >/dev/null

cat <<EOF

Seeded on $BASE
  $PAY  payments v2.4.0  expect BLOCK (open security bug $SEC)
  $CHK  checkout v2.4.1  expect WARN once its runbook is older than maxStaleDocDays
  $SRC  search   v2.5.0  expect PASS

Try:  /janus-check $PAY
Fix:  move $SEC to Done, then re-run the gate.
EOF
