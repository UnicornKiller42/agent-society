// Small Society — page logic. The world itself lives in the WebAssembly module.

const canvas = document.getElementById('world');
const ctx = canvas.getContext('2d');
const $ = (id) => document.getElementById(id);

const STRIDE = 8; // x, y, hue, steal, energy, flash, heading, kin

let sim = null;
let mem = null;
let W = 220, H = 140;
let paused = false;
let speed = 2;
let seed = 1;
let tickAcc = 0;
let lastStats = 0;
let links = []; // share/steal flashes drawn as lines: {ax, ay, bx, by, kind, life}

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
  try {
    const res = await fetch(url);
    if (WebAssembly.instantiateStreaming) {
      try {
        return (await WebAssembly.instantiateStreaming(Promise.resolve(res.clone()), {})).instance;
      } catch (e) { /* fall through to arrayBuffer (e.g. wrong mime type) */ }
    }
    const buf = await res.arrayBuffer();
    return (await WebAssembly.instantiate(buf, {})).instance;
  } catch (e) {
    throw e;
  }
}

// ---------- colors ----------
function hsl(h, s, l, a = 1) {
  return `hsla(${h.toFixed(0)}, ${s}%, ${l}%, ${a})`;
}

// ---------- layout ----------
let dpr = 1, cw = 0, ch = 0, scale = 1, ox = 0, oy = 0;
function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  cw = window.innerWidth;
  ch = window.innerHeight;
  canvas.width = Math.round(cw * dpr);
  canvas.height = Math.round(ch * dpr);
  // cover the screen with the world (world wraps, so cropping is fine)
  scale = Math.max(cw / W, ch / H);
  ox = (cw - W * scale) / 2;
  oy = (ch - H * scale) / 2;
  buildGlowSprites();
}
window.addEventListener('resize', resize);

// ---------- food layer ----------
const foodCanvas = document.createElement('canvas');
const foodCtx = foodCanvas.getContext('2d');
let foodImg = null;
let foodTick = -1;

function drawFood() {
  if (foodCanvas.width !== W) { foodCanvas.width = W; foodCanvas.height = H; foodImg = foodCtx.createImageData(W, H); }
  const food = new Float32Array(mem.buffer, sim.food_ptr(), W * H);
  const d = foodImg.data;
  for (let i = 0; i < W * H; i++) {
    const f = Math.max(0, Math.min(1, food[i]));
    const t = Math.pow(f, 1.3);
    const j = i * 4;
    d[j] = 4 + t * 30;
    d[j + 1] = 7 + t * 92;
    d[j + 2] = 14 + t * 48;
    d[j + 3] = 255;
  }
  foodCtx.putImageData(foodImg, 0, 0);
}

// ---------- glow sprites, one per hue ----------
const SPRITES = 36;
const SPRITE_SIZE = 64;
const glowSprites = [];
const coreSprites = [];

function buildGlowSprites() {
  glowSprites.length = 0;
  coreSprites.length = 0;
  for (let i = 0; i < SPRITES; i++) {
    const hue = (i * 360) / SPRITES;
    const c = document.createElement('canvas');
    c.width = c.height = SPRITE_SIZE;
    const g = c.getContext('2d');
    const r = SPRITE_SIZE / 2;
    const grad = g.createRadialGradient(r, r, 0, r, r, r);
    grad.addColorStop(0, hsl(hue, 100, 65, 0.38));
    grad.addColorStop(0.35, hsl(hue, 100, 58, 0.12));
    grad.addColorStop(1, hsl(hue, 100, 50, 0));
    g.fillStyle = grad;
    g.fillRect(0, 0, SPRITE_SIZE, SPRITE_SIZE);
    glowSprites.push(c);

    const k = document.createElement('canvas');
    k.width = k.height = SPRITE_SIZE;
    const q = k.getContext('2d');
    const cg = q.createRadialGradient(r, r, 0, r, r, r * 0.62);
    cg.addColorStop(0, '#ffffff');
    cg.addColorStop(0.3, hsl(hue, 100, 86, 1));
    cg.addColorStop(0.78, hsl(hue, 100, 66, 1));
    cg.addColorStop(0.92, hsl(hue, 100, 58, 0.9));
    cg.addColorStop(1, hsl(hue, 100, 50, 0));
    q.fillStyle = cg;
    q.beginPath();
    q.arc(r, r, r * 0.62, 0, Math.PI * 2);
    q.fill();
    coreSprites.push(k);
  }
}

function spriteIndex(hue) {
  return Math.round((((hue % 360) + 360) % 360) / 360 * SPRITES) % SPRITES;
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
  const unit = scale;
  const glowR = unit * 1.5;
  const coreR = unit * 1.15;

  ctx.globalCompositeOperation = 'lighter';
  // soft glow
  for (let i = 0; i < n; i++) {
    const o = i * STRIDE;
    const s = glowSprites[spriteIndex(p[o + 2])];
    const e = Math.max(0.25, Math.min(1, p[o + 4] / 20));
    ctx.globalAlpha = 0.5 * e + 0.1;
    for (const [sx, sy] of copies(p[o], p[o + 1], glowR)) {
      ctx.drawImage(s, sx - glowR, sy - glowR, glowR * 2, glowR * 2);
    }
  }
  // bright core
  ctx.globalAlpha = 1;
  for (let i = 0; i < n; i++) {
    const o = i * STRIDE;
    const s = coreSprites[spriteIndex(p[o + 2])];
    for (const [sx, sy] of copies(p[o], p[o + 1], coreR * 3)) {
      ctx.drawImage(s, sx - coreR, sy - coreR, coreR * 2, coreR * 2);
    }
  }
  ctx.globalCompositeOperation = 'source-over';

  // nature marks: stealers carry a small red spike; sharers are plain soft dots
  ctx.lineWidth = Math.max(1, unit * 0.28);
  for (let i = 0; i < n; i++) {
    const o = i * STRIDE;
    const steal = p[o + 3];
    const flash = p[o + 5];
    for (const [sx, sy] of copies(p[o], p[o + 1], coreR * 4)) {
      if (steal >= 0.5) {
        // three short spikes like a little burr
        ctx.strokeStyle = `rgba(255, 84, 84, ${0.55 + 0.45 * steal})`;
        ctx.lineWidth = Math.max(1, unit * 0.22);
        for (let k = 0; k < 3; k++) {
          const a = -Math.PI / 2 + (k * Math.PI * 2) / 3;
          ctx.beginPath();
          ctx.moveTo(sx + Math.cos(a) * coreR * 0.9, sy + Math.sin(a) * coreR * 0.9);
          ctx.lineTo(sx + Math.cos(a) * coreR * 1.75, sy + Math.sin(a) * coreR * 1.75);
          ctx.stroke();
        }
      }
      if (flash < -0.35) {
        // just robbed: a quick red ripple
        const t = -flash;
        ctx.beginPath();
        ctx.arc(sx, sy, coreR * (1.3 + (1 - t) * 2.2), 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(255, 70, 70, ${t * 0.9})`;
        ctx.lineWidth = Math.max(1, unit * 0.3);
        ctx.stroke();
      } else if (flash > 0.6) {
        // just received food from family: a soft mint halo
        ctx.beginPath();
        ctx.arc(sx, sy, coreR * 1.45, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(140, 255, 225, ${(flash - 0.6) * 1.6})`;
        ctx.lineWidth = Math.max(1, unit * 0.22);
        ctx.stroke();
      }
    }
  }
}

function collectLinks() {
  const n = sim.relations_count();
  if (n === 0) return;
  const r = new Float32Array(mem.buffer, sim.relations_ptr(), n * 5);
  // only keep the most recent ones so the screen does not fill with lines
  const start = Math.max(0, n - 40);
  for (let i = start; i < n; i++) {
    const o = i * 5;
    links.push({ ax: r[o], ay: r[o + 1], bx: r[o + 2], by: r[o + 3], kind: r[o + 4], life: 1 });
  }
  sim.relations_clear();
  if (links.length > 120) links.splice(0, links.length - 120);
}

function drawLinks(dt) {
  ctx.lineCap = 'round';
  for (const l of links) {
    l.life -= dt * 1.6;
    if (l.life <= 0) continue;
    const dx = wrapDelta(l.ax, l.bx, W);
    const dy = wrapDelta(l.ay, l.by, H);
    for (const [sx, sy] of copies(l.ax, l.ay, 60)) {
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(sx + dx * scale, sy + dy * scale);
      ctx.lineWidth = 1 + 1.5 * l.life;
      ctx.strokeStyle = l.kind > 0
        ? `rgba(110, 255, 215, ${0.75 * l.life})`
        : `rgba(255, 95, 95, ${0.75 * l.life})`;
      ctx.stroke();
    }
  }
  links = links.filter((l) => l.life > 0);
}

function frame(dt) {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  // world tiles to cover the screen
  const tick = sim ? currentTick() : 0;
  if (tick !== foodTick) { drawFood(); foodTick = tick; }
  ctx.imageSmoothingEnabled = true;
  ctx.fillStyle = '#05070d';
  ctx.fillRect(0, 0, cw, ch);
  const ww = W * scale, wh = H * scale;
  for (let x = ox % ww - ww; x < cw; x += ww) {
    for (let y = oy % wh - wh; y < ch; y += wh) {
      if (x + ww < 0 || y + wh < 0) continue;
      ctx.drawImage(foodCanvas, x, y, ww + 0.5, wh + 0.5);
    }
  }
  // darken edges a little for depth
  const vg = ctx.createRadialGradient(cw / 2, ch / 2, Math.min(cw, ch) * 0.35, cw / 2, ch / 2, Math.max(cw, ch) * 0.75);
  vg.addColorStop(0, 'rgba(5, 7, 13, 0)');
  vg.addColorStop(1, 'rgba(5, 7, 13, 0.55)');
  ctx.fillStyle = vg;
  ctx.fillRect(0, 0, cw, ch);

  drawLinks(dt);
  drawPeople();
}

function currentTick() {
  const s = new Float32Array(mem.buffer, sim.stats_ptr(), 12);
  return s[4];
}

// ---------- stats & chart ----------
const history = []; // {pop, sharers, stealers, groups}
const chart = $('chart');
const cctx = chart.getContext('2d');

function updateStats() {
  const s = new Float32Array(mem.buffer, sim.stats_ptr(), 12);
  const pop = s[0], sharers = s[1], stealers = s[2], groups = s[3], tick = s[4];
  $('pop').textContent = pop.toLocaleString('en-US');
  $('groups').textContent = groups.toLocaleString('en-US');
  $('sharers').textContent = sharers.toLocaleString('en-US');
  $('stealers').textContent = stealers.toLocaleString('en-US');
  const tot = Math.max(1, sharers + stealers);
  $('bar-share').style.width = (100 * sharers / tot) + '%';
  $('bar-steal').style.width = (100 * stealers / tot) + '%';
  $('time').textContent = 'Day ' + Math.floor(tick / 10).toLocaleString('en-US');

  const last = history[history.length - 1];
  if (!last || last.tick !== tick) {
    history.push({ tick, pop, sharers, stealers });
    if (history.length > 240) history.shift();
  }
  drawChart();
}

function drawChart() {
  const d = Math.min(window.devicePixelRatio || 1, 2);
  const w = chart.clientWidth, h = chart.clientHeight;
  if (chart.width !== Math.round(w * d)) { chart.width = Math.round(w * d); chart.height = Math.round(h * d); }
  cctx.setTransform(d, 0, 0, d, 0, 0);
  cctx.clearRect(0, 0, w, h);
  if (history.length < 2) return;
  let max = 10;
  for (const p of history) max = Math.max(max, p.pop);
  max *= 1.1;
  const X = (i) => (i / (history.length - 1)) * w;
  const Y = (v) => h - 3 - (v / max) * (h - 6);
  const line = (key, color, width, fill) => {
    cctx.beginPath();
    history.forEach((p, i) => (i ? cctx.lineTo(X(i), Y(p[key])) : cctx.moveTo(X(i), Y(p[key]))));
    if (fill) {
      cctx.lineTo(w, h);
      cctx.lineTo(0, h);
      cctx.closePath();
      const g = cctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, 'rgba(143, 180, 255, 0.28)');
      g.addColorStop(1, 'rgba(143, 180, 255, 0)');
      cctx.fillStyle = g;
      cctx.fill();
      return;
    }
    cctx.lineWidth = width;
    cctx.strokeStyle = color;
    cctx.lineJoin = 'round';
    cctx.stroke();
  };
  line('pop', null, 0, true);
  line('pop', 'rgba(200, 215, 255, 0.9)', 1.6);
  line('sharers', 'rgba(94, 224, 192, 0.95)', 1.4);
  line('stealers', 'rgba(255, 107, 107, 0.95)', 1.4);
}

// ---------- controls ----------
function setPaused(v) {
  paused = v;
  $('play').setAttribute('aria-pressed', String(v));
  $('play-txt').textContent = v ? 'Play' : 'Pause';
  $('play-ico').classList.toggle('play', v);
}
$('play').addEventListener('click', () => setPaused(!paused));

document.querySelectorAll('.seg button').forEach((b) => {
  b.addEventListener('click', () => {
    speed = parseInt(b.dataset.speed, 10);
    document.querySelectorAll('.seg button').forEach((o) => o.classList.toggle('on', o === b));
  });
});

function newWorld(s) {
  seed = s >>> 0;
  sim.sim_new(seed);
  writeSeed(seed);
  history.length = 0;
  links = [];
  foodTick = -1;
  updateStats();
}
$('new').addEventListener('click', () => newWorld((Math.floor(Math.random() * 90000) + 1000) >>> 0));

window.addEventListener('keydown', (e) => {
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
  if (e.code === 'Space') { e.preventDefault(); setPaused(!paused); }
  if (e.key === 'n' || e.key === 'N') $('new').click();
});

// rules panel collapses on phones
const rules = document.querySelector('.rules');
$('rules-toggle').addEventListener('click', () => {
  if (window.innerWidth > 760) return;
  const closed = rules.classList.toggle('closed');
  $('rules-toggle').setAttribute('aria-expanded', String(!closed));
});
if (window.innerWidth <= 760) {
  // keep the world visible: start collapsed on small screens
  rules.classList.add('closed');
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
    if (steps > 0) collectLinks();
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
