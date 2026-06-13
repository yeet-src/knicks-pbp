/* knicks-pbp data layer — turns the sysgraph into a live basketball game:
 * a running score, a game clock, momentum, a crowd-noise meter, and a derived
 * play-by-play feed. CPU is a rate, so offense is a delta between two samples:
 * per-process user/system ticks, normalized to "percent of one core" (100 =
 * one core pegged), summed across the box. The Knicks run on user time; THE
 * DAEMONS counter with system + iowait.
 *
 * main.js and dump.js share this; nothing here knows about colors or columns.
 * It is telemetry in basketball drag — there is no live NBA data here, and no
 * network access to fetch any. */

const QUERY = `{
  host { uptime { uptime } ticks_per_second }
  load_average { one five fifteen }
  cpu { num_cores }
  kernel_stats { total { iowait_ms } }
  network_interface_stats { name recv_bytes sent_bytes }
  procs {
    pid
    cmdline
    stat { comm utime stime starttime num_threads rss_bytes state }
  }
}`;

const BYTES_PER_MB = 1024 * 1024;

// ── small pure helpers ────────────────────────────────────────────────
export const clamp = (lo, x, hi) => (x < lo ? lo : x > hi ? hi : x);
export const ema = (prev, x, a) => prev + (x - prev) * a;
const clampPos = (x) => (x > 0 && Number.isFinite(x) ? x : 0);
const hash = (i) => { const x = Math.sin(i * 12.9898 + 4.1) * 43758.5453; return x - Math.floor(x); };

// MM:SS from a (possibly fractional) second count, never negative.
export const fmtClock = (secs) => {
  const s = secs > 0 ? secs : 0;
  const m = (s / 60) | 0;
  const r = (s % 60) | 0;
  return `${m < 10 ? "0" : ""}${m}:${r < 10 ? "0" : ""}${r}`;
};

export const trunc = (s, n) => {
  s = String(s ?? "");
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
};

// argv[0] basename, falling back to the kernel `comm`; short and printable.
const procName = (p) => {
  let n = Array.isArray(p.cmdline) && p.cmdline[0] ? p.cmdline[0] : p.stat?.comm ?? "?";
  const slash = n.lastIndexOf("/");
  if (slash >= 0) n = n.slice(slash + 1);
  n = n.replace(/[^\x20-\x7e]/g, "").trim();
  return n || (p.stat?.comm ?? "?");
};

// ── telemetry ─────────────────────────────────────────────────────────
// One graph round-trip, flattened to the raw counters we diff. `tsMs` is the
// wall clock at sample time — the denominator for every rate below.
export async function rawSample() {
  const res = await yeet.graph.query(QUERY);
  const d = (res && res.data) || {};

  const procs = [];
  for (const p of d.procs || []) {
    const s = p.stat;
    if (!s) continue;
    procs.push({
      pid: p.pid,
      name: procName(p),
      utime: s.utime || 0,
      stime: s.stime || 0,
      starttime: s.starttime || 0,
      threads: s.num_threads || 0,
      rssBytes: s.rss_bytes || 0,
    });
  }

  let netBytes = 0;
  for (const i of d.network_interface_stats || []) {
    if (i.name === "lo") continue;
    netBytes += (i.recv_bytes || 0) + (i.sent_bytes || 0);
  }

  return {
    tsMs: Date.now(),
    uptimeSecs: d.host?.uptime?.uptime ?? 0,
    clkTck: d.host?.ticks_per_second || 100,
    ncores: d.cpu?.num_cores ?? 1,
    load1: d.load_average?.one ?? 0,
    iowaitMs: d.kernel_stats?.total?.iowait_ms ?? 0,
    netBytes,
    procs,
  };
}

// Ticks scheduled over `elapsedS` seconds, as percent of a single core.
const tickPct = (dTicks, clkTck, elapsedS) => clampPos((dTicks / clkTck / elapsedS) * 100);

// Build a normalized game snapshot from two raw samples. A process is matched
// across samples by (pid, starttime) so a recycled PID can't inherit a
// predecessor's counters and spike a bogus basket.
export function buildSnapshot(prev, cur) {
  const elapsedS = prev ? (cur.tsMs - prev.tsMs) / 1000 : 0;
  const live = elapsedS > 0.02;

  const before = new Map();
  if (prev) for (const p of prev.procs) before.set(`${p.pid}:${p.starttime}`, p);

  let knicks = 0, daemons = 0;
  const procs = [];
  for (const p of cur.procs) {
    const old = live ? before.get(`${p.pid}:${p.starttime}`) : null;
    const userPct = old ? tickPct(p.utime - old.utime, cur.clkTck, elapsedS) : 0;
    const sysPct = old ? tickPct(p.stime - old.stime, cur.clkTck, elapsedS) : 0;
    knicks += userPct;
    daemons += sysPct;
    procs.push({
      pid: p.pid,
      name: p.name,
      cpu: userPct + sysPct,
      rssMB: p.rssBytes / BYTES_PER_MB,
      threads: p.threads,
      ageSec: clampPos(cur.uptimeSecs - p.starttime / cur.clkTck),
    });
  }
  const iowaitPct = live ? clampPos((cur.iowaitMs - prev.iowaitMs) / (elapsedS * 10)) : 0;
  daemons += iowaitPct;

  const netBps = live ? clampPos((cur.netBytes - prev.netBytes) / elapsedS) : 0;
  procs.sort((a, b) => (a.cpu < b.cpu ? 1 : a.cpu > b.cpu ? -1 : 0));

  return {
    t: cur.tsMs,
    live,
    cores: cur.ncores,
    knicksOffense: knicks,    // percent-of-one-core, summed
    daemonsOffense: daemons,
    load1: cur.load1,
    netBps,
    procs,
  };
}

// ── play-by-play templates ────────────────────────────────────────────
// Every event the engine derives maps to a line here; the renderer adds the
// ">> " marker. COOLDOWN (ms) throttles each type so a burst of load can't
// flood the feed (0 = as often as it fires: tip-off, quarters, the final).
export const PBP = {
  tipoff:      ()  => "TIP-OFF from Madison Square Garden",
  sub:         (c) => `SUB: ${c.name} (#${c.pid}) checks in`,
  foul_out:    (c) => `${c.name} FOULS OUT after a monster shift`,
  bucket:      (c) => `${c.name} coast to coast — BUCKET (+${c.pts})`,
  three:       (c) => `${c.name} from way downtown — ${c.pts} POINTS`,
  heater:      (c) => `${c.name} can't miss — ${c.cpu}% from the floor`,
  knicks_run:  (c) => `${c.run}-0 RUN — the Garden is SHAKING`,
  daemon_run:  (c) => `timeout New York — the Daemons are cooking`,
  gassed:      ()  => "Knicks gassed — Thibs calls timeout",
  fastbreak:   ()  => "Fast break the length of the floor",
  quarter_end: (c) => `END OF Q${c.q}`,
  halftime:    ()  => "HALFTIME at the Garden",
  final:       (c) => `FINAL · Player of the Game: ${c.name}`,
};

const COOLDOWN = {
  tipoff: 0, sub: 0, foul_out: 6000, bucket: 4500, three: 4500, heater: 12000,
  knicks_run: 9000, daemon_run: 9000, gassed: 20000, fastbreak: 8000,
  quarter_end: 0, halftime: 0, final: 0,
};

// ── the game ──────────────────────────────────────────────────────────
const QUARTER_DISPLAY = 720;   // 12:00 on the game clock
const LINEUP = 5;
const POINTS_FLOOR = 15;       // offense (%-of-core) below this never advances
const SUB_CPU = 25;            // a new process entering the lineup this hot subs in
const FOUL_CPU = 80;           // ...a process this hot that then vanishes fouls out
const BUCKET_CPU = 140;        // a single process this hot draws its own call
const RUN_STEP = 8;            // a run is called every 8 unanswered points
const GASSED_MB = 1200;        // top process RSS that triggers a timeout
const NET_SPIKE = 8 << 20;     // bytes/sec that breaks the other way

export function createGame(opts = {}) {
  const quarterSecs = Math.max(1, Number(opts.quarterSecs) || 120);
  // A possession costs `pace` offense-percent-seconds. Around a reference
  // ~1.2 busy cores over four 120s quarters this lands a believable ~100-point
  // game; heavier load runs it up, a quiet box keeps it low. Tunable via --pace.
  const pace = Number(opts.pace) || 1100;
  const startMs = opts.startMs ?? Date.now();

  const g = {
    score: { knicks: 0, daemons: 0 },
    meter: { knicks: 0, daemons: 0 },
    baskets: 0,
    momentum: 0, crowd: 0,
    run: { team: null, pts: 0, called: 0 },
    players: new Map(),       // pid → { pid, name, pts }
    pbp: [],                  // ring buffer of { t, text }
    cool: new Map(),          // event key → last-emit ms
    knownPids: new Set(),
    hotPids: new Map(),
    seeded: false,
    quarter: 0, phase: "PRE",
    netBase: 0,
    lastTickT: startMs,
    last: null,
  };

  // The clock is a pure function of wall time, so it advances even if a sample
  // stalls. Quarters 0..3 count down 12:00→0:00, then FINAL. Never negative.
  const clockAt = (now) => {
    const elapsed = Math.max(0, (now - startMs) / 1000);
    const q = Math.floor(elapsed / quarterSecs);
    if (q >= 4) return { quarter: 4, phase: "FINAL", display: "0:00" };
    const within = elapsed - q * quarterSecs;
    return { quarter: q, phase: "LIVE", display: fmtClock((1 - within / quarterSecs) * QUARTER_DISPLAY) };
  };

  const push = (key, ctx, now) => {
    const cd = COOLDOWN[key] ?? 0;
    if (now - (g.cool.get(key) ?? -1e15) < cd) return false;
    const fn = PBP[key];
    if (!fn) return false;
    g.cool.set(key, now);
    g.pbp.push({ t: now, text: fn(ctx) });
    if (g.pbp.length > 10) g.pbp.shift();
    return true;
  };

  const award = (team, pts, name, pid, now, lineKey, lineCtx) => {
    g.score[team] += pts;
    g.baskets++;
    if (team === "knicks" && pid != null) {
      const cur = g.players.get(pid) ?? { pid, name, pts: 0 };
      cur.name = name; cur.pts += pts;
      g.players.set(pid, cur);
    }
    if (g.run.team === team) g.run.pts += pts;
    else g.run = { team, pts, called: 0 };
    if (g.run.pts - g.run.called >= RUN_STEP) {
      g.run.called = g.run.pts - (g.run.pts % RUN_STEP);
      push(team === "knicks" ? "knicks_run" : "daemon_run", { run: g.run.called }, now);
    }
    if (lineKey) push(lineKey, lineCtx, now);
  };

  const possession = (team, offense, now, top, dt) => {
    g.meter[team] += Math.max(0, offense - POINTS_FLOOR) * dt;
    if (g.meter[team] < pace) return;
    g.meter[team] -= pace;
    const three = hash(g.baskets * 7 + (top?.pid ?? 0)) < 0.32;
    const pts = three ? 3 : 2;
    if (team === "knicks") {
      const name = top ? top.name : "New York";
      award("knicks", pts, name, top?.pid, now, three ? "three" : "bucket", { name: trunc(name, 16), pts });
    } else {
      award("daemons", pts, "THE DAEMONS", null, now, null, null);
    }
  };

  const pog = () => {
    let best = null;
    for (const p of g.players.values()) if (!best || p.pts > best.pts) best = p;
    return best ?? { pid: -1, name: "—", pts: 0 };
  };

  function tick(snap, now = Date.now()) {
    const ck = clockAt(now);
    const dt = clamp(0, (now - g.lastTickT) / 1000, 5);
    g.lastTickT = now;

    if (ck.quarter !== g.quarter) {
      for (let q = g.quarter; q < ck.quarter && q < 4; q++) {
        if (q === 1) push("halftime", {}, now);
        else if (q < 4) push("quarter_end", { q: q + 1 }, now);
      }
      g.quarter = ck.quarter;
    }
    if (ck.phase === "FINAL" && g.phase !== "FINAL") {
      g.phase = "FINAL";
      push("final", { name: trunc(pog().name, 18) }, now);
    } else if (g.phase === "PRE" && ck.phase === "LIVE") {
      g.phase = "LIVE";
      push("tipoff", {}, now);
    }

    if (snap) {
      const top = snap.procs[0] || null;
      if (g.phase === "LIVE") {
        possession("knicks", snap.knicksOffense, now, top, dt);
        possession("daemons", snap.daemonsOffense, now, top, dt);
      }

      // momentum: a low-pass ease toward the hotter offense — the smoothing is
      // the anti-flicker, so one basket can't swing it, but sustained Knicks
      // pressure walks it up into a run.
      const target = clamp(-100, (snap.knicksOffense - snap.daemonsOffense) * 0.6, 100);
      g.momentum = ema(g.momentum, target, 0.15);

      // crowd ("MSG DECIBELS"): EMA blend of load, net throughput and momentum.
      const loadN = clamp(0, (snap.load1 / Math.max(1, snap.cores)) * 90, 40);
      const netN = clamp(0, (snap.netBps / NET_SPIKE) * 25, 25);
      const momN = clamp(0, Math.abs(g.momentum) * 0.5, 50);
      g.crowd = clamp(0, ema(g.crowd, clamp(0, loadN + netN + momN, 100), 0.2), 100);

      // roster churn → SUB / FOUL OUT. First snapshot seeds every live pid
      // silently, so processes already running at tip-off don't all check in.
      const present = new Set(snap.procs.map((p) => p.pid));
      if (g.seeded) {
        for (const p of snap.procs.slice(0, LINEUP))
          if (!g.knownPids.has(p.pid) && p.cpu >= SUB_CPU)
            push("sub", { name: trunc(p.name, 16), pid: p.pid }, now);
        for (const [pid, name] of g.hotPids)
          if (!present.has(pid)) push("foul_out", { name: trunc(name, 16) }, now);
      }
      for (const pid of present) g.knownPids.add(pid);
      g.hotPids = new Map(snap.procs.filter((p) => p.cpu >= FOUL_CPU).map((p) => [p.pid, p.name]));
      g.seeded = true;

      if (top && top.cpu >= BUCKET_CPU) push("heater", { name: trunc(top.name, 16), cpu: top.cpu | 0 }, now);
      if (top && top.rssMB >= GASSED_MB) push("gassed", {}, now);
      g.netBase = ema(g.netBase, snap.netBps, 0.1);
      if (snap.netBps >= NET_SPIKE && snap.netBps > g.netBase * 2.5) push("fastbreak", {}, now);

      g.last = snap;
    }

    return view(now, ck);
  }

  function view(now = Date.now(), ck = clockAt(now)) {
    const snap = g.last;
    const lineup = (snap?.procs ?? []).slice(0, LINEUP).map((p) => ({
      pid: p.pid,
      name: p.name,
      pts: g.players.get(p.pid)?.pts ?? 0,   // PTS
      reb: Math.round(p.rssMB),               // REB = resident MB
      ast: p.threads,                         // AST = threads
      cpu: p.cpu,
      age: p.ageSec,
    }));
    const final = ck.phase === "FINAL";
    return {
      phase: ck.phase, quarter: final ? 4 : ck.quarter + 1, clock: final ? "FINAL" : ck.display,
      score: { knicks: g.score.knicks, daemons: g.score.daemons },
      momentum: g.momentum, crowd: g.crowd,
      run: g.run,
      lineup,
      pog: pog(),
      tempo: snap?.load1 ?? 0,
      cores: snap?.cores ?? 1,
      offense: { knicks: snap?.knicksOffense ?? 0, daemons: snap?.daemonsOffense ?? 0 },
      netBps: snap?.netBps ?? 0,
      pbp: g.pbp.slice(),
    };
  }

  return { tick, view, get phase() { return g.phase; } };
}
