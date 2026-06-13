/* knicks-pbp dump — the same game main.js calls, as one JSON object per line:
 * the score and clock, momentum, crowd, the on-floor lineup, the latest
 * play-by-play, and the Player of the Game. CPU is a rate, so each record
 * needs two samples; with --interval it streams a fresh object every N ms and
 * stops at FINAL.
 *
 *   yeet run github:yeet-src/knicks-pbp/dump.js | jq .score
 *   yeet run github:yeet-src/knicks-pbp/dump.js -- --interval 1000 --quarter-secs 8 | jq -c '.clock'
 */

import { rawSample, buildSnapshot, createGame } from "./data.js";

const args = (typeof yeet !== "undefined" && yeet.args) || {};
const INTERVAL = args.interval != null ? Math.max(100, Number(args.interval) | 0) : null;
const QUARTER_SECS = Number(args.quarter_secs) || 120;
const PACE = Number(args.pace) || undefined;
const GAP = Math.min(INTERVAL ?? 500, 500);

const round1 = (x) => Math.round(x * 10) / 10;

const game = createGame({ quarterSecs: QUARTER_SECS, pace: PACE });

function record(vm) {
  return {
    phase: vm.phase,
    quarter: vm.quarter,
    clock: vm.clock,
    score: vm.score,
    momentum: round1(vm.momentum),
    crowd: round1(vm.crowd),
    run: vm.run,
    offense: { knicks: round1(vm.offense.knicks), daemons: round1(vm.offense.daemons) },
    tempo: vm.tempo,
    cores: vm.cores,
    pog: vm.pog,
    lineup: vm.lineup.map((p) => ({ num: p.pid, player: p.name, pts: p.pts, reb: p.reb, ast: p.ast, cpu: round1(p.cpu) })),
    pbp: vm.pbp.map((l) => l.text),
  };
}

async function emit(prev) {
  const cur = await rawSample();
  const vm = game.tick(buildSnapshot(prev, cur), Date.now());
  console.log(JSON.stringify(record(vm)));
  return { cur, final: vm.phase === "FINAL" };
}

let prev = await rawSample();
await new Promise((r) => setTimeout(r, GAP));
let { cur, final } = await emit(prev);
prev = cur;

if (INTERVAL != null && !final) {
  await new Promise((resolve) => {
    const id = setInterval(async () => {
      try {
        const step = await emit(prev);
        prev = step.cur;
        if (step.final) { clearInterval(id); resolve(); }
      } catch {
        /* Keep the last good sample and try again on the next tick. */
      }
    }, INTERVAL);
  });
}
