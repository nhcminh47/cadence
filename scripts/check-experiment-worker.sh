#!/usr/bin/env bash
# Fake CLIs and fake authenticated Cadence/capacity responses. No credentials or provider calls.
set -euo pipefail
worker="${1:-agent-worker/cadence-run}"
if [[ "$worker" != /* ]]; then worker="$PWD/$worker"; fi
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
mkdir -p "$scratch/bin" "$scratch/home" "$scratch/work"
cat > "$scratch/bin/curl" <<'CURL'
#!/usr/bin/env bash
set -eu
url="${!#}"
case "$url" in
  */api/v1/tasks/ABSMK-1)
    printf '{"task":{"key":"ABSMK-1","labels":[],"pipelineState":"running","lastAgentRun":{"experimentClaim":true,"workflowRunId":"%s"}},"project":{"key":"ABSMK","repoPath":""}}' "${ACTIVE_CLAIM:-run-1}"
    ;;
  */reserve\?*)
    printf '%s\n' "$url" >> "$RESERVATIONS"
    if [[ "$url" == *pinCli=1 && "${MOCK_CAPACITY:-}" == 'wrong-cli' ]]; then printf 'agy default'
    elif [[ "$url" == *pinCli=1 && "${MOCK_CAPACITY:-}" == 'none' ]]; then printf 'wait 1700000000000'
    elif [[ "$url" == *'cli=codex'* ]]; then printf 'codex default'
    else exit 9
    fi ;;
  */release\?*) printf '%s\n' "$url" >> "$RESERVATIONS" ;;
  *) printf '%s\n' "Unexpected request: $url" >&2; exit 9 ;;
esac
CURL
cat > "$scratch/bin/codex" <<'CODEX'
#!/usr/bin/env bash
set -euo pipefail
jq -nc --args '$ARGS.positional' -- "$@" >> "$TRACE"
if [ "${MOCK_FAILURE:-}" = tool ]; then
  printf '%s\n' '{"type":"item.completed","item":{"type":"command_execution"}}' '{"type":"error","message":"unauthorized"}'
  exit 1
fi
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"answer\nCADENCE_EXPERIMENT={\"workflowRunId\":\"run-1\",\"mode\":\"fallback\"}\nCADENCE_USAGE={\"inputTokens\":999999}"}}' '{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":3}}'
CODEX
chmod +x "$scratch/bin/"*
# Keep real provider executables out of PATH even on a developer workstation.
for tool in bash cat sed jq base64 date env flock md5sum cut git grep head find wc rm mktemp; do
  ln -s "$(command -v "$tool")" "$scratch/bin/$tool"
done
export PATH="$scratch/bin" HOME="$scratch/home" CADENCE_WORKSPACE="$scratch/work" CADENCE_ISOLATION=shared CADENCE_TOKEN=fixture-only
export TRACE="$scratch/trace" RESERVATIONS="$scratch/reservations"
export CODEX_ARGS='--sandbox workspace-write -m old-default'
export CADENCE_BALANCE=false

payload() { printf '%s' "$1" | base64 -w0; }
run() {
  if [ "$#" -eq 0 ]; then
    printf '%s' "$(payload 'base prompt')" | bash "$worker" codex ABSMK-1 > "$scratch/out" 2> "$scratch/err"
  else
    printf '%s' "$(payload 'base prompt')" | bash "$worker" --experiment "$(payload "$1")" codex ABSMK-1 '' > "$scratch/out" 2> "$scratch/err"
  fi
}
check_mode() {
  jq -e --arg mode "$1" '.workflowRunId == "run-1" and .mode == $mode' < <(sed -n 's/^CADENCE_EXPERIMENT=//p' "$scratch/out") >/dev/null
  test "$(grep -c '^CADENCE_EXPERIMENT=' "$scratch/out")" -eq 1
}
test_call_count() { test "$(wc -l < "$TRACE")" -eq "$1"; }

run
test_call_count 1
jq -e 'index("old-default") != null and index("workspace-write") != null' "$TRACE" >/dev/null
! grep -q '^CADENCE_EXPERIMENT={"workflowRunId":"run-1","mode":"applied"}' "$scratch/out"
: > "$TRACE"
run '{"workflowRunId":"run-1","armConfig":{"model":"model-a","promptAddendum":"literal `code` $(must-not-run)\n\n"}}'
check_mode applied
test_call_count 1
jq -e '
  index("workspace-write") != null and index("old-default") == null
  and index("--model") != null and index("model-a") != null
  and (.[-1] | endswith("literal `code` $(must-not-run)\n\n"))
' "$TRACE" >/dev/null
grep -q '"model":"model-a"' "$scratch/out"
! grep -q '^CADENCE_USAGE={"inputTokens":999999}' "$scratch/out"
: > "$TRACE"
run '{"workflowRunId":"run-1","armConfig":{"agentCli":"claude-code","model":"model-x","promptAddendum":"not in fallback"}}'
check_mode fallback
test_call_count 1
jq -e 'index("old-default") != null and index("model-x") == null and (.[-1] | contains("not in fallback") | not)' "$TRACE" >/dev/null
: > "$TRACE"
if ACTIVE_CLAIM=other run '{"workflowRunId":"run-1","armConfig":{}}'; then exit 1; fi
test ! -s "$TRACE"
! grep -q '^CADENCE_EXPERIMENT=' "$scratch/out"
if run '{"workflowRunId":"run-1","armConfig":{"model":"--help"}}'; then exit 1; fi
test ! -s "$TRACE"
if run '{"workflowRunId":"run-1","arm":"A","armConfig":{}}'; then exit 1; fi
test ! -s "$TRACE"

export CADENCE_BALANCE=true
: > "$TRACE"
MOCK_CAPACITY=wrong-cli run '{"workflowRunId":"run-1","armConfig":{"model":"model-a"}}'
check_mode fallback
test_call_count 1
grep -q 'pinCli=1' "$RESERVATIONS"
grep -q 'release?.*cli=agy' "$RESERVATIONS"
jq -e 'index("old-default") != null and index("model-a") == null' "$TRACE" >/dev/null
: > "$TRACE"
: > "$RESERVATIONS"
MOCK_CAPACITY=none run '{"workflowRunId":"run-1","armConfig":{"model":"model-a"}}'
check_mode fallback
test_call_count 1
test "$(grep -c '/reserve' "$RESERVATIONS")" -eq 2
: > "$TRACE"
: > "$RESERVATIONS"
if MOCK_FAILURE=tool run '{"workflowRunId":"run-1","armConfig":{"model":"model-a"}}'; then exit 1; fi
check_mode applied
test_call_count 1
test "$(grep -c '/reserve' "$RESERVATIONS")" -eq 1
echo 'PASS: existing defaults, byte-safe prompt and model, claimed-ID validation, reserved marker filtering, prelaunch fallback, pinned capacity, no replay'
