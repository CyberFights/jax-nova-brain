'use strict';

/**
 * Jax Nova's own image generator. No diffusion model, no API, nothing
 * pre-existing: a procedural renderer written for this project.
 *
 * It reads a prompt (subject, setting, colours, mood), composes a scene,
 * and renders it with layered lighting: gradient skies/arenas, volumetric
 * spotlight cones, crowd, a shaded muscular figure with rim light, film
 * grain and vignette. Output is a real PNG from a hand-written encoder.
 *
 * Honest limit: this is a renderer, not a photo model. It produces
 * dramatic, richly-lit illustrated scenes — it cannot match a diffusion
 * model's photographic detail. That trade is the price of depending on
 * nobody, and it runs free and instant anywhere Node runs.
 */

const zlib = require('zlib');

/* ---------------- deterministic RNG + noise ---------------- */
function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// Tileable value-noise texture for rock/skin/grain detail.
function noiseTile(rand, size = 256) {
  const tile = new Float32Array(size * size);
  for (const cell of [64, 32, 16, 8]) {
    const grid = [];
    const n = size / cell;
    for (let i = 0; i < n * n; i++) grid.push(rand());
    const amp = cell / 128;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const gx = x / cell; const gy = y / cell;
        const x0 = Math.floor(gx) % n; const y0 = Math.floor(gy) % n;
        const x1 = (x0 + 1) % n; const y1 = (y0 + 1) % n;
        let fx = gx - Math.floor(gx); let fy = gy - Math.floor(gy);
        fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
        const v = (grid[y0 * n + x0] * (1 - fx) + grid[y0 * n + x1] * fx) * (1 - fy) +
          (grid[y1 * n + x0] * (1 - fx) + grid[y1 * n + x1] * fx) * fy;
        tile[y * size + x] += v * amp;
      }
    }
  }
  return { tile, size };
}

/* ---------------- colour helpers ---------------- */
const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const scale = (c, f) => [c[0] * f, c[1] * f, c[2] * f];
const COLOURS = {
  red: [200, 30, 40], blue: [30, 90, 220], black: [22, 22, 28], white: [235, 238, 245],
  gold: [212, 160, 32], green: [30, 160, 80], purple: [130, 50, 200], pink: [230, 90, 160],
  orange: [235, 120, 30], silver: [190, 198, 210], neon: [40, 220, 255],
};

/* ---------------- prompt parsing ---------------- */
function parsePrompt(prompt) {
  const p = String(prompt || '').toLowerCase();
  const has = (...words) => words.some((w) => p.includes(w));
  const scene = has('cave', 'cavern', 'underground', 'tunnel', 'mine') ? 'cave'
    : has('city', 'street', 'neon city', 'alley', 'rooftop') ? 'city'
    : has('beach', 'sunset', 'ocean', 'sea') ? 'sunset'
    : has('forest', 'woods', 'jungle') ? 'forest'
    : has('space', 'galaxy', 'planet', 'stars') ? 'space'
    : has('gym', 'weights', 'training') ? 'gym'
    : 'arena';
  const colourWord = Object.keys(COLOURS).find((c) => new RegExp(`\\b${c}\\b`).test(p));
  return {
    scene,
    figure: !has('landscape', 'empty', 'no people', 'scenery only'),
    flexing: has('flex', 'pose', 'posing', 'double biceps'),
    crown: has('crown', 'king'),
    belt: has('belt', 'champion', 'title'),
    beard: has('beard', 'bearded'),
    hairy: has('hairy', 'hairier'),
    trunks: colourWord ? COLOURS[colourWord] : [180, 25, 35],
    skin: has('dark skin', 'black man', 'ebony') ? [105, 66, 44]
      : has('pale', 'fair skin') ? [232, 190, 160]
      : [198, 140, 102],
    hair: has('blond', 'blonde') ? [215, 180, 90] : has('red hair', 'ginger') ? [170, 70, 30] : [38, 28, 22],
    night: has('night', 'dark', 'midnight'),
    fire: has('fire', 'flames', 'burning'),
    // NSFW is allowed (18+ platform): nude adult figure, no trunks.
    nsfw: has('nsfw', 'nude', 'naked', 'erotic', 'sexy', 'shirtless and', 'explicit'),
    minorMention: has('minor', 'underage', 'under 18', 'child', 'kid', 'teen', 'schoolboy', 'schoolgirl'),
  };
}

/* ---------------- raster canvas ---------------- */
class Canvas {
  constructor(w, h, rand) {
    this.w = w; this.h = h;
    this.px = new Float32Array(w * h * 3);
    this.noise = noiseTile(rand);
    this.rand = rand;
  }
  set(x, y, c, alpha = 1) {
    x = Math.round(x); y = Math.round(y);
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = (y * this.w + x) * 3;
    this.px[i] += (c[0] - this.px[i]) * alpha;
    this.px[i + 1] += (c[1] - this.px[i + 1]) * alpha;
    this.px[i + 2] += (c[2] - this.px[i + 2]) * alpha;
  }
  noiseAt(x, y) {
    const { tile, size } = this.noise;
    return tile[((y % size + size) % size) * size + ((x % size + size) % size)];
  }
  // Vertical gradient with noise texture (rock, haze, walls).
  backdrop(top, bottom, texture = 0.12) {
    for (let y = 0; y < this.h; y++) {
      const c = mix(top, bottom, y / this.h);
      for (let x = 0; x < this.w; x++) {
        const n = 1 - texture / 2 + this.noiseAt(x, y) * texture;
        this.set(x, y, scale(c, n));
      }
    }
  }
  glow(cx, cy, radius, colour, strength = 0.6) {
    const x0 = Math.max(0, cx - radius); const x1 = Math.min(this.w, cx + radius);
    const y0 = Math.max(0, cy - radius); const y1 = Math.min(this.h, cy + radius);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const d = Math.hypot(x - cx, y - cy) / radius;
      if (d < 1) this.set(x, y, colour, strength * (1 - d) * (1 - d));
    }
  }
  ellipse(cx, cy, rx, ry, colour, alpha = 1, shade = 0) {
    for (let y = Math.max(0, cy - ry - 2); y < Math.min(this.h, cy + ry + 2); y++) {
      for (let x = Math.max(0, cx - rx - 2); x < Math.min(this.w, cx + rx + 2); x++) {
        const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
        if (d < 1.05) {
          const a = alpha * Math.min(1, Math.max(0, (1.02 - d) * 8));
          // Cylindrical shading: light from upper-left.
          const light = 1 + shade * (((cx - x) / rx) * 0.5 + ((cy - y) / ry) * 0.35);
          this.set(x, y, scale(colour, light), a);
        }
      }
    }
  }
  capsule(x1, y1, x2, y2, radius, colour, alpha = 1, shade = 0.55) {
    const minX = Math.max(0, Math.min(x1, x2) - radius - 2);
    const maxX = Math.min(this.w, Math.max(x1, x2) + radius + 2);
    const minY = Math.max(0, Math.min(y1, y2) - radius - 2);
    const maxY = Math.min(this.h, Math.max(y1, y2) + radius + 2);
    const dx = x2 - x1; const dy = y2 - y1;
    const len2 = dx * dx + dy * dy || 1;
    for (let y = minY; y < maxY; y++) for (let x = minX; x < maxX; x++) {
      const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len2));
      const px = x1 + dx * t; const py = y1 + dy * t;
      const d = Math.hypot(x - px, y - py);
      if (d < radius + 1.5) {
        const a = alpha * Math.min(1, Math.max(0, (radius + 0.5 - d) / 1.5));
        const light = 1 + shade * (0.55 - d / radius) + shade * 0.25 * ((px - x) / radius);
        this.set(x, y, scale(colour, light), a);
      }
    }
  }
  polygon(points, colour, alpha = 1, texture = 0) {
    const ys = points.map((p) => p[1]);
    const minY = Math.max(0, Math.floor(Math.min(...ys)));
    const maxY = Math.min(this.h, Math.ceil(Math.max(...ys)));
    for (let y = minY; y < maxY; y++) {
      const nodes = [];
      for (let i = 0; i < points.length; i++) {
        const [x1, y1] = points[i]; const [x2, y2] = points[(i + 1) % points.length];
        if ((y1 <= y && y2 > y) || (y2 <= y && y1 > y)) {
          nodes.push(x1 + ((y - y1) / (y2 - y1)) * (x2 - x1));
        }
      }
      nodes.sort((a, b) => a - b);
      for (let i = 0; i + 1 < nodes.length; i += 2) {
        for (let x = Math.max(0, Math.floor(nodes[i])); x < Math.min(this.w, nodes[i + 1]); x++) {
          const n = texture ? 1 - texture / 2 + this.noiseAt(x, y) * texture : 1;
          this.set(x, y, scale(colour, n), alpha);
        }
      }
    }
  }
  line(x1, y1, x2, y2, width, colour, alpha = 1) {
    this.capsule(x1, y1, x2, y2, width / 2, colour, alpha, 0);
  }
  finish(grain = 0.05) {
    const cx = this.w / 2; const cy = this.h / 2;
    const maxD = Math.hypot(cx, cy);
    for (let y = 0; y < this.h; y++) for (let x = 0; x < this.w; x++) {
      const i = (y * this.w + x) * 3;
      const vig = 1 - 0.38 * (Math.hypot(x - cx, y - cy) / maxD) ** 2;
      const g = 1 - grain / 2 + this.rand() * grain;
      this.px[i] *= vig * g; this.px[i + 1] *= vig * g; this.px[i + 2] *= vig * g;
    }
  }
}

/* ---------------- scenes ---------------- */
function drawArena(cv, spec, rand) {
  const { w, h } = cv;
  cv.backdrop([8, 10, 26], [26, 16, 34], 0.1);
  // Crowd: thousands of dim heads with phone lights.
  for (let i = 0; i < 2600; i++) {
    const x = rand() * w; const y = h * 0.16 + rand() * h * 0.34;
    const tone = 28 + rand() * 46;
    cv.ellipse(x, y, 3 + rand() * 4, 4 + rand() * 5, [tone, tone * 0.92, tone * 1.12], 0.85);
    if (rand() < 0.02) cv.glow(x, y, 7, [190, 220, 255], 0.8);
  }
  // Spotlight cones + truss lights.
  for (const fx of [0.22, 0.5, 0.78]) {
    cv.polygon([[w * fx - 14, 0], [w * fx + 14, 0], [w * 0.5 + (fx - 0.5) * w * 0.5, h * 0.82]],
      [170, 205, 255], 0.10);
    cv.glow(w * fx, 16, 46, [200, 228, 255], 0.85);
  }
  if (spec.fire) for (let i = 0; i < 26; i++) {
    cv.glow(rand() * w, h * (0.42 + rand() * 0.1), 22 + rand() * 46, [255, 120 + rand() * 70, 24], 0.5);
  }
  // Ring: apron, canvas, ropes, posts.
  const top = h * 0.66; const bot = h * 0.94;
  cv.polygon([[w * 0.06, top], [w * 0.94, top], [w * 1.02, bot], [-w * 0.02, bot]], [52, 58, 74], 1, 0.16);
  cv.polygon([[w * 0.06, top], [w * 0.94, top], [w * 0.97, top + h * 0.035], [w * 0.03, top + h * 0.035]],
    [96, 104, 126], 1, 0.1);
  cv.polygon([[-w * 0.02, bot], [w * 1.02, bot], [w * 1.02, h], [-w * 0.02, h]], [16, 14, 24], 1, 0.12);
  const ropeCols = [[206, 34, 44], [236, 238, 244], [36, 84, 210]];
  ropeCols.forEach((c, i) => {
    const y = h * (0.47 + i * 0.07);
    cv.line(w * 0.07, y, w * 0.93, y, 5, c, 0.95);
  });
  for (const fx of [0.07, 0.93]) {
    cv.capsule(w * fx, h * 0.43, w * fx, top + 6, 8, [70, 76, 92], 1, 0.4);
    cv.ellipse(w * fx, h * 0.43, 13, 13, [150, 30, 40], 1, 0.4);
  }
  cv.glow(w / 2, h * 0.72, w * 0.34, [150, 190, 255], 0.20);
}
function drawCave(cv, spec, rand) {
  const { w, h } = cv;
  cv.backdrop([16, 13, 12], [38, 30, 24], 0.55);
  for (let i = 0; i < 46; i++) { // stalactites
    const x = rand() * w; const len = h * (0.08 + rand() * 0.3); const wid = 12 + rand() * 40;
    cv.polygon([[x - wid, 0], [x + wid, 0], [x, len]], [46, 38, 32], 1, 0.5);
  }
  for (let i = 0; i < 30; i++) { // stalagmites
    const x = rand() * w; const len = h * (0.06 + rand() * 0.22); const wid = 14 + rand() * 44;
    cv.polygon([[x - wid, h], [x + wid, h], [x, h - len]], [52, 42, 34], 1, 0.5);
  }
  cv.glow(w * 0.5, h * 0.42, w * 0.4, [255, 176, 92], 0.34); // torchlight
  cv.glow(w * 0.16, h * 0.78, 90, [255, 140, 50], 0.7);
  cv.glow(w * 0.84, h * 0.78, 90, [255, 140, 50], 0.7);
  cv.polygon([[0, h * 0.86], [w, h * 0.86], [w, h], [0, h]], [34, 27, 22], 1, 0.5);
}
function drawCity(cv, spec, rand) {
  const { w, h } = cv;
  cv.backdrop(spec.night ? [6, 8, 22] : [30, 44, 84], [70, 44, 78], 0.08);
  cv.ellipse(w * 0.8, h * 0.16, 34, 34, [232, 236, 244], 0.95, 0.15);
  cv.glow(w * 0.8, h * 0.16, 110, [200, 214, 255], 0.4);
  let x = -20;
  while (x < w) {
    const bw = 60 + rand() * 130; const bh = h * (0.34 + rand() * 0.42);
    cv.polygon([[x, h * 0.88], [x + bw, h * 0.88], [x + bw, h * 0.88 - bh], [x, h * 0.88 - bh]],
      [16 + rand() * 14, 18 + rand() * 14, 34 + rand() * 20], 1, 0.1);
    for (let wy = h * 0.88 - bh + 16; wy < h * 0.84; wy += 24) {
      for (let wx = x + 10; wx < x + bw - 12; wx += 20) {
        if (rand() < 0.52) cv.polygon([[wx, wy], [wx + 10, wy], [wx + 10, wy + 13], [wx, wy + 13]],
          rand() < 0.24 ? [120, 230, 255] : [255, 196, 110], 0.9);
      }
    }
    x += bw + 6;
  }
  cv.polygon([[0, h * 0.88], [w, h * 0.88], [w, h], [0, h]], [12, 12, 20], 1, 0.2);
  cv.glow(w / 2, h * 0.8, w * 0.36, [90, 180, 255], 0.18);
}
function drawSunset(cv, spec, rand) {
  const { w, h } = cv;
  cv.backdrop([46, 30, 84], [252, 128, 62], 0.06);
  cv.ellipse(w / 2, h * 0.58, 74, 74, [255, 196, 96], 1, 0);
  cv.glow(w / 2, h * 0.58, 240, [255, 160, 70], 0.55);
  for (let i = 0; i < 9; i++) { // cloud bands
    const y = h * (0.1 + rand() * 0.4);
    cv.ellipse(rand() * w, y, 130 + rand() * 190, 13 + rand() * 16, [88, 52, 96], 0.5);
  }
  cv.polygon([[0, h * 0.66], [w, h * 0.66], [w, h], [0, h]], [28, 62, 104], 1, 0.24); // sea
  for (let i = 0; i < 240; i++) { // sparkle
    const y = h * 0.67 + rand() * h * 0.3;
    cv.line(w / 2 + (rand() - 0.5) * w * 0.34 * (0.4 + (y / h)), y,
      w / 2 + (rand() - 0.5) * w * 0.34, y, 2.4, [255, 190, 110], 0.65);
  }
}
function drawForest(cv, spec, rand) {
  const { w, h } = cv;
  cv.backdrop([18, 42, 40], [10, 26, 20], 0.2);
  cv.glow(w * 0.5, h * 0.2, w * 0.42, [190, 255, 200], 0.3);
  for (let layer = 0; layer < 3; layer++) {
    const base = h * (0.55 + layer * 0.15);
    const tone = 16 + layer * 12;
    for (let x = -30; x < w + 30; x += 34 + rand() * 40) {
      const th = h * (0.3 + rand() * 0.3) * (0.7 + layer * 0.22);
      cv.polygon([[x - 34, base], [x + 34, base], [x, base - th]], [tone * 0.5, tone + 22, tone * 0.8], 1, 0.3);
      cv.capsule(x, base, x, base + 30, 6, [44, 32, 22], 1, 0.3);
    }
  }
  cv.polygon([[0, h * 0.9], [w, h * 0.9], [w, h], [0, h]], [14, 30, 20], 1, 0.4);
}
function drawSpace(cv, spec, rand) {
  const { w, h } = cv;
  cv.backdrop([4, 6, 18], [16, 10, 36], 0.05);
  for (let i = 0; i < 900; i++) {
    const s = rand();
    cv.ellipse(rand() * w, rand() * h, s < 0.06 ? 2.4 : 1.1, s < 0.06 ? 2.4 : 1.1,
      [220, 232, 255], 0.35 + rand() * 0.65);
  }
  cv.glow(w * 0.24, h * 0.3, 210, [110, 60, 220], 0.4);
  cv.glow(w * 0.8, h * 0.62, 190, [30, 140, 230], 0.38);
  cv.ellipse(w * 0.78, h * 0.24, 88, 88, [70, 110, 190], 1, 0.65); // planet
  cv.ellipse(w * 0.78, h * 0.24, 138, 26, [190, 210, 255], 0.4);
}
function drawGym(cv, spec, rand) {
  const { w, h } = cv;
  cv.backdrop([24, 26, 34], [40, 38, 44], 0.18);
  for (let i = 0; i < 5; i++) { // windows of light
    const x = w * (0.08 + i * 0.19);
    cv.polygon([[x, h * 0.1], [x + w * 0.12, h * 0.1], [x + w * 0.12, h * 0.42], [x, h * 0.42]],
      [150, 190, 220], 0.5, 0.08);
    cv.glow(x + w * 0.06, h * 0.26, 90, [180, 215, 255], 0.35);
  }
  cv.polygon([[0, h * 0.8], [w, h * 0.8], [w, h], [0, h]], [30, 28, 34], 1, 0.3);
  // Barbell on the floor.
  cv.line(w * 0.14, h * 0.9, w * 0.86, h * 0.9, 9, [150, 156, 168]);
  for (const fx of [0.17, 0.83]) for (let i = 0; i < 3; i++) {
    cv.ellipse(w * (fx + (fx < 0.5 ? i * 0.018 : -i * 0.018)), h * 0.9, 13, 52 - i * 9, [24, 24, 30], 1, 0.4);
  }
}
const SCENES = { arena: drawArena, cave: drawCave, city: drawCity, sunset: drawSunset, forest: drawForest, space: drawSpace, gym: drawGym };

/* ---------------- the figure ---------------- */
function drawFigure(cv, spec, rand) {
  const { w, h } = cv;
  const cx = w / 2;
  const ground = h * (spec.scene === 'arena' ? 0.92 : 0.94);
  const scaleF = (h / 1024) * (spec.heightScale || 1);
  const buildF = spec.build || 1;
  const hipY = ground - 330 * scaleF;
  const shoulderY = hipY - 300 * scaleF;
  const headY = shoulderY - 92 * scaleF;
  const skin = spec.skin;
  const skinDark = scale(skin, 0.72);
  const rim = [170, 215, 255];

  // Ground shadow.
  cv.ellipse(cx, ground + 12 * scaleF, 215 * scaleF, 30 * scaleF, [0, 0, 0], 0.5);

  const drawBody = (offsetX, colourFn, alpha) => {
    const S = (c) => colourFn(c);
    // Legs (thigh + calf) with boots.
    for (const side of [-1, 1]) {
      const hipX = cx + offsetX + side * 52 * scaleF;
      const kneeX = cx + offsetX + side * 86 * scaleF;
      const kneeY = hipY + 168 * scaleF;
      const ankleX = cx + offsetX + side * 98 * scaleF;
      cv.capsule(hipX, hipY, kneeX, kneeY, 52 * scaleF, S(skin), alpha, 0.6);
      cv.capsule(kneeX, kneeY, ankleX, ground - 34 * scaleF, 36 * scaleF, S(skin), alpha, 0.6);
      cv.capsule(ankleX, ground - 52 * scaleF, ankleX + side * 26 * scaleF, ground - 6 * scaleF,
        30 * scaleF, S([20, 20, 26]), alpha, 0.4); // boot
    }
    // Torso: tapered trunk, pecs, abs shading.
    cv.polygon([
      [cx + offsetX - 52 * scaleF, shoulderY - 26 * scaleF],
      [cx + offsetX - 150 * buildF * scaleF, shoulderY + 22 * scaleF],
      [cx + offsetX - 128 * scaleF, shoulderY + 150 * scaleF],
      [cx + offsetX - 78 * scaleF, hipY + 26 * scaleF],
      [cx + offsetX + 78 * scaleF, hipY + 26 * scaleF],
      [cx + offsetX + 128 * scaleF, shoulderY + 150 * scaleF],
      [cx + offsetX + 150 * buildF * scaleF, shoulderY + 22 * scaleF],
      [cx + offsetX + 52 * scaleF, shoulderY - 26 * scaleF],
    ], S(skin), alpha, 0.07);
    cv.ellipse(cx + offsetX - 66 * scaleF, shoulderY + 74 * scaleF, 68 * scaleF, 50 * scaleF, S(skin), alpha, 0.5);
    cv.ellipse(cx + offsetX + 66 * scaleF, shoulderY + 74 * scaleF, 68 * scaleF, 50 * scaleF, S(skin), alpha, 0.5);
    for (let row = 0; row < 3; row++) for (const side of [-1, 1]) {
      cv.ellipse(cx + offsetX + side * 34 * scaleF, shoulderY + (150 + row * 52) * scaleF,
        32 * scaleF, 24 * scaleF, S(scale(skin, 0.94)), alpha * 0.85, 0.55);
    }
    // Arms: flexed double-biceps or hanging powerful.
    for (const side of [-1, 1]) {
      const shX = cx + offsetX + side * 150 * buildF * scaleF;
      const shY = shoulderY + 30 * scaleF;
      cv.ellipse(shX, shY, 58 * scaleF, 62 * scaleF, S(skin), alpha, 0.6); // deltoid
      if (spec.flexing) {
        const elX = cx + offsetX + side * 234 * scaleF;
        const elY = shoulderY + 104 * scaleF;
        const fistX = cx + offsetX + side * 234 * scaleF;
        const fistY = shoulderY - 52 * scaleF;
        cv.capsule(shX, shY, elX, elY, 46 * scaleF, S(skin), alpha, 0.65);
        cv.ellipse(cx + offsetX + side * 196 * scaleF, shoulderY + 52 * scaleF, 54 * scaleF, 62 * scaleF, S(skin), alpha, 0.65);
        cv.capsule(elX, elY, fistX, fistY, 37 * scaleF, S(skin), alpha, 0.6);
        cv.ellipse(fistX, fistY, 32 * scaleF, 32 * scaleF, S(skin), alpha, 0.5);
      } else {
        const elX = cx + offsetX + side * 196 * scaleF;
        const elY = shoulderY + 196 * scaleF;
        const fistX = cx + offsetX + side * 172 * scaleF;
        const fistY = hipY + 44 * scaleF;
        cv.capsule(shX, shY, elX, elY, 50 * scaleF, S(skin), alpha, 0.65);
        cv.capsule(elX, elY, fistX, fistY, 42 * scaleF, S(skin), alpha, 0.6);
        cv.ellipse(fistX, fistY, 36 * scaleF, 38 * scaleF, S(skin), alpha, 0.5);
      }
    }
    // Neck + head + hair + beard.
    cv.capsule(cx + offsetX, shoulderY - 6 * scaleF, cx + offsetX, headY + 38 * scaleF, 31 * scaleF, S(skinDark), alpha, 0.4);
    cv.ellipse(cx + offsetX, headY, 54 * scaleF, 66 * scaleF, S(skin), alpha, 0.5);
    cv.ellipse(cx + offsetX, headY - 36 * scaleF, 56 * scaleF, 38 * scaleF, S(spec.hair), alpha, 0.45);
    cv.ellipse(cx + offsetX, headY + 10 * scaleF, 50 * scaleF, 56 * scaleF, S(skin), alpha, 0.5); // face below hairline
    if (alpha === 1) { // subtle facial features
      for (const side of [-1, 1]) {
        cv.ellipse(cx + offsetX + side * 20 * scaleF, headY + 2 * scaleF, 6 * scaleF, 3.4 * scaleF, [30, 22, 18], 0.85);
        cv.line(cx + offsetX + side * 12 * scaleF, headY - 12 * scaleF,
          cx + offsetX + side * 29 * scaleF, headY - 14 * scaleF, 4 * scaleF, scale(spec.hair, 0.9), 0.8);
      }
      cv.line(cx + offsetX, headY + 6 * scaleF, cx + offsetX - 3 * scaleF, headY + 24 * scaleF, 3.4 * scaleF, skinDark, 0.55);
      cv.line(cx + offsetX - 13 * scaleF, headY + 40 * scaleF, cx + offsetX + 13 * scaleF, headY + 40 * scaleF, 4 * scaleF, scale(skin, 0.62), 0.8);
    }
    if (spec.beard) cv.ellipse(cx + offsetX, headY + 44 * scaleF, 46 * scaleF, 36 * scaleF, S(spec.hair), alpha * 0.92, 0.4);
    // Trunks (skipped in NSFW/nude mode).
    if (!spec.nsfw) cv.polygon([
      [cx + offsetX - 86 * scaleF, hipY - 16 * scaleF],
      [cx + offsetX + 86 * scaleF, hipY - 16 * scaleF],
      [cx + offsetX + 96 * scaleF, hipY + 92 * scaleF],
      [cx + offsetX + 22 * scaleF, hipY + 92 * scaleF],
      [cx + offsetX, hipY + 44 * scaleF],
      [cx + offsetX - 22 * scaleF, hipY + 92 * scaleF],
      [cx + offsetX - 96 * scaleF, hipY + 92 * scaleF],
    ], S(spec.trunks), alpha, 0.08);
  };

  drawBody(-7 * scaleF, () => rim, 0.55);          // rim light silhouette
  drawBody(0, (c) => c, 1);                        // the man himself
  if (spec.nsfw) {
    // Adult nude shading: hip shadow, pubic hair, anatomical suggestion.
    cv.ellipse(cx, hipY + 58 * scaleF, 62 * scaleF, 52 * scaleF, scale(skin, 0.9), 0.9, 0.5);
    for (let i = 0; i < 500; i++) {
      const x = cx + (rand() - 0.5) * 90 * scaleF;
      const y = hipY + (26 + rand() * 44) * scaleF;
      cv.line(x, y, x + (rand() - 0.5) * 6, y + 5 + rand() * 7, 1.7, scale(spec.hair, 0.85), 0.65);
    }
    cv.capsule(cx, hipY + 66 * scaleF, cx + 8 * scaleF, hipY + 128 * scaleF, 17 * scaleF, scale(skin, 0.96), 1, 0.6);
    cv.ellipse(cx - 24 * scaleF, hipY + 108 * scaleF, 20 * scaleF, 26 * scaleF, scale(skin, 0.88), 1, 0.55);
    cv.ellipse(cx + 24 * scaleF, hipY + 108 * scaleF, 20 * scaleF, 26 * scaleF, scale(skin, 0.88), 1, 0.55);
  }

  for (let i = 0; i < 2600; i++) { // skin texture
    const x = cx + (rand() - 0.5) * 300 * scaleF;
    const y = shoulderY + rand() * (ground - shoulderY);
    cv.set(x, y, scale(skin, 0.9 + rand() * 0.2), 0.16);
  }
  if (spec.hairy) { // chest hair texture
    for (let i = 0; i < 900; i++) {
      const x = cx + (rand() - 0.5) * 210 * scaleF;
      const y = shoulderY + (40 + rand() * 210) * scaleF;
      cv.line(x, y, x + (rand() - 0.5) * 7, y + 6 + rand() * 8, 1.6, scale(spec.hair, 0.8), 0.5);
    }
  }
  if (spec.belt) { // championship belt
    cv.polygon([[cx - 92 * scaleF, hipY - 34 * scaleF], [cx + 92 * scaleF, hipY - 34 * scaleF],
      [cx + 92 * scaleF, hipY + 4 * scaleF], [cx - 92 * scaleF, hipY + 4 * scaleF]], [24, 20, 18], 1, 0.06);
    cv.ellipse(cx, hipY - 15 * scaleF, 52 * scaleF, 30 * scaleF, COLOURS.gold, 1, 0.55);
    cv.ellipse(cx, hipY - 15 * scaleF, 30 * scaleF, 17 * scaleF, scale(COLOURS.gold, 1.25), 1, 0.4);
    for (const side of [-1, 1]) cv.ellipse(cx + side * 72 * scaleF, hipY - 15 * scaleF, 17 * scaleF, 14 * scaleF, COLOURS.gold, 1, 0.5);
  }
  if (spec.crown) {
    const cy = headY - 78 * scaleF;
    const pts = [];
    for (let i = 0; i <= 4; i++) {
      const x = cx + (i - 2) * 30 * scaleF;
      pts.push([x - 14 * scaleF, cy + 26 * scaleF], [x, cy - (i === 2 ? 44 : 30) * scaleF], [x + 14 * scaleF, cy + 26 * scaleF]);
    }
    cv.polygon(pts, COLOURS.gold, 1, 0.05);
    cv.polygon([[cx - 66 * scaleF, cy + 24 * scaleF], [cx + 66 * scaleF, cy + 24 * scaleF],
      [cx + 66 * scaleF, cy + 44 * scaleF], [cx - 66 * scaleF, cy + 44 * scaleF]], scale(COLOURS.gold, 0.88), 1, 0.05);
    cv.ellipse(cx, cy + 34 * scaleF, 9 * scaleF, 9 * scaleF, [200, 30, 50], 1, 0.5);
  }
  // Key light wash over the figure.
  cv.glow(cx - 120 * scaleF, shoulderY, 330 * scaleF, [255, 236, 210], 0.16);
}

/* ---------------- PNG encoder ---------------- */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(cv) {
  const { w, h, px } = cv;
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    const rowStart = y * (1 + w * 3);
    raw[rowStart] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const o = rowStart + 1 + x * 3;
      raw[o] = clamp(px[i]); raw[o + 1] = clamp(px[i + 1]); raw[o + 2] = clamp(px[i + 2]);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------------- image referencing ---------------- */
// Pull a palette + lighting mood from a reference image and restyle the
// render with it. Accepts raw pixels (from the web UI's canvas) or a
// PNG buffer (decoded here, zero dependencies).
function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || buf[0] !== 137 || buf[1] !== 80) {
    throw new Error('Reference image must be a PNG');
  }
  let off = 8; let width = 0; let height = 0; let bitDepth = 8; let colourType = 2;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colourType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8 || ![2, 6].includes(colourType)) {
    throw new Error('Reference PNG must be 8-bit RGB/RGBA');
  }
  const channels = colourType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = new Uint8Array(width * height * 3);
  let prevRow = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? out[i - channels] : 0;
      const up = prevRow[i];
      const upLeft = i >= channels ? prevRow[i - channels] : 0;
      let v = row[i];
      if (filter === 1) v += left;
      else if (filter === 2) v += up;
      else if (filter === 3) v += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left); const pb = Math.abs(p - up); const pc = Math.abs(p - upLeft);
        v += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      out[i] = v & 0xFF;
    }
    for (let x = 0; x < width; x++) {
      const si = x * channels; const di = (y * width + x) * 3;
      pixels[di] = out[si]; pixels[di + 1] = out[si + 1]; pixels[di + 2] = out[si + 2];
    }
    prevRow = out;
  }
  return { width, height, pixels };
}

function extractPalette(pixels) {
  // Bucket colours, then pick dark / mid / light / most-saturated.
  const buckets = new Map();
  const step = Math.max(1, Math.floor(pixels.length / 3 / 4000)) * 3;
  for (let i = 0; i + 2 < pixels.length; i += step) {
    const r = pixels[i]; const g = pixels[i + 1]; const b = pixels[i + 2];
    const key = `${r >> 5},${g >> 5},${b >> 5}`;
    const bucket = buckets.get(key) || { r: 0, g: 0, b: 0, n: 0 };
    bucket.r += r; bucket.g += g; bucket.b += b; bucket.n += 1;
    buckets.set(key, bucket);
  }
  const colours = [...buckets.values()].map((bk) => ({
    rgb: [bk.r / bk.n, bk.g / bk.n, bk.b / bk.n],
    n: bk.n,
    lum: 0.2126 * bk.r / bk.n + 0.7152 * bk.g / bk.n + 0.0722 * bk.b / bk.n,
    sat: Math.max(bk.r, bk.g, bk.b) / bk.n - Math.min(bk.r, bk.g, bk.b) / bk.n,
  })).sort((a, b) => b.n - a.n).slice(0, 24);
  if (!colours.length) return null;
  const byLum = [...colours].sort((a, b) => a.lum - b.lum);
  const accent = [...colours].sort((a, b) => b.sat * Math.sqrt(b.n) - a.sat * Math.sqrt(a.n))[0];
  return {
    dark: byLum[0].rgb,
    mid: byLum[Math.floor(byLum.length / 2)].rgb,
    light: byLum[byLum.length - 1].rgb,
    accent: accent.rgb,
  };
}

// Character referencing: distil a saved character (traits + palette +
// fixed proportions) so the same man renders consistently every time.
function extractCharacter(name, description = '', palette = null) {
  const spec = parsePrompt(description);
  const rand = rng(hashSeed(`character:${String(name).toLowerCase()}`));
  return {
    name,
    description,
    skin: spec.skin,
    hair: spec.hair,
    beard: spec.beard,
    hairy: spec.hairy,
    crown: spec.crown,
    belt: spec.belt,
    trunks: palette ? palette.accent : spec.trunks,
    palette,
    build: 0.9 + rand() * 0.35,       // shoulder/muscle width, fixed per character
    heightScale: 0.94 + rand() * 0.12,
    seed: hashSeed(`character:${String(name).toLowerCase()}`),
  };
}
function applyCharacter(spec, character) {
  if (!character) return spec;
  spec.skin = character.skin || spec.skin;
  spec.hair = character.hair || spec.hair;
  spec.beard = character.beard;
  spec.hairy = character.hairy;
  spec.crown = spec.crown || character.crown;
  spec.belt = spec.belt || character.belt;
  spec.trunks = character.trunks || spec.trunks;
  spec.build = character.build || 1;
  spec.heightScale = character.heightScale || 1;
  return spec;
}

function applyReference(spec, palette) {
  if (!palette) return spec;
  // Reference drives the mood: accent becomes the trunks/rim colour,
  // a warm mid-tone nudges skin, dark/light tint the scene wash.
  spec.trunks = palette.accent;
  spec.referencePalette = palette;
  return spec;
}

/* ---------------- public API ---------------- */
function generateImage(prompt, options = {}) {
  const width = Math.max(256, Math.min(1536, options.width || 1024));
  const height = Math.max(256, Math.min(1536, options.height || 1024));
  const seed = options.seed != null ? Number(options.seed) : hashSeed(String(prompt || 'jax nova'));
  const rand = rng(seed);
  const spec = parsePrompt(prompt);
  if (options.nsfw) spec.nsfw = true;
  if (spec.nsfw && spec.minorMention) {
    const err = new Error('Adults only: NSFW generation never involves minors.');
    err.code = 'ADULTS_ONLY';
    throw err;
  }
  let palette = null;
  if (options.referencePng) palette = extractPalette(decodePng(options.referencePng).pixels);
  else if (options.referencePixels) palette = extractPalette(Uint8Array.from(options.referencePixels));
  else if (options.referencePalette) palette = options.referencePalette;
  applyReference(spec, palette);
  if (options.character) {
    applyCharacter(spec, options.character);
    if (!palette && options.character.palette) palette = options.character.palette;
  }
  const cv = new Canvas(width, height, rand);
  SCENES[spec.scene](cv, spec, rand);
  if (palette) { // wash the scene in the reference's dark/light mood
    cv.glow(width / 2, height * 0.3, width * 0.75, palette.light, 0.14);
    cv.glow(width / 2, height * 0.95, width * 0.8, palette.dark, 0.22);
    cv.glow(width * 0.82, height * 0.18, width * 0.3, palette.accent, 0.2);
  }
  if (spec.figure) drawFigure(cv, spec, rand);
  cv.finish();
  return {
    png: encodePng(cv), seed, scene: spec.scene, nsfw: Boolean(spec.nsfw),
    reference_palette: palette, engine: 'jax-nova-renderer',
  };
}

module.exports = { generateImage, parsePrompt, decodePng, extractPalette, extractCharacter, applyCharacter };
