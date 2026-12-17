#!/usr/bin/env bash
# Regenerate the README screenshots (docs/screenshots/*.png).
#
# Runs the real pi TUI in a private tmux server with this extension loaded, talking
# to a fake Anthropic API (mock.py) that streams scripted replies and sends the
# anthropic-ratelimit-unified-* headers. Your ~/.pi is not used and no tokens are spent.
#
# Needs: pi, tmux, python3, chromium, magick (ImageMagick), JetBrains Mono (falls back
# to any monospace font). Usage: docs/screenshots/generate.sh [scenario...]
# Scenarios: progress stopped holding ceiling_stop (default: all).
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
WORK=/tmp/pi-usage-cap-screenshots
PORT=${PORT:-8765}
SOCK=pi-usage-cap-shots
T="tmux -L $SOCK"
COLS=100

for bin in pi tmux python3 chromium magick; do
  command -v "$bin" >/dev/null || { echo "missing: $bin" >&2; exit 1; }
done

cleanup() {
  $T kill-server 2>/dev/null || true
  [[ -n ${MOCK_PID:-} ]] && kill "$MOCK_PID" 2>/dev/null || true
}
trap cleanup EXIT

# ---- sandbox: fake HOME, pi config, toy project ---------------------------------
rm -rf "$WORK"
mkdir -p "$WORK/agent" "$WORK/out" "$WORK/home/Code/my-app/src"
cat > "$WORK/agent/settings.json" <<EOF
{ "packages": ["$REPO"], "quietStartup": true, "theme": "dark",
  "defaultProvider": "anthropic", "defaultModel": "claude-opus-5-5",
  "defaultThinkingLevel": "low", "lastChangelogVersion": "$(pi --version)" }
EOF
echo "{ \"providers\": { \"anthropic\": { \"baseUrl\": \"http://127.0.0.1:$PORT\" } } }" > "$WORK/agent/models.json"
APP="$WORK/home/Code/my-app"
printf 'app.use(adminRouter)\napp.use(apiRouter)\napp.use(requireAuth)\n' > "$APP/src/server.ts"
printf 'export const adminRouter = Router()\nexport const apiRouter = Router()\n' > "$APP/src/routes.ts"
echo '// auth.ts' > "$APP/src/auth.ts"
echo '// db.ts' > "$APP/src/db.ts"
git -C "$APP" init -q -b main
cat > "$WORK/tmux.conf" <<'EOF'
set -g extended-keys on
set -g default-terminal "tmux-256color"
set -as terminal-features ",*:RGB"
set -g status off
EOF

# The agent's replies, one per model request, in order.
SCRIPT='[
 {"text": "Let me look at how the routes are wired up.", "bash": "grep -n '"'app.use'"' src/server.ts"},
 {"text": "The auth middleware is registered after the routers. Checking the admin router.", "bash": "grep -in '"'router'"' src/routes.ts"},
 {"text": "Confirmed. Moving `requireAuth` above the routers and adding a test.", "bash": "cat src/auth.ts"},
 {"text": "Running the test suite.", "bash": "ls src"},
 {"text": "Checking the session store too.", "bash": "cat src/db.ts"},
 {"text": "One more look at the server bootstrap.", "bash": "cat src/server.ts"},
 {"text": "Done: `requireAuth` now runs before every router, and `/admin` returns 401 without a session."}]'
FINAL=$(python3 -c 'import json,sys; s=json.loads(sys.argv[1]); print(json.dumps(s[:2]+s[-1:]))' "$SCRIPT")

python3 "$HERE/mock.py" "$PORT" "$WORK/state.json" &
MOCK_PID=$!

# ---- helpers ---------------------------------------------------------------------
# state JSON: u5/u7 starting utilization, step5/step7 per request, out = output tokens
state() { echo "$1" > "$WORK/state.json"; }

start() { # start ROWS
  $T kill-server 2>/dev/null || true
  rm -rf "$WORK/agent/sessions"
  $T -f "$WORK/tmux.conf" new-session -d -s d -x $COLS -y "$1" -c "$APP" \
    "env HOME=$WORK/home PI_CODING_AGENT_DIR=$WORK/agent ANTHROPIC_API_KEY=sk-ant-demo \
     PI_OFFLINE=1 PI_TRUE_COLOR=1 COLORTERM=truecolor pi"
  wait_for 'claude-opus'
}

wait_for() { # wait_for REGEX: poll the screen until it matches (15s)
  for _ in $(seq 150); do
    $T capture-pane -t d -p | grep -qE "$1" && { sleep 0.3; return; }
    sleep 0.1
  done
  echo "timed out waiting for: $1" >&2
  $T capture-pane -t d -p >&2
  exit 1
}

typ() { $T send-keys -t d -l "$1"; sleep 0.2; $T send-keys -t d Enter; }
clear_editor() { for _ in $(seq "$1"); do $T send-keys -t d BSpace; done; }

shot() { # shot NAME TITLE
  $T capture-pane -t d -e -p -N > "$WORK/out/$1.ansi"
  python3 "$HERE/ansi2html.py" "$WORK/out/$1.ansi" "$WORK/out/$1.html" "$2"
  chromium --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=2 \
    --window-size=1100,1100 --screenshot="$WORK/out/$1.png" "file://$WORK/out/$1.html" >/dev/null 2>&1
  magick "$WORK/out/$1.png" -trim +repage -bordercolor '#11111b' -border 40 "$HERE/$1.png"
  echo "wrote docs/screenshots/$1.png"
}

PROMPT='Why can I reach /admin without logging in? Fix it.'

# ---- scenarios -----------------------------------------------------------------
progress() {
  state "{\"u5\": 38, \"step5\": 2, \"u7\": 22, \"step7\": 0.4, \"out\": 3000, \"script\": $FINAL}"
  start 36
  typ '/cap $5 +20% 95%5h'; wait_for 'Usage caps:'
  typ "$PROMPT"; wait_for 'Done:'
  shot 01-progress "pi - caps in use"
  typ '/cap'; wait_for 'Usage caps: \$5 \('
  shot 02-show "pi - /cap shows progress"
}

stopped() {
  state "{\"u5\": 51, \"step5\": 3, \"u7\": 30, \"step7\": 0.6, \"out\": 3000, \"script\": $SCRIPT}"
  start 40
  typ '/cap +10%'; wait_for 'Usage caps:'
  typ "$PROMPT"; wait_for 'Operation aborted'
  shot 03-stopped "pi - budget reached, run stopped"
  typ 'continue'; wait_for 'Done:'
  shot 04-raised "pi - next message raises the cap and continues"
}

holding() {
  state "{\"u5\": 90, \"step5\": 3, \"u7\": 30, \"step7\": 0.6, \"out\": 3000, \"script\": $SCRIPT}"
  start 34
  typ '/cap $10 95%5h'; wait_for 'Usage caps:'
  typ "$PROMPT"; wait_for 'Esc to stop'
  shot 06-holding "pi - ceiling hit, holding until the 5h window resets"
}

ceiling_stop() {
  state "{\"u5\": 90, \"step5\": 3, \"u7\": 30, \"step7\": 0.6, \"out\": 3000, \"script\": $SCRIPT}"
  start 34
  typ '/cap 95%5h stop'; wait_for 'Usage caps:'
  typ "$PROMPT"; wait_for 'Send a message to continue anyway'
  shot 07-ceiling-stop "pi - ceiling hit with stop, run stopped"
  typ 'continue'; wait_for 'Done:'

}

for s in "${@:-progress stopped holding ceiling_stop}"; do
  for name in $s; do "$name"; done
done
