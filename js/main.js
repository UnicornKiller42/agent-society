// Small Society — page logic. The world itself lives in the WebAssembly module.

const canvas = document.getElementById('world');
const ctx = canvas.getContext('2d');
const $ = (id) => document.getElementById(id);

const STRIDE = 8; // x, y, hue, steal, energy, flash, heading, kin
const FAM = ['@', '%', '&', '*', '+', 'o', '$', '='];
const INK = '#5cff5c';
const DIM = '#2a8a2a';
const BRIGHT = '#c8ffc8';
const BG = '#000000';
const FONT = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';

let sim = null;
let mem = null;
let W = 220, H = 140;
let paused = false;
let speed = 2;
let seed = 1;
let tickAcc = 0;
let lastStats = 0;
let flashes = []; // brief marks: {x, y, ch, life, steal}

// ---------- seed in the address ----------
function readSeed() {
  const m = location.hash.match(/seed=(\d+)/);
  if (m) return parseInt(m[1], 10) >>> 0;
  return (Math.floor(Math.random() * 90000) + 1000) >>> 0;
}
function writeSeed(s) {
  try { window.history.replaceState(null, '', '#seed=' + s); } catch (e) { /* ignore */ }
}

// ---------- load the WebAssembly module ----------
async function loadWasm() {
  const url = 'society.wasm';
  const res = await fetch(url);
  if (WebAssembly.instantiateStreaming) {
    try {
      return (await WebAssembly.instantiateStreaming(Promise.resolve(res.clone()), {})).instance;
    } catch (e) { /* fall through to arrayBuffer (e.g. wrong mime type) */ }
  }
  const buf = await res.arrayBuffer();
  return (await WebAssembly.instantiate(buf, {})).instance;
}

function familyGlyph(hue) {
  const h = ((hue % 360) + 360) % 360;
  return FAM[Math.round(h / 360 * FAM.length) % FAM.length];
}

// ---------- layout ----------
let dpr = 1, cw = 0, ch = 0, scale = 1, ox = 0, oy = 0;
function resize() {
  const view = $('view');
  const rect = view.getBoundingClientRect();
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  cw = Math.max(1, rect.width);
  ch = Math.max(1, rect.height);
  canvas.width = Math.round(cw * dpr);
  canvas.height = Math.round(ch * dpr);
  // fit the whole world inside the view
  scale = Math.min(cw / W, ch / H);
  ox = (cw - W * scale) / 2;
  oy = (ch - H * scale) / 2;
}
window.addEventListener('resize', resize);

// ---------- food as dim dots ----------
let foodTick = -1;
let foodCache = null;

function cacheFood() {
  const food = new Float32Array(mem.buffer, sim.food_ptr(), W * H);
  const dots = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const f = food[y * W + x];
      if (f < 0.14) continue;
      dots.push(x, y, f);
    }
  }
  foodCache = new Float32Array(dots);
}

function drawFood() {
  if (!foodCache) return;
  for (let i = 0; i < foodCache.length; i += 3) {
    const f = foodCache[i + 2];
    const g = Math.round(8 + f * 22);
    ctx.fillStyle = 'rgb(0,' + g + ',0)';
    const sx = Math.round(ox + (foodCache[i] + 0.5) * scale);
    const sy = Math.round(oy + (foodCache[i + 1] + 0.5) * scale);
    const s = scale >= 4 && f > 0.55 ? 2 : 1;
    ctx.fillRect(sx, sy, s, s);
  }
}

// world -> screen, plus wrapped copies near the edges
function copies(x, y, margin) {
  const sx = ox + x * scale;
  const sy = oy + y * scale;
  const ww = W * scale, wh = H * scale;
  const xs = [sx], ys = [sy];
  if (sx < margin) xs.push(sx + ww);
  if (sx > cw - margin) xs.push(sx - ww);
  if (sy < margin) ys.push(sy + wh);
  if (sy > ch - margin) ys.push(sy - wh);
  const out = [];
  for (const a of xs) for (const b of ys) out.push([a, b]);
  return out;
}

function wrapDelta(a, b, m) {
  let d = b - a;
  if (d > m / 2) d -= m;
  if (d < -m / 2) d += m;
  return d;
}

// ---------- drawing ----------
function drawPeople() {
  const n = sim.people_count();
  const p = new Float32Array(mem.buffer, sim.people_ptr(), n * STRIDE);
  const useGlyphs = scale >= 3;
  const sz = Math.max(2, Math.round(scale * 0.7));
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = Math.round(Math.max(8, scale + 2)) + 'px ' + FONT;

  for (let i = 0; i < n; i++) {
    const o = i * STRIDE;
    const steal = p[o + 3];
    const flash = p[o + 5];
    const ch = familyGlyph(p[o + 2]);
    const ink = steal >= 0.5 ? BRIGHT : DIM;
    for (const [sx, sy] of copies(p[o], p[o + 1], scale * 2)) {
      if (useGlyphs) {
        ctx.fillStyle = ink;
        ctx.fillText(ch, sx, sy);
      } else {
        ctx.fillStyle = ink;
        ctx.fillRect(Math.round(sx - sz / 2), Math.round(sy - sz / 2), sz, sz);
      }
      if (flash < -0.35) {
        ctx.fillStyle = BRIGHT;
        if (useGlyphs) ctx.fillText('!', sx, sy);
        else ctx.fillRect(Math.round(sx - 1), Math.round(sy - 1), 3, 3);
      }
    }
  }
}

function collectFlashes() {
  const n = sim.relations_count();
  if (n === 0) return;
  const r = new Float32Array(mem.buffer, sim.relations_ptr(), n * 5);
  const start = Math.max(0, n - 40);
  for (let i = start; i < n; i++) {
    const o = i * 5;
    const steal = r[o + 4] < 0;
    flashes.push({ x: r[o + 2], y: r[o + 3], ch: steal ? '!' : '+', life: 1, steal });
  }
  sim.relations_clear();
  if (flashes.length > 80) flashes.splice(0, flashes.length - 80);
}

function drawFlashes(dt) {
  const useGlyphs = scale >= 3;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = Math.round(Math.max(8, scale + 2)) + 'px ' + FONT;
  for (const f of flashes) {
    f.life -= dt * 1.8;
    if (f.life <= 0) continue;
    ctx.fillStyle = f.steal ? BRIGHT : INK;
    ctx.globalAlpha = Math.max(0, f.life);
    for (const [sx, sy] of copies(f.x, f.y, scale * 2)) {
      if (useGlyphs) ctx.fillText(f.ch, sx, sy);
      else ctx.fillRect(Math.round(sx - 1), Math.round(sy - 1), 2, 2);
    }
    ctx.globalAlpha = 1;
  }
  flashes = flashes.filter((f) => f.life > 0);
}

function frame(dt) {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const tick = sim ? currentTick() : 0;
  if (tick !== foodTick) { cacheFood(); foodTick = tick; }
  ctx.fillStyle = BG;
  ctx.fillRect(0, 0, cw, ch);
  ctx.imageSmoothingEnabled = false;
  drawFood();
  drawPeople();
  drawFlashes(dt);
}

function currentTick() {
  const s = new Float32Array(mem.buffer, sim.stats_ptr(), 12);
  return s[4];
}

// ---------- stats & sparkline ----------
const history = [];
const SPARK = ' .:-=+*#';

function sparkline(width) {
  if (history.length < 2) return '';
  const slice = history.slice(-width);
  let max = 1;
  for (const p of slice) if (p.pop > max) max = p.pop;
  let out = '';
  for (const p of slice) {
    const i = Math.min(SPARK.length - 1, Math.round(p.pop / max * (SPARK.length - 1)));
    out += SPARK[i];
  }
  return out;
}

function pad(n, w) {
  return String(Math.round(n)).padStart(w, ' ');
}

function updateStats() {
  const s = new Float32Array(mem.buffer, sim.stats_ptr(), 12);
  const pop = s[0], sharers = s[1], stealers = s[2], groups = s[3], tick = s[4];
  const last = history[history.length - 1];
  if (!last || last.tick !== tick) {
    history.push({ tick, pop, sharers, stealers });
    if (history.length > 48) history.shift();
  }
  const day = Math.floor(tick / 10);
  const spark = sparkline(16);
  const hold = paused ? '  PAUSED' : '';
  $('status').textContent =
    'DAY ' + pad(day, 4) +
    '  POP ' + pad(pop, 4) +
    '  GROUPS ' + pad(groups, 3) +
    '  SHARE ' + pad(sharers, 4) +
    '  STEAL ' + pad(stealers, 4) +
    (spark ? '  ' + spark : '') +
    '  SEED ' + seed +
    hold;
}

// ---------- controls ----------
function setPaused(v) {
  paused = v;
  $('play').setAttribute('aria-pressed', String(v));
  $('play-txt').textContent = v ? '[spc] run' : '[spc] pause';
}

function setSpeed(v) {
  speed = v;
  document.querySelectorAll('.speed button').forEach((b) => {
    b.classList.toggle('on', parseInt(b.dataset.speed, 10) === v);
  });
}

$('play').addEventListener('click', () => setPaused(!paused));
document.querySelectorAll('.speed button').forEach((b) => {
  b.addEventListener('click', () => setSpeed(parseInt(b.dataset.speed, 10)));
});

function newWorld(s) {
  seed = s >>> 0;
  sim.sim_new(seed);
  writeSeed(seed);
  history.length = 0;
  flashes = [];
  foodTick = -1;
  updateStats();
}
$('new').addEventListener('click', () => newWorld((Math.floor(Math.random() * 90000) + 1000) >>> 0));

window.addEventListener('keydown', (e) => {
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
  if (e.code === 'Space') { e.preventDefault(); setPaused(!paused); }
  if (e.key === 'n' || e.key === 'N') $('new').click();
  if (e.key === '1') setSpeed(1);
  if (e.key === '2') setSpeed(2);
  if (e.key === '3') setSpeed(4);
  if (e.key === '4') setSpeed(8);
});

const rulesBox = $('rules-box');
$('rules-toggle').addEventListener('click', () => {
  if (window.innerWidth > 760) return;
  const closed = rulesBox.classList.toggle('closed');
  $('rules-toggle').setAttribute('aria-expanded', String(!closed));
  $('rules-toggle').textContent = closed ? 'rules' : 'rules (hide)';
});
if (window.innerWidth <= 760) {
  rulesBox.classList.add('closed');
  $('rules-toggle').setAttribute('aria-expanded', 'false');
}

// ---------- main loop ----------
const TICKS_PER_SEC = 12; // at 1x
let last = performance.now();

function loop(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (!paused) {
    tickAcc += dt * TICKS_PER_SEC * speed;
    let steps = Math.floor(tickAcc);
    tickAcc -= steps;
    steps = Math.min(steps, 40);
    for (let i = 0; i < steps; i++) sim.sim_step();
    if (steps > 0) collectFlashes();
  }
  frame(dt);
  if (now - lastStats > 250) { updateStats(); lastStats = now; }
  requestAnimationFrame(loop);
}

(async function main() {
  if (typeof WebAssembly === 'undefined') {
    $('loading').hidden = true;
    $('fallback').hidden = false;
    return;
  }
  try {
    const inst = await loadWasm();
    sim = inst.exports;
    mem = sim.memory;
    seed = readSeed();
    sim.sim_new(seed);
    writeSeed(seed);
    const s = new Float32Array(mem.buffer, sim.stats_ptr(), 12);
    W = s[9];
    H = s[10];
    resize();
    $('loading').classList.add('gone');
    window.__society = {
      stats: () => Array.from(new Float32Array(mem.buffer, sim.stats_ptr(), 12)),
      people: () => { const n = sim.people_count(); return Array.from(new Float32Array(mem.buffer, sim.people_ptr(), n * STRIDE)); },
    };
    requestAnimationFrame(loop);
  } catch (e) {
    $('loading').textContent = 'Could not start the world. Please reload the page.';
    console.error(e);
  }
})();
