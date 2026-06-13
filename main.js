/* knicks-pbp — a live play-by-play game at Madison Square Garden, called from
 * system telemetry. The Knicks run on user CPU; THE DAEMONS counter with
 * system + iowait. The lineup is the busiest processes (PTS from CPU, REB from
 * resident MB, AST from threads); momentum is an orange↔blue tug-of-war, the
 * crowd is a decibel meter off load + net + momentum, and the commentary feed
 * is derived — on cooldowns — from what the box is actually doing. Four
 * quarters of wall-clock count down to FINAL and a Player of the Game. There
 * is no live NBA data here, and no network access to fetch any.
 *
 *   yeet run github:yeet-src/knicks-pbp
 *   yeet run github:yeet-src/knicks-pbp -- --quarter-secs 30
 *   yeet run github:yeet-src/knicks-pbp -- --once | cat
 *
 * Flags:
 *   --quarter-secs N   wall seconds per quarter (default 120)
 *   --pace N           offense-percent-seconds per possession (lower = higher
 *                      scoring; default 1100)
 *   --interval N       refresh period in ms (default 1000)
 *   --secs N           exit cleanly after N seconds (default: until Ctrl-C)
 *   --once             print one snapshot and exit (pipe-safe)
 */

import { rawSample, buildSnapshot, createGame, clamp, trunc } from "./data.js";

const args = (typeof yeet !== "undefined" && yeet.args) || {};

const TTY = (typeof tty !== "undefined" && tty) || null;
const ONCE = !!args.once || !TTY;
const INTERVAL = Math.max(100, Number(args.interval ?? 1000) | 0);
const SECS = args.secs != null ? Number(args.secs) : null;
const QUARTER_SECS = Number(args.quarter_secs) || 120;
const PACE = Number(args.pace) || undefined;

const ESC = "\x1b";
const ALT = `${ESC}[?1049h`, MAIN = `${ESC}[?1049l`;
const HIDE = `${ESC}[?25l`, SHOW = `${ESC}[?25h`;
const CLEAR = `${ESC}[2J`, ERASE = `${ESC}[2K`;
const at = (row, col) => `${ESC}[${row};${col}H`;

const ORANGE = [245, 132, 38];
const BLUE = [0, 107, 182];
const WHITE = [238, 238, 238];
const SILVER = [165, 170, 178];
const GOLD = [232, 176, 74];

const orange = (s) => style.fg(String(s), ...ORANGE);
const blue = (s) => style.fg(String(s), ...BLUE);
const white = (s) => style.fg(String(s), ...WHITE);
const silver = (s) => style.fg(String(s), ...SILVER);
const gold = (s) => style.fg(String(s), ...GOLD);
const dim = (s) => style.dim(String(s));

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
const visLen = (s) => stripAnsi(s).length;

function clip(line, width) {
  if (visLen(line) <= width) return line;
  let out = "", vis = 0;
  for (let i = 0; i < line.length && vis < width; ) {
    const esc = line[i] === "\x1b" && /^\x1b\[[0-9;]*m/.exec(line.slice(i));
    if (esc) { out += esc[0]; i += esc[0].length; }
    else { out += line[i++]; vis++; }
  }
  return out.includes("\x1b[") ? out + "\x1b[0m" : out;
}

function center(s, width) {
  const pad = width - visLen(s);
  if (pad <= 0) return s;
  const left = pad >> 1;
  return " ".repeat(left) + s + " ".repeat(pad - left);
}

function log(msg = "") {
  const s = String(msg);
  console.log(TTY ? s.replace(/\r?\n/g, "\r\n") + "\r" : s);
}

/* A thin seven-segment font, three columns by five rows per glyph — the score
 * is the one thing you read from across the arena, so it gets drawn big. */
const SEGMENTS = { 0: "abcdef", 1: "bc", 2: "abged", 3: "abgcd", 4: "fgbc", 5: "afgcd", 6: "afgecd", 7: "abc", 8: "abcdefg", 9: "abgfcd" };

function glyph(ch) {
  if (ch === " ") return ["   ", "   ", "   ", "   ", "   "];
  const s = SEGMENTS[ch] || "g";
  const h = (on) => (on ? "███" : "   ");
  const v = (l, r) => (l ? "█" : " ") + " " + (r ? "█" : " ");
  return [h(s.includes("a")), v(s.includes("f"), s.includes("b")), h(s.includes("g")), v(s.includes("e"), s.includes("c")), h(s.includes("d"))];
}

function bigNumber(text) {
  const rows = ["", "", "", "", ""];
  String(text).split("").forEach((ch, i) => {
    const g = glyph(ch);
    for (let r = 0; r < 5; r++) rows[r] += (i ? " " : "") + g[r];
  });
  const n = String(text).length;
  return { rows, width: n ? n * 4 - 1 : 0 };
}

function bannerLines(cols) {
  const marquee = orange(style.bold("NEW YORK KNICKS")) + silver("  vs  ") + blue(style.bold("THE DAEMONS"));
  return [center(marquee, cols), blue(center("· MADISON SQUARE GARDEN ·", cols)), orange("═".repeat(cols))];
}

/* The headline: the KNICKS and DAEMONS totals drawn big, the leader flagged,
 * the quarter and clock beneath. Collapses to one line on a narrow terminal. */
function scorePanel(vm, cols) {
  const lead = vm.score.knicks >= vm.score.daemons;
  const flag = (on) => (on ? orange(" ◄") : "  ");
  const homeLabel = style.bold(orange("KNICKS")) + flag(lead);
  const awayLabel = flag(!lead) + style.bold(blue("DAEMONS"));
  const home = bigNumber(vm.score.knicks);
  const away = bigNumber(vm.score.daemons);
  const panelW = home.width + away.width + 6;
  const clockTxt = vm.phase === "FINAL" ? "FINAL" : `Q${vm.quarter}  ${vm.clock}`;

  if (cols < panelW + 2 || cols < 40) {
    const one = style.bold(orange(`KNICKS ${vm.score.knicks}`)) + silver("  vs  ") + style.bold(blue(`${vm.score.daemons} DAEMONS`));
    return [center(one, cols), center(white(clockTxt), cols)];
  }

  const lines = [];
  const padL = " ".repeat(Math.max(0, (cols - panelW) >> 1));
  lines.push(padL + homeLabel + " ".repeat(Math.max(1, panelW - visLen(homeLabel) - visLen(awayLabel))) + awayLabel);
  for (let r = 0; r < 5; r++) {
    const gap = " ".repeat(panelW - home.width - away.width);
    lines.push(padL + orange(home.rows[r]) + gap + blue(away.rows[r]));
  }
  lines.push(center(style.bold(white(clockTxt)), cols));
  return lines;
}

function meterWidth(cols) { return Math.max(10, Math.min(cols - 18, 48)); }

/* Momentum as a center-pivot tug-of-war: blue (Daemons) pulls left, orange
 * (Knicks) pulls right, the filled side showing who has the run. */
function momentumLine(vm, cols) {
  const w = meterWidth(cols), half = w >> 1;
  const m = clamp(-100, vm.momentum, 100) / 100;
  const k = m > 0 ? Math.round(m * half) : 0;
  const d = m < 0 ? Math.round(-m * half) : 0;
  const left = dim(blue("░".repeat(half - d))) + blue("█".repeat(d));
  const right = orange("█".repeat(k)) + dim(orange("░".repeat(half - k)));
  return silver("MOMENTUM ") + left + white("┃") + right;
}

function crowdLine(vm, cols) {
  const w = meterWidth(cols);
  const fill = Math.round((clamp(0, vm.crowd, 100) / 100) * w);
  const hue = vm.crowd > 66 ? orange : vm.crowd > 33 ? gold : silver;
  return silver("DECIBELS ") + hue("▮".repeat(fill)) + dim(silver("▯".repeat(w - fill))) + silver(` ${String(vm.crowd | 0).padStart(3)}`);
}

function fit(text, width, align) {
  let s = String(text ?? "");
  if (s.length > width) s = width <= 1 ? s.slice(0, width) : s.slice(0, width - 1) + "…";
  return align === "right" ? s.padStart(width) : s.padEnd(width);
}

function boxScoreLines(vm, cols) {
  const nameW = Math.max(10, Math.min(22, cols - 26));
  const header = silver(`${fit("PLAYER", nameW + 1)}${fit("PTS", 5, "right")}${fit("REB", 6, "right")}${fit("AST", 5, "right")}${fit("CPU%", 7, "right")}`);
  const rows = [];
  for (let i = 0; i < 5; i++) {
    const p = vm.lineup[i];
    if (!p) { rows.push(dim(silver(`${fit("—", nameW + 1)}${fit("—", 5, "right")}`))); continue; }
    const hot = p.cpu > 150 ? orange : p.cpu > 40 ? white : silver;
    const star = p.pid === vm.pog.pid && vm.pog.pts > 0 ? gold("★") : " ";
    const nameCell = (p.cpu > 40 ? white : silver)(fit(p.name, nameW, "left"));
    rows.push(
      star + nameCell +
      style.bold(orange(fit(p.pts, 5, "right"))) +
      silver(fit(p.reb, 6, "right")) +
      silver(fit(p.ast, 5, "right")) +
      dim(hot(fit(`${p.cpu | 0}%`, 7, "right"))),
    );
  }
  return [style.bold(orange("ON THE FLOOR")), header, ...rows];
}

function feedLines(vm, cols, n) {
  const head = silver("── PLAY-BY-PLAY " + "─".repeat(Math.max(0, cols - 16)));
  const slots = Math.max(1, n - 1);
  const recent = vm.pbp.slice(-slots);                       // newest at the bottom
  const out = [head];
  const padTop = slots - recent.length;
  for (let i = 0; i < padTop; i++) out.push("");
  recent.forEach((line, i) => {
    const fresh = i >= recent.length - 3;
    const txt = clip(">> " + line.text, cols);
    out.push(fresh ? white(txt) : dim(silver(txt)));
  });
  return out;
}

function footerLine(vm, cols) {
  const off = `NYK ${vm.offense.knicks | 0}  DMN ${vm.offense.daemons | 0}`;
  const pogTxt = vm.pog.pts > 0 ? `  ·  POG ${trunc(vm.pog.name, 12)} ${vm.pog.pts}` : "";
  return clip(dim(silver(`tempo ${vm.tempo.toFixed(2)} · ${vm.cores} cores · ${off}${pogTxt}`)), cols);
}

export function renderScreen(vm, cols, rows) {
  const top = [...bannerLines(cols), ...scorePanel(vm, cols), "", momentumLine(vm, cols), crowdLine(vm, cols), "", ...boxScoreLines(vm, cols), ""];
  const bottom = [orange("─".repeat(cols)), footerLine(vm, cols)];

  if (rows === Infinity) {
    return [...top, ...feedLines(vm, cols, vm.pbp.length + 1), ...bottom].map((l) => clip(l, cols));
  }
  const avail = Math.max(1, rows - top.length - bottom.length);
  const out = [...top, ...feedLines(vm, cols, avail)];
  while (out.length < rows - bottom.length) out.push("");
  out.push(...bottom);
  return out.slice(0, rows).map((l) => clip(l, cols));
}

function size() {
  const s = TTY?.size?.() || {};
  return { cols: Math.max(40, (s.cols | 0) || 80), rows: Math.max(20, (s.rows | 0) || 24) };
}

async function snapshot() {
  const game = createGame({ quarterSecs: QUARTER_SECS, pace: PACE });
  const prev = await rawSample();
  await new Promise((r) => setTimeout(r, Math.min(INTERVAL, 500)));
  const vm = game.tick(buildSnapshot(prev, await rawSample()), Date.now());
  const { cols } = size();
  for (const line of renderScreen(vm, cols, Infinity)) log(line);
}

async function live() {
  TTY.write(ALT + HIDE + CLEAR);
  TTY.on?.("resize", () => TTY.write(CLEAR));

  let stop = false;
  if (SECS != null) setTimeout(() => (stop = true), SECS * 1000);

  const game = createGame({ quarterSecs: QUARTER_SECS, pace: PACE });
  let prev = await rawSample();
  try {
    while (!stop) {
      await new Promise((r) => setTimeout(r, INTERVAL));
      try {
        const cur = await rawSample();
        const vm = game.tick(buildSnapshot(prev, cur), Date.now());
        prev = cur;
        const { cols, rows } = size();
        const lines = renderScreen(vm, cols, rows);
        let out = "", r = 1;
        for (const line of lines) out += at(r++, 1) + ERASE + line;
        for (; r <= rows; r++) out += at(r, 1) + ERASE;
        TTY.beginFrame?.();
        TTY.write(out);
        TTY.endFrame?.();
      } catch {
        /* A transient query failure keeps the last frame up; retry next tick. */
      }
    }
  } finally {
    TTY.write(SHOW + MAIN);
  }
}

if (import.meta.main) {
  try {
    await (ONCE ? snapshot() : live());
  } catch (err) {
    if (TTY) TTY.write(SHOW + MAIN);
    console.error(String((err && err.stack) || err));
  }
}
