#!/usr/bin/env bash
# knicks-pbp demo — tip-off. Puts points on the board for both teams so there's
# a game to call: CPU busy loops run up the KNICKS (user) offense, and a
# sync/IO loop feeds THE DAEMONS (system + iowait). Then it runs the game in
# the foreground with short quarters so you see a full Q1→FINAL. Everything is
# killed when you Ctrl-C out.
#
#   cd knicks-pbp && ./demo.sh
#
# Override the home burn with LOAD=N (default: one worker per core). LOAD=0
# tips off against an idle box. Pass extra flags through, e.g.
#   ./demo.sh --quarter-secs 20
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
CORES="$(nproc 2>/dev/null || echo 4)"
LOAD="${LOAD:-$CORES}"

bold=$'\e[1m'; dim=$'\e[2m'; orn=$'\e[38;5;208m'; blu=$'\e[34m'; rst=$'\e[0m'

pids=()
burn() { while :; do :; done; }
churn() { while :; do sync; dd if=/dev/zero of=/dev/null bs=1M count=256 2>/dev/null; done; }

for ((i = 0; i < LOAD; i++)); do
  burn &
  pids+=("$!")
done
churn &
pids+=("$!")

cleanup() { [ "${#pids[@]}" -gt 0 ] && kill "${pids[@]}" 2>/dev/null; }
trap cleanup EXIT INT TERM

cat <<EOF

${bold}knicks-pbp${rst} — your system, called play-by-play from the Garden floor.

Tip-off: ${bold}${LOAD}${rst} of ${bold}${CORES}${rst} cores burning to put points on the
${orn}KNICKS${rst} (user) side, plus a sync/IO loop scoring for ${blu}THE DAEMONS${rst}
(system + iowait). Watch the run build, the crowd rise, and the feed call it.
${dim}Ctrl-C ends the game.${rst}

EOF

cd "$HERE"
exec yeet run main.js --quarter-secs 30 "$@"
