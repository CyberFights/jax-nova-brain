/**
 * Reactor — real-time 3D holographic canvas renderer for the arc-reactor core.
 * Five interchangeable 3D visual styles, all audio/state/pointer reactive.
 */

const TAU = Math.PI * 2;
const lerp = (a, b, t) => a + (b - a) * t;

/** Build evenly distributed unit-sphere hex patches via Fibonacci lattice. */
function buildHexSphere(count = 76) {
  const cells = [];
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2;
    const rad = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = goldenAngle * i;
    const nx = Math.cos(theta) * rad;
    const ny = y;
    const nz = Math.sin(theta) * rad;

    // Local tangent basis (u, v) perpendicular to normal n
    const up = Math.abs(ny) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    let ux = up[1] * nz - up[2] * ny;
    let uy = up[2] * nx - up[0] * nz;
    let uz = up[0] * ny - up[1] * nx;
    const uLen = Math.hypot(ux, uy, uz) || 1;
    ux /= uLen;
    uy /= uLen;
    uz /= uLen;

    const vx = ny * uz - nz * uy;
    const vy = nz * ux - nx * uz;
    const vz = nx * uy - ny * ux;

    cells.push({ nx, ny, nz, ux, uy, uz, vx, vy, vz, phase: (i * 0.41) % TAU });
  }
  return cells;
}

/** Octahedron + icosahedron-inspired inner crystal geometry. */
const CRYSTAL_VERTS = [
  [0, 1, 0],
  [0, -1, 0],
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
];
const CRYSTAL_EDGES = [
  [0, 2], [0, 3], [0, 4], [0, 5],
  [1, 2], [1, 3], [1, 4], [1, 5],
  [2, 4], [4, 3], [3, 5], [5, 2],
];

import { HUMANOID_IMG } from './humanoid-img.js';

export class Reactor {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: true });
    this.style = 'humanoid';
    this.state = 'idle';
    this.level = 0;
    this.targetLevel = 0;
    this.reactive = true;
    this.particlesOn = true;
    this.t = 0;
    this.anim = 0;
    this.lastFrame = performance.now();
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.colors = { acc: [95, 243, 255], acc2: [255, 181, 69] };

    this.tiltX = 0;
    this.tiltY = 0;
    this.targetTiltX = 0;
    this.targetTiltY = 0;
    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || false;

    this.particles = Array.from({ length: 64 }, () => this.spawnParticle(true));
    this.hexCells = buildHexSphere(78);

    this.readColors();
    this.resize();
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas);

    if (!this.reducedMotion) {
      window.addEventListener(
        'pointermove',
        (e) => {
          const nx = (e.clientX / Math.max(window.innerWidth, 1) - 0.5) * 2;
          const ny = (e.clientY / Math.max(window.innerHeight, 1) - 0.5) * 2;
          this.targetTiltY = nx * 0.42;
          this.targetTiltX = -ny * 0.34;
        },
        { passive: true },
      );
      window.addEventListener(
        'pointerleave',
        () => {
          this.targetTiltX = 0;
          this.targetTiltY = 0;
        },
        { passive: true },
      );
    }

    this.loop = this.loop.bind(this);
    requestAnimationFrame(this.loop);
  }

  spawnParticle(initial = false) {
    return {
      a: Math.random() * TAU,
      phi: (Math.random() - 0.5) * Math.PI * 0.92,
      r: 0.48 + Math.random() * 0.48,
      speed: (Math.random() * 0.36 + 0.08) * (Math.random() > 0.5 ? 1 : -1),
      phiSpeed: (Math.random() - 0.5) * 0.14,
      size: Math.random() * 1.9 + 0.6,
      alpha: initial ? Math.random() * 0.65 + 0.25 : 0,
      fade: Math.random() * 0.005 + 0.002,
      warm: Math.random() < 0.28,
    };
  }

  readColors() {
    const cs = getComputedStyle(document.documentElement);
    const parse = (v, fallback) => {
      const nums = (v || '').match(/\d+(\.\d+)?/g);
      return nums && nums.length >= 3 ? nums.slice(0, 3).map(Number) : fallback;
    };
    this.colors.acc = parse(cs.getPropertyValue('--acc-rgb'), [95, 243, 255]);
    this.colors.acc2 = parse(cs.getPropertyValue('--acc2-rgb'), [255, 181, 69]);
  }

  setStyle(style) {
    this.style = style;
  }

  setState(state) {
    this.state = state;
  }

  setLevel(v) {
    this.targetLevel = Math.max(0, Math.min(1, v || 0));
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(rect.width, 1);
    const h = Math.max(rect.height, 1);
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.w = w;
    this.h = h;
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  }

  rgba(c, a = 1) {
    return `rgba(${c[0]},${c[1]},${c[2]},${Math.max(0, Math.min(1, a))})`;
  }

  /* -------------------------------------------------------------- 3D math */

  rotate3D(x, y, z, rx, ry, rz = 0) {
    const cx = Math.cos(rx), sx = Math.sin(rx);
    let y1 = y * cx - z * sx;
    let z1 = y * sx + z * cx;
    const cy = Math.cos(ry), sy = Math.sin(ry);
    let x2 = x * cy + z1 * sy;
    let z2 = -x * sy + z1 * cy;
    if (rz) {
      const cz = Math.cos(rz), sz = Math.sin(rz);
      const x3 = x2 * cz - y1 * sz;
      const y3 = x2 * sz + y1 * cz;
      return { x: x3, y: y3, z: z2 };
    }
    return { x: x2, y: y1, z: z2 };
  }

  project(p, cx, cy, R, fov = 3.1) {
    const scale = fov / Math.max(0.6, fov - p.z);
    return {
      x: cx + p.x * R * scale,
      y: cy + p.y * R * scale,
      z: p.z,
      scale,
    };
  }

  /**
   * Draw a 3D orbital ring split by hemisphere (pass = 'back' for z < 0, 'front' for z >= 0).
   * Uses double-pass glow strokes for smooth GPU-friendly bloom.
   */
  draw3DRing(ctx, cx, cy, R, opts) {
    const {
      radius = 0.75,
      rx = 0,
      ry = 0,
      rz = 0,
      spin = 0,
      segments = 72,
      arcs = 3,
      arcDuty = 0.72,
      color = this.colors.acc,
      width = 2,
      alpha = 0.7,
      pass = 'all', // 'back' | 'front' | 'all'
      ticks = 0,
      glow = true,
    } = opts;

    const step = TAU / segments;
    const arcSpan = TAU / Math.max(1, arcs);

    for (let i = 0; i < segments; i++) {
      const a0 = i * step;
      const a1 = (i + 1) * step;
      const aMid = (a0 + a1) * 0.5;

      // Gap mask for segmented arc coils
      const inArc = ((aMid % arcSpan) + arcSpan) % arcSpan;
      if (arcs > 0 && arcDuty < 0.99 && inArc > arcSpan * arcDuty) continue;

      const ang0 = a0 + spin;
      const ang1 = a1 + spin;

      const p0r = this.rotate3D(Math.cos(ang0) * radius, Math.sin(ang0) * radius, 0, rx, ry, rz);
      const p1r = this.rotate3D(Math.cos(ang1) * radius, Math.sin(ang1) * radius, 0, rx, ry, rz);
      const zAvg = (p0r.z + p1r.z) * 0.5;

      if (pass === 'back' && zAvg >= 0) continue;
      if (pass === 'front' && zAvg < 0) continue;

      const p0 = this.project(p0r, cx, cy, R);
      const p1 = this.project(p1r, cx, cy, R);
      const depth = Math.max(0.18, Math.min(1, (zAvg + 1.05) / 2.05));
      const a = alpha * (0.28 + 0.78 * depth);
      const lw = width * (0.55 + 0.55 * depth) * p0.scale;

      if (glow && depth > 0.45) {
        ctx.strokeStyle = this.rgba(color, a * 0.28);
        ctx.lineWidth = lw * 3.1;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.stroke();
      }

      ctx.strokeStyle = this.rgba(color, a);
      ctx.lineWidth = lw;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();

      // Bright specular core streak on closest arc segment
      if (depth > 0.78 && width >= 1.6) {
        ctx.strokeStyle = `rgba(255,255,255,${a * 0.42})`;
        ctx.lineWidth = Math.max(0.6, lw * 0.35);
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.stroke();
      }
    }

    if (ticks > 0) {
      for (let i = 0; i < ticks; i++) {
        const ang = (i / ticks) * TAU + spin;
        const major = i % 4 === 0;
        const rIn = radius - (major ? 0.048 : 0.024);
        const rOut = radius + (major ? 0.015 : 0.008);
        const q0 = this.rotate3D(Math.cos(ang) * rIn, Math.sin(ang) * rIn, 0, rx, ry, rz);
        const q1 = this.rotate3D(Math.cos(ang) * rOut, Math.sin(ang) * rOut, 0, rx, ry, rz);
        const zAvg = (q0.z + q1.z) * 0.5;
        if (pass === 'back' && zAvg >= 0) continue;
        if (pass === 'front' && zAvg < 0) continue;
        const p0 = this.project(q0, cx, cy, R);
        const p1 = this.project(q1, cx, cy, R);
        const depth = Math.max(0.15, Math.min(1, (zAvg + 1.05) / 2.05));
        ctx.strokeStyle = this.rgba(color, (major ? 0.65 : 0.3) * depth);
        ctx.lineWidth = (major ? 1.2 : 0.65) * p0.scale;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.stroke();
      }
    }
  }

  /** Translucent 3D Fresnel glass orb with specular highlight & rim reflection. */
  draw3DGlassSphere(ctx, cx, cy, radius, color, secondary, intensity = 1) {
    ctx.save();
    // Subtle translucent spherical body with Fresnel edge brightening
    const body = ctx.createRadialGradient(
      cx - radius * 0.28, cy - radius * 0.3, radius * 0.08,
      cx, cy, radius,
    );
    body.addColorStop(0, `rgba(255,255,255,${0.08 * intensity})`);
    body.addColorStop(0.55, this.rgba(color, 0.04 * intensity));
    body.addColorStop(0.84, this.rgba(color, 0.16 * intensity));
    body.addColorStop(0.96, this.rgba(color, 0.34 * intensity));
    body.addColorStop(1, this.rgba(color, 0));
    ctx.fillStyle = body;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, TAU);
    ctx.fill();

    // Specular rim arc (top-left glass reflection)
    ctx.strokeStyle = `rgba(255,255,255,${0.32 * intensity})`;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(cx, cy, radius * 0.94, Math.PI * 1.08, Math.PI * 1.48);
    ctx.stroke();

    // Secondary warm caustic bounce arc (bottom-right)
    ctx.strokeStyle = this.rgba(secondary, 0.24 * intensity);
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.arc(cx, cy, radius * 0.95, Math.PI * 0.12, Math.PI * 0.44);
    ctx.stroke();
    ctx.restore();
  }

  /** Rotating 3D inner crystal prism suspended inside the plasma core. */
  drawInnerCrystal(ctx, cx, cy, R, scaleRadius, color, secondary, rx, ry) {
    const projected = CRYSTAL_VERTS.map(([vx, vy, vz]) => {
      const p = this.rotate3D(vx * scaleRadius, vy * scaleRadius, vz * scaleRadius, rx, ry, this.anim * 0.28);
      return this.project(p, cx, cy, R);
    });

    ctx.save();
    for (const [a, b] of CRYSTAL_EDGES) {
      const pa = projected[a];
      const pb = projected[b];
      const depth = Math.max(0.2, Math.min(1, ((pa.z + pb.z) * 0.5 + 0.5) / 1.0));
      ctx.strokeStyle = this.rgba(color, 0.28 + depth * 0.55);
      ctx.lineWidth = 0.8 + depth * 1.1;
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
      ctx.stroke();
    }

    // Glowing vertex nodes
    for (const p of projected) {
      const depth = Math.max(0.25, Math.min(1, (p.z + 0.5) / 1.0));
      ctx.fillStyle = p.z > 0 ? 'rgba(255,255,255,0.92)' : this.rgba(secondary, 0.65);
      ctx.beginPath();
      ctx.arc(p.x, p.y, (1.4 + depth * 1.4) * p.scale, 0, TAU);
      ctx.fill();
    }
    ctx.restore();
  }

  /* --------------------------------------------------------------- frame */

  loop(now) {
    const dt = Math.min((now - this.lastFrame) / 1000, 0.05);
    this.lastFrame = now;

    if (document.hidden) {
      requestAnimationFrame(this.loop);
      return;
    }

    this.t += dt;
    const speed = this.reducedMotion
      ? 0.08
      : this.state === 'thinking'
        ? 2.45
        : this.state === 'listening'
          ? 1.5
          : this.state === 'speaking'
            ? 1.25
            : 0.72;
    this.anim += dt * speed;
    this.level = lerp(this.level, this.reactive ? this.targetLevel : 0, 0.16);
    this.tiltX = lerp(this.tiltX, this.targetTiltX, 0.07);
    this.tiltY = lerp(this.tiltY, this.targetTiltY, 0.07);

    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.w, this.h);

    const R = Math.min(this.w, this.h) * 0.455;
    const cx = this.w / 2;
    const cy = this.h / 2;
    const primary = this.state === 'listening' ? this.colors.acc2 : this.colors.acc;
    const secondary = this.state === 'listening' ? this.colors.acc : this.colors.acc2;

    // Volumetric atmospheric halo behind the 3D reactor
    const bloom = ctx.createRadialGradient(cx, cy, R * 0.04, cx, cy, R * 1.18);
    bloom.addColorStop(0, this.rgba(primary, 0.24 + this.level * 0.26));
    bloom.addColorStop(0.38, this.rgba(primary, 0.08 + this.level * 0.08));
    bloom.addColorStop(0.72, this.rgba(secondary, 0.025 + this.level * 0.03));
    bloom.addColorStop(1, this.rgba(primary, 0));
    ctx.fillStyle = bloom;
    ctx.fillRect(0, 0, this.w, this.h);

    this.drawParticles(ctx, 'back', primary, secondary);
    this.drawHousing(ctx, cx, cy, R, primary, secondary);

    switch (this.style) {
      case 'humanoid':
        this.drawHumanoid(ctx, cx, cy, R, primary, secondary);
        break;
      case 'hex':
        this.drawHex(ctx, cx, cy, R, primary, secondary);
        break;
      case 'plasma':
        this.drawPlasma(ctx, cx, cy, R, primary, secondary);
        break;
      case 'wave':
        this.drawWave(ctx, cx, cy, R, primary, secondary);
        break;
      case 'minimal':
        this.drawMinimal(ctx, cx, cy, R, primary, secondary);
        break;
      default:
        this.drawTorus(ctx, cx, cy, R, primary, secondary);
    }

    this.drawParticles(ctx, 'front', primary, secondary);
    requestAnimationFrame(this.loop);
  }

  /* ---------------------------------------------------------------- shared */

  drawParticles(ctx, pass = 'all', primary = this.colors.acc, secondary = this.colors.acc2) {
    if (!this.particlesOn) return;
    const R = Math.min(this.w, this.h) * 0.46;
    const cx = this.w / 2;
    const cy = this.h / 2;
    const boost = this.state === 'thinking' ? 2.1 : 1 + this.level * 1.5;

    for (const p of this.particles) {
      if (pass === 'back' || pass === 'all') {
        p.a += p.speed * 0.0085 * boost;
        p.phi += p.phiSpeed * 0.006;
        p.alpha = Math.min(0.9, p.alpha + p.fade * 8);
        if (p.alpha <= 0.02) Object.assign(p, this.spawnParticle(false));
      }

      const cosPhi = Math.cos(p.phi);
      const raw = {
        x: Math.cos(p.a) * cosPhi * p.r,
        y: Math.sin(p.phi) * p.r,
        z: Math.sin(p.a) * cosPhi * p.r,
      };
      const rot = this.rotate3D(raw.x, raw.y, raw.z, this.tiltX + 0.18, this.tiltY);
      if (pass === 'back' && rot.z >= 0) continue;
      if (pass === 'front' && rot.z < 0) continue;

      const proj = this.project(rot, cx, cy, R);
      const depth = Math.max(0.15, Math.min(1, (rot.z + 1.0) / 2.0));
      const c = p.warm ? secondary : primary;
      const alpha = p.alpha * (0.2 + depth * 0.72) * (0.45 + this.level * 0.55);
      const radius = Math.max(0.45, p.size * (0.55 + depth * 0.65) * proj.scale);

      ctx.fillStyle = this.rgba(c, alpha);
      ctx.beginPath();
      ctx.arc(proj.x, proj.y, radius, 0, TAU);
      ctx.fill();

      if (depth > 0.68 && radius > 1.3) {
        ctx.fillStyle = this.rgba(c, alpha * 0.25);
        ctx.beginPath();
        ctx.arc(proj.x, proj.y, radius * 2.6, 0, TAU);
        ctx.fill();
      }
    }
  }

  drawHousing(ctx, cx, cy, R, primary = this.colors.acc, secondary = this.colors.acc2) {
    const lv = this.level;
    ctx.save();
    ctx.translate(cx, cy);

    // Subtle 3D outer holographic bezel ring
    const outerR = R * 1.05;
    ctx.strokeStyle = this.rgba(primary, 0.14 + lv * 0.12);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(0, 0, outerR, 0, TAU);
    ctx.stroke();

    // Precision outer compass calibration ticks
    const ticks = 96;
    for (let i = 0; i < ticks; i++) {
      const a = (i / ticks) * TAU + this.anim * 0.04;
      const major = i % 8 === 0;
      const mid = i % 4 === 0;
      const r1 = outerR * (major ? 0.945 : mid ? 0.962 : 0.974);
      const r2 = outerR * 0.996;
      ctx.strokeStyle = this.rgba(major ? secondary : primary, major ? 0.45 : mid ? 0.24 : 0.12);
      ctx.lineWidth = major ? 1.4 : 0.7;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * r1, Math.sin(a) * r1);
      ctx.lineTo(Math.cos(a) * r2, Math.sin(a) * r2);
      ctx.stroke();
    }

    // 4 sculpted 3D-feel cardinal target brackets
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * TAU + Math.PI / 4;
      ctx.strokeStyle = this.rgba(secondary, 0.34 + lv * 0.28);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(0, 0, R * 0.97, a - 0.095, a + 0.095);
      ctx.stroke();

      // Inner bracket whisper
      ctx.strokeStyle = this.rgba(primary, 0.22 + lv * 0.2);
      ctx.lineWidth = 0.85;
      ctx.beginPath();
      ctx.arc(0, 0, R * 0.92, a - 0.055, a + 0.055);
      ctx.stroke();
    }

    ctx.restore();
  }

  core(ctx, cx, cy, radius, intensity = 1, color = this.colors.acc, secondary = this.colors.acc2) {
    // Deep ambient halo
    const halo = ctx.createRadialGradient(cx, cy, radius * 0.1, cx, cy, radius * 1.9);
    halo.addColorStop(0, this.rgba(color, 0.55 * intensity));
    halo.addColorStop(0.42, this.rgba(color, 0.18 * intensity));
    halo.addColorStop(0.75, this.rgba(secondary, 0.05 * intensity));
    halo.addColorStop(1, this.rgba(color, 0));
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(cx, cy, radius * 1.9, 0, TAU);
    ctx.fill();

    // White-hot 3D spherical plasma nucleus
    const g = ctx.createRadialGradient(
      cx - radius * 0.18, cy - radius * 0.18, radius * 0.02,
      cx, cy, radius,
    );
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.26, 'rgba(240,253,255,0.96)');
    g.addColorStop(0.52, this.rgba(color, 0.88 * intensity));
    g.addColorStop(0.82, this.rgba(color, 0.26 * intensity));
    g.addColorStop(1, this.rgba(color, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, TAU);
    ctx.fill();
  }

  /* --------------------------------------------------------- 1. 3D TORUS */

  drawHumanoid(ctx, cx, cy, R, primary, secondary) {
    // JJ's reference image itself, background keyed out, animated:
    // breathing, pointer tilt (3D-ish skew), scanline, chest core.
    if (!this.humanoidImg) {
      this.humanoidImg = new Image();
      this.humanoidImg.src = HUMANOID_IMG;
    }
    const img = this.humanoidImg;
    if (!img.complete || !img.naturalWidth) {
      this.drawHumanoid3D(ctx, cx, cy, R, primary, secondary);
      return;
    }
    const t = this.anim;
    const breathe = Math.sin(t * 1.6) * 0.008;
    const pulse = 0.8 + this.level * 0.7 + Math.sin(t * 3) * 0.05;
    const h = R * 2.05 * (1 + breathe);
    const w = h * (img.naturalWidth / img.naturalHeight);
    const tilt = this.tiltY * 0.06 + Math.sin(t * 0.45) * 0.015;
    // Composite figure + scanline offscreen first: 'source-atop' on the
    // main canvas clips to everything already drawn (bloom, housing,
    // particles), so the sweep painted a band across the whole HUD.
    // On its own canvas it clips to the figure's alpha only.
    if (!this.humanoidCanvas) this.humanoidCanvas = document.createElement('canvas');
    const off = this.humanoidCanvas;
    const ow = Math.max(1, Math.ceil(w));
    const oh = Math.max(1, Math.ceil(h));
    if (off.width !== ow || off.height !== oh) { off.width = ow; off.height = oh; }
    const octx = off.getContext('2d');
    octx.clearRect(0, 0, ow, oh);
    octx.drawImage(img, 0, 0, ow, oh);
    const scanY = ((t * 0.14) % 1.15) * oh;
    octx.globalCompositeOperation = 'source-atop';
    const grad = octx.createLinearGradient(0, scanY - 26, 0, scanY + 26);
    grad.addColorStop(0, this.rgba(primary, 0));
    grad.addColorStop(0.5, this.rgba(primary, 0.35 + this.level * 0.3));
    grad.addColorStop(1, this.rgba(primary, 0));
    octx.fillStyle = grad;
    octx.fillRect(0, scanY - 26, ow, 52);
    octx.globalCompositeOperation = 'source-over';
    ctx.save();
    ctx.translate(cx, cy + R * 0.08);
    ctx.transform(1, 0, tilt, 1, 0, 0);
    ctx.shadowColor = this.rgba(primary, 0.85);
    ctx.shadowBlur = 34 * pulse;
    ctx.globalAlpha = 0.96;
    ctx.drawImage(off, -w / 2, -h / 2, w, h);
    ctx.restore();
    // Voice-reactive chest core over the image
    const core = { x: cx + tilt * R, y: cy + R * 0.32 };
    const cg = ctx.createRadialGradient(core.x, core.y, 0, core.x, core.y, R * 0.2 * pulse);
    cg.addColorStop(0, this.rgba(secondary, 0.4 + this.level * 0.45));
    cg.addColorStop(1, this.rgba(secondary, 0));
    ctx.fillStyle = cg;
    ctx.beginPath(); ctx.arc(core.x, core.y, R * 0.2 * pulse, 0, TAU); ctx.fill();
    // Base rings
    for (const [rx, ry, a] of [[0.62, 0.1, 0.5], [0.78, 0.13, 0.25]]) {
      ctx.strokeStyle = this.rgba(primary, a);
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.ellipse(cx, cy + R * 1.02, rx * R, ry * R, 0, 0, TAU);
      ctx.stroke();
    }
  }

  drawHumanoid3D(ctx, cx, cy, R, primary, secondary) {
    // 3D dot-matrix holographic bust: points sit on a curved form
    // (head, neck, shoulders, chest), rotate with pointer tilt,
    // depth-shaded so the volume reads in 3D.
    const t = this.anim;
    const breathe = Math.sin(t * 1.6) * 0.008;
    const pulse = 0.8 + this.level * 0.7 + Math.sin(t * 3) * 0.05;
    const S = R * 1.9;
    const rotY = this.tiltY * 0.55 + Math.sin(t * 0.45) * 0.14;
    const rotX = this.tiltX * 0.3;
    const cosY = Math.cos(rotY), sinY = Math.sin(rotY);
    const cosX = Math.cos(rotX), sinX = Math.sin(rotX);

    // Half-width + depth of the bust form at height y.
    const form = (y) => {
      if (y < -0.52 || y > 0.56) return null;
      if (y < -0.1) { // head: tall ellipsoid, jaw taper
        const v = (y + 0.31) / 0.215;
        const w = 0.185 * Math.sqrt(Math.max(0, 1 - v * v)) *
          (y < -0.18 ? 1 : 1 - (y + 0.18) * 1.6);
        return { w: Math.max(w, 0.001), d: 0.155 };
      }
      if (y < 0.0) { // neck flaring into trapezius
        const k = (y + 0.1) / 0.1;
        return { w: 0.085 + k * 0.17, d: 0.08 + k * 0.04 };
      }
      if (y < 0.2) { // shoulders / upper chest
        const k = y / 0.2;
        return { w: 0.255 + Math.sin(k * Math.PI * 0.5) * 0.195, d: 0.12 + k * 0.03 };
      }
      return { w: 0.45 - (y - 0.2) * 0.03, d: 0.14 }; // chest / arms
    };
    const project = (x, y, z) => {
      const x1 = x * cosY + z * sinY;
      const z1 = -x * sinY + z * cosY;
      const y2 = y * cosX - z1 * sinX;
      const z2 = y * sinX + z1 * cosX;
      const scale = 3.2 / Math.max(0.6, 3.2 - z2);
      return { x: cx + x1 * S * scale, y: cy + (y2 + breathe) * S * scale, z: z2, scale };
    };

    // Back halo rings
    for (const [rx, ry, a, col] of [[0.5, 0.58, 0.16, primary], [0.56, 0.64, 0.09, secondary]]) {
      ctx.strokeStyle = this.rgba(col, a);
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx * S, ry * S, 0, 0, TAU);
      ctx.stroke();
    }

    // Collect surface points, paint far-to-near.
    const pts = [];
    const rows = 64;
    const scan = ((t * 0.12) % 1.25) - 0.62;
    for (let i = 0; i <= rows; i++) {
      const y = -0.52 + (i / rows) * 1.08;
      const f = form(y);
      if (!f) continue;
      const cols = Math.max(3, Math.round(f.w * 130));
      for (let j = 0; j <= cols; j++) {
        const u = (j / cols) * 2 - 1; // -1..1 across form
        const x = u * f.w;
        const z = Math.sqrt(Math.max(0, 1 - u * u)) * f.d;
        // Normal-ish shading: front bright, edges dim; light upper-left
        const shade = Math.sqrt(Math.max(0, 1 - u * u)) * 0.75 +
          Math.max(0, -u) * 0.18 + Math.max(0, (-y)) * 0.12;
        const scanGlow = Math.max(0, 1 - Math.abs(y - scan) / 0.045) * 0.4;
        pts.push({ ...project(x, y, z), shade, scanGlow });
        // Sparse back shell for volume when rotated
        if ((i + j) % 3 === 0) {
          pts.push({ ...project(x, y, -z), shade: shade * 0.35, scanGlow: 0, back: true });
        }
      }
    }
    pts.sort((a, b) => a.z - b.z);
    for (const p of pts) {
      const alpha = Math.min(1, 0.14 + p.shade * 0.75 + p.scanGlow + this.level * 0.12);
      ctx.fillStyle = this.rgba(primary, p.back ? alpha * 0.5 : alpha);
      ctx.beginPath();
      ctx.arc(p.x, p.y, Math.max(0.6, S * 0.0042 * p.scale * (0.7 + p.shade)), 0, TAU);
      ctx.fill();
    }

    // Contour rings wrapping the form at key heights (3D latitude)
    for (const y of [-0.44, -0.3, -0.16, 0.02, 0.18, 0.36, 0.52]) {
      const f = form(y);
      if (!f) continue;
      ctx.strokeStyle = this.rgba(primary, y === 0.18 ? 0.5 : 0.3);
      ctx.lineWidth = 1.1;
      ctx.shadowColor = this.rgba(primary, 0.7);
      ctx.shadowBlur = 6 * pulse;
      ctx.beginPath();
      for (let j = 0; j <= 48; j++) {
        const a = (j / 48) * TAU;
        const p = project(Math.cos(a) * f.w, y, Math.sin(a) * f.d);
        if (j === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
      ctx.shadowBlur = 0;
    }
    // Meridian seams over the head/shoulders
    for (const a of [-0.9, -0.45, 0, 0.45, 0.9]) {
      ctx.strokeStyle = this.rgba(primary, a === 0 ? 0.45 : 0.22);
      ctx.lineWidth = 1;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i <= 48; i++) {
        const y = -0.52 + (i / 48) * 1.08;
        const f = form(y);
        if (!f) continue;
        const p = project(Math.sin(a) * f.w, y, Math.cos(a) * f.d);
        if (!started) { ctx.moveTo(p.x, p.y); started = true; } else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
    }

    // Ears, projected on the head sides
    for (const side of [-1, 1]) {
      const p = project(side * 0.19, -0.28, 0);
      ctx.strokeStyle = this.rgba(primary, 0.85);
      ctx.lineWidth = 1.6;
      ctx.shadowColor = this.rgba(primary, 0.8);
      ctx.shadowBlur = 10 * pulse;
      ctx.beginPath();
      ctx.ellipse(p.x, p.y, 0.02 * S * p.scale, 0.042 * S * p.scale, side * 0.15, 0, TAU);
      ctx.stroke();
      ctx.shadowBlur = 0;
    }

    // Jaw line
    ctx.strokeStyle = this.rgba(primary, 0.35);
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let j = 0; j <= 24; j++) {
      const u = (j / 24) * 2 - 1;
      const f = form(-0.14);
      const p = project(u * f.w * 0.95, -0.14 - (1 - u * u) * 0.045,
        Math.sqrt(Math.max(0, 1 - u * u)) * f.d);
      if (j === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();
    ctx.shadowBlur = 0;

    // Face: eyes, brows, nose, lips projected on the head surface.
    const facePt = (x, y, lift = 0) => {
      const f = form(y);
      const u = Math.max(-1, Math.min(1, x / Math.max(f.w, 0.001)));
      return project(x, y, Math.sqrt(Math.max(0, 1 - u * u)) * f.d + lift);
    };
    const faceLine = (pts, alpha, width = 1.6, color = primary) => {
      ctx.strokeStyle = this.rgba(color, alpha);
      ctx.lineWidth = width;
      ctx.lineCap = 'round';
      ctx.shadowColor = this.rgba(color, 0.85);
      ctx.shadowBlur = 9 * pulse;
      ctx.beginPath();
      pts.forEach(([x, y, lift], i) => {
        const p = facePt(x, y, lift || 0);
        if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
      });
      ctx.stroke();
      ctx.shadowBlur = 0;
    };
    for (const side of [-1, 1]) {
      // Brow ridge
      faceLine([[side * 0.025, -0.345], [side * 0.065, -0.355], [side * 0.105, -0.345]], 0.85, 2.2);
      // Eye socket + glowing eye
      const eye = facePt(side * 0.065, -0.315, 0.004);
      ctx.strokeStyle = this.rgba(primary, 0.7);
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.ellipse(eye.x, eye.y, 0.032 * S * eye.scale, 0.016 * S * eye.scale, 0, 0, TAU);
      ctx.stroke();
      ctx.fillStyle = this.rgba(secondary, this.state === 'idle' ? 0.9 : 1);
      ctx.shadowColor = this.rgba(secondary, 0.95);
      ctx.shadowBlur = 16 * pulse;
      ctx.beginPath();
      ctx.arc(eye.x, eye.y, 0.011 * S * eye.scale, 0, TAU);
      ctx.fill();
      ctx.shadowBlur = 0;
      // Cheek contour
      faceLine([[side * 0.12, -0.27], [side * 0.105, -0.21], [side * 0.08, -0.17]], 0.4, 1.2);
    }
    // Nose: bridge, tip, nostril base
    faceLine([[0, -0.335, 0.006], [0, -0.27, 0.02], [0, -0.235, 0.026]], 0.9, 2);
    faceLine([[-0.028, -0.222, 0.012], [-0.012, -0.212, 0.02], [0, -0.215, 0.022],
      [0.012, -0.212, 0.02], [0.028, -0.222, 0.012]], 0.85, 1.8);
    // Lips: upper + lower, opens with voice level
    const open = 0.004 + this.level * 0.022;
    faceLine([[-0.045, -0.175], [-0.02, -0.182], [0, -0.178], [0.02, -0.182], [0.045, -0.175]], 0.95, 2.2);
    faceLine([[-0.045, -0.175], [-0.02, -0.168 + open], [0, -0.164 + open],
      [0.02, -0.168 + open], [0.045, -0.175]], 0.9, 2);

    // Faint chest core, voice-reactive, on the form surface
    const core = project(0, 0.16, 0.14);
    const grad = ctx.createRadialGradient(core.x, core.y, 0, core.x, core.y, S * 0.11 * pulse);
    grad.addColorStop(0, this.rgba(secondary, 0.45 + this.level * 0.4));
    grad.addColorStop(1, this.rgba(secondary, 0));
    ctx.fillStyle = grad;
    ctx.beginPath(); ctx.arc(core.x, core.y, S * 0.11 * pulse, 0, TAU); ctx.fill();

    // Base rings
    for (const [rx, ry, a] of [[0.36, 0.06, 0.5], [0.46, 0.08, 0.25]]) {
      ctx.strokeStyle = this.rgba(primary, a);
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.ellipse(cx, cy + 0.6 * S, rx * S, ry * S, 0, 0, TAU);
      ctx.stroke();
    }
  }

  drawTorus(ctx, cx, cy, R, primary = this.colors.acc, secondary = this.colors.acc2) {
    const lv = this.level;
    const t = this.anim;
    const tx = this.tiltX;
    const ty = this.tiltY;

    // 4 multi-axis 3D gyroscopic rings
    const gimbals = [
      {
        radius: 0.87,
        rx: 1.12 + tx * 0.7 + Math.sin(t * 0.28) * 0.12,
        ry: ty * 0.7 + Math.cos(t * 0.22) * 0.14,
        rz: t * 0.14,
        spin: t * 0.35,
        arcs: 6,
        arcDuty: 0.72,
        color: primary,
        width: 2.1,
        alpha: 0.62 + lv * 0.25,
        ticks: 48,
      },
      {
        radius: 0.78,
        rx: 0.64 + tx + Math.cos(t * 0.36) * 0.24,
        ry: 0.42 + ty + Math.sin(t * 0.3) * 0.28,
        rz: -t * 0.18,
        spin: -t * 0.68,
        arcs: 4,
        arcDuty: 0.66,
        color: secondary,
        width: 1.75,
        alpha: 0.56 + lv * 0.28,
        ticks: 24,
      },
      {
        radius: 0.64,
        rx: -0.78 + tx * 1.1 + Math.sin(t * 0.45) * 0.22,
        ry: -0.52 + ty * 1.1 + Math.cos(t * 0.38) * 0.22,
        rz: t * 0.24,
        spin: t * 0.82,
        arcs: 3,
        arcDuty: 0.76,
        color: primary,
        width: 2.6,
        alpha: 0.74 + lv * 0.22,
        ticks: 0,
      },
      {
        radius: 0.46 + lv * 0.05,
        rx: 0.42 + tx * 1.2 + Math.sin(t * 0.7) * 0.3,
        ry: 0.88 + ty * 1.2 + Math.cos(t * 0.55) * 0.3,
        rz: -t * 0.32,
        spin: -t * 1.15,
        arcs: 8,
        arcDuty: 0.56,
        color: primary,
        width: 1.6,
        alpha: 0.58 + lv * 0.32,
        ticks: 0,
      },
    ];

    // Parametric 3D Torus Mesh points (major radius 0.53, minor tube radius 0.14 + lv*0.04)
    const torusRx = 0.58 + tx + Math.sin(t * 0.35) * 0.18;
    const torusRy = t * 0.32 + ty;
    const torusRz = Math.sin(t * 0.21) * 0.22;
    const majorR = 0.54 + lv * 0.03;
    const minorR = 0.125 + lv * 0.045;
    const uCount = 24;
    const vCount = 8;

    const drawTorusLattice = (pass) => {
      // Cross-section ribs around torus tube
      for (let u = 0; u < uCount; u++) {
        const phi = (u / uCount) * TAU;
        for (let v = 0; v < vCount; v++) {
          const th0 = (v / vCount) * TAU + t * 0.5;
          const th1 = ((v + 1) / vCount) * TAU + t * 0.5;

          const r0 = majorR + minorR * Math.cos(th0);
          const p0r = this.rotate3D(r0 * Math.cos(phi), r0 * Math.sin(phi), minorR * Math.sin(th0), torusRx, torusRy, torusRz);
          const r1 = majorR + minorR * Math.cos(th1);
          const p1r = this.rotate3D(r1 * Math.cos(phi), r1 * Math.sin(phi), minorR * Math.sin(th1), torusRx, torusRy, torusRz);

          const zAvg = (p0r.z + p1r.z) * 0.5;
          if (pass === 'back' && zAvg >= 0) continue;
          if (pass === 'front' && zAvg < 0) continue;

          const p0 = this.project(p0r, cx, cy, R);
          const p1 = this.project(p1r, cx, cy, R);
          const depth = Math.max(0.12, Math.min(1, (zAvg + 0.9) / 1.8));
          const pulse = 0.5 + 0.5 * Math.sin(phi * 3 - t * 2.2);

          ctx.strokeStyle = this.rgba(u % 4 === 0 ? secondary : primary, (0.09 + depth * 0.28 + lv * 0.16) * (0.7 + pulse * 0.3));
          ctx.lineWidth = (0.55 + depth * 0.65) * p0.scale;
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.stroke();
        }
      }

      // Continuous longitudinal energy streamlines wrapping the 3D torus
      const loops = 4;
      for (let l = 0; l < loops; l++) {
        const th = (l / loops) * TAU + t * 0.5;
        const rTube = majorR + minorR * Math.cos(th);
        const zTube = minorR * Math.sin(th);
        for (let u = 0; u < uCount; u++) {
          const phi0 = (u / uCount) * TAU;
          const phi1 = ((u + 1) / uCount) * TAU;
          const q0 = this.rotate3D(rTube * Math.cos(phi0), rTube * Math.sin(phi0), zTube, torusRx, torusRy, torusRz);
          const q1 = this.rotate3D(rTube * Math.cos(phi1), rTube * Math.sin(phi1), zTube, torusRx, torusRy, torusRz);
          const zAvg = (q0.z + q1.z) * 0.5;
          if (pass === 'back' && zAvg >= 0) continue;
          if (pass === 'front' && zAvg < 0) continue;
          const p0 = this.project(q0, cx, cy, R);
          const p1 = this.project(q1, cx, cy, R);
          const depth = Math.max(0.12, Math.min(1, (zAvg + 0.9) / 1.8));
          ctx.strokeStyle = this.rgba(l % 2 === 0 ? primary : secondary, (0.08 + depth * 0.24 + lv * 0.18));
          ctx.lineWidth = (0.5 + depth * 0.7) * p0.scale;
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.stroke();
        }
      }
    };

    // BACK PASS (behind core)
    drawTorusLattice('back');
    for (const g of gimbals) this.draw3DRing(ctx, cx, cy, R, { ...g, pass: 'back' });

    // CORE PASS (3D Fresnel glass shell + inner crystal prism + volumetric plasma nucleus)
    this.draw3DGlassSphere(ctx, cx, cy, R * (0.36 + lv * 0.05), primary, secondary, 0.82 + lv * 0.3);
    this.core(ctx, cx, cy, R * (0.24 + lv * 0.11), 1, primary, secondary);
    this.drawInnerCrystal(ctx, cx, cy, R, 0.22 + lv * 0.06, primary, secondary, t * 0.55 + tx, t * 0.8 + ty);

    // Anamorphic horizontal holographic flare
    ctx.save();
    const flare = ctx.createLinearGradient(cx - R * 0.95, cy, cx + R * 0.95, cy);
    flare.addColorStop(0, 'rgba(0,0,0,0)');
    flare.addColorStop(0.38, this.rgba(primary, 0.12 + lv * 0.18));
    flare.addColorStop(0.5, `rgba(255,255,255,${0.32 + lv * 0.35})`);
    flare.addColorStop(0.62, this.rgba(primary, 0.12 + lv * 0.18));
    flare.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = flare;
    ctx.fillRect(cx - R * 0.95, cy - 0.9, R * 1.9, 1.8);
    ctx.restore();

    // FRONT PASS (in front of core)
    drawTorusLattice('front');
    for (const g of gimbals) this.draw3DRing(ctx, cx, cy, R, { ...g, pass: 'front' });

    // 3 orbiting 3D triangular holographic emitter nodes
    for (let i = 0; i < 3; i++) {
      const a = (i / 3) * TAU + t * 0.45;
      const base = this.rotate3D(Math.cos(a) * 0.44, Math.sin(a) * 0.44, 0, 0.52 + tx, ty, t * 0.15);
      const tip = this.rotate3D(Math.cos(a) * 0.33, Math.sin(a) * 0.33, 0, 0.52 + tx, ty, t * 0.15);
      const left = this.rotate3D(Math.cos(a - 0.11) * 0.46, Math.sin(a - 0.11) * 0.46, 0, 0.52 + tx, ty, t * 0.15);
      const right = this.rotate3D(Math.cos(a + 0.11) * 0.46, Math.sin(a + 0.11) * 0.46, 0, 0.52 + tx, ty, t * 0.15);
      const pTip = this.project(tip, cx, cy, R);
      const pL = this.project(left, cx, cy, R);
      const pR = this.project(right, cx, cy, R);
      const depth = Math.max(0.25, Math.min(1, (base.z + 0.9) / 1.8));

      ctx.strokeStyle = this.rgba(secondary, (0.35 + lv * 0.38) * depth);
      ctx.fillStyle = this.rgba(secondary, (0.09 + lv * 0.15) * depth);
      ctx.lineWidth = 1.2 * pTip.scale;
      ctx.beginPath();
      ctx.moveTo(pTip.x, pTip.y);
      ctx.lineTo(pL.x, pL.y);
      ctx.lineTo(pR.x, pR.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
  }

  /* --------------------------------------------------- 2. 3D GEODESIC HEX */

  drawHex(ctx, cx, cy, R, primary = this.colors.acc, secondary = this.colors.acc2) {
    const lv = this.level;
    const t = this.anim;
    const rx = 0.28 + Math.sin(t * 0.25) * 0.18 + this.tiltX;
    const ry = t * 0.32 + this.tiltY;
    const rz = Math.cos(t * 0.18) * 0.1;

    const ringA = {
      radius: 0.91,
      rx: 1.05 + this.tiltX * 0.8,
      ry: this.tiltY * 0.8 + 0.25,
      rz: t * 0.12,
      spin: t * 0.38,
      arcs: 4,
      arcDuty: 0.68,
      color: primary,
      width: 1.6,
      alpha: 0.55 + lv * 0.25,
      ticks: 36,
    };
    const ringB = {
      radius: 0.84,
      rx: -0.82 + this.tiltX * 0.9,
      ry: -0.45 + this.tiltY * 0.9,
      rz: -t * 0.18,
      spin: -t * 0.55,
      arcs: 3,
      arcDuty: 0.6,
      color: secondary,
      width: 1.3,
      alpha: 0.48 + lv * 0.25,
    };

    // Transform & depth-sort all 3D hex patches
    const transformed = this.hexCells.map((cell) => {
      const n = this.rotate3D(cell.nx, cell.ny, cell.nz, rx, ry, rz);
      const pulse = 0.5 + 0.5 * Math.sin(t * 2.4 - (cell.ny * 4.2 + cell.nx * 2.4) + lv * 4);
      const extrude = 0.68 + pulse * 0.045 + lv * (0.04 + pulse * 0.08);
      const u = this.rotate3D(cell.ux, cell.uy, cell.uz, rx, ry, rz);
      const v = this.rotate3D(cell.vx, cell.vy, cell.vz, rx, ry, rz);
      return { n, u, v, pulse, extrude, cell };
    });

    transformed.sort((a, b) => a.n.z - b.n.z);

    const drawHexPatch = (item) => {
      const { n, u, v, pulse, extrude } = item;
      const depth = Math.max(0.08, Math.min(1, (n.z + 1.0) / 2.0));
      const hexR = 0.128;

      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * TAU + Math.PI / 6;
        const ca = Math.cos(a) * hexR;
        const sa = Math.sin(a) * hexR;
        const vx = n.x * extrude + u.x * ca + v.x * sa;
        const vy = n.y * extrude + u.y * ca + v.y * sa;
        const vz = n.z * extrude + u.z * ca + v.z * sa;
        const pt = this.project({ x: vx, y: vy, z: vz }, cx, cy, R);
        i ? ctx.lineTo(pt.x, pt.y) : ctx.moveTo(pt.x, pt.y);
      }
      ctx.closePath();

      const hot = pulse > 0.78;
      const c = hot && n.z > 0.15 ? secondary : primary;
      const strokeAlpha = (0.07 + depth * 0.42 + lv * depth * 0.3) * (0.65 + pulse * 0.5);
      ctx.strokeStyle = this.rgba(c, strokeAlpha);
      ctx.lineWidth = 0.65 + depth * 0.9;
      ctx.stroke();

      if (pulse > 0.68 && n.z > -0.1) {
        const fillAlpha = (pulse - 0.68) * 1.05 * depth * (0.4 + lv * 0.75);
        ctx.fillStyle = this.rgba(c, fillAlpha);
        ctx.fill();
      }
    };

    // Back outer rings + back hemisphere hexes
    this.draw3DRing(ctx, cx, cy, R, { ...ringA, pass: 'back' });
    this.draw3DRing(ctx, cx, cy, R, { ...ringB, pass: 'back' });
    for (const item of transformed) {
      if (item.n.z < 0) drawHexPatch(item);
    }

    // Inner energy core glowing through the translucent 3D hex dome
    this.draw3DGlassSphere(ctx, cx, cy, R * (0.42 + lv * 0.04), primary, secondary, 0.72);
    this.core(ctx, cx, cy, R * (0.28 + lv * 0.12), 0.95, primary, secondary);
    this.drawInnerCrystal(ctx, cx, cy, R, 0.25 + lv * 0.05, primary, secondary, -t * 0.45 + this.tiltX, t * 0.6 + this.tiltY);

    // Front hemisphere hexes + front outer rings
    for (const item of transformed) {
      if (item.n.z >= 0) drawHexPatch(item);
    }
    this.draw3DRing(ctx, cx, cy, R, { ...ringA, pass: 'front' });
    this.draw3DRing(ctx, cx, cy, R, { ...ringB, pass: 'front' });
  }

  /* --------------------------------------------------- 3. 3D PLASMA CORE */

  drawPlasma(ctx, cx, cy, R, primary = this.colors.acc, secondary = this.colors.acc2) {
    const lv = this.level;
    const t = this.anim;
    const tx = this.tiltX;
    const ty = this.tiltY;

    // 3D magnetic plasma filaments winding around a 3D containment sphere
    const filaments = 6;
    const steps = 64;
    const drawFilaments = (pass) => {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (let f = 0; f < filaments; f++) {
        const phase = (f / filaments) * TAU;
        const c = f % 3 === 0 ? secondary : primary;
        const tiltA = 0.55 * f + tx;
        const tiltB = t * (0.32 + f * 0.05) + ty;

        let prev = null;
        for (let s = 0; s <= steps; s++) {
          const u = (s / steps) * TAU;
          const rad = 0.36 + 0.34 * Math.sin(u * 2 + t * 1.2 + phase) + lv * 0.1;
          const rawX = Math.cos(u * 2 + phase) * rad;
          const rawY = Math.sin(u * 3 + t * 0.7 + phase) * 0.58;
          const rawZ = Math.sin(u * 2 + phase) * rad;
          const rot = this.rotate3D(rawX, rawY, rawZ, tiltA, tiltB);
          const pt = this.project(rot, cx, cy, R);

          if (prev) {
            const zAvg = (prev.z + pt.z) * 0.5;
            const ok = pass === 'back' ? zAvg < 0 : zAvg >= 0;
            if (ok) {
              const depth = Math.max(0.15, Math.min(1, (zAvg + 0.9) / 1.8));
              const alpha = (0.12 + depth * 0.42 + lv * 0.24);
              ctx.strokeStyle = this.rgba(c, alpha * 0.35);
              ctx.lineWidth = (3.4 + lv * 2.5) * depth * pt.scale;
              ctx.beginPath();
              ctx.moveTo(prev.x, prev.y);
              ctx.lineTo(pt.x, pt.y);
              ctx.stroke();

              ctx.strokeStyle = this.rgba(c, alpha);
              ctx.lineWidth = (1.0 + depth * 0.9) * pt.scale;
              ctx.beginPath();
              ctx.moveTo(prev.x, prev.y);
              ctx.lineTo(pt.x, pt.y);
              ctx.stroke();
            }
          }
          prev = pt;
        }
      }
      ctx.restore();
    };

    // Orbiting 3D volumetric plasma nodes
    const nodes = [];
    for (let i = 0; i < 9; i++) {
      const phase = (i / 9) * TAU;
      const orbitR = 0.28 + 0.42 * (0.5 + 0.5 * Math.sin(t * 0.55 + i * 1.1));
      const a = t * (0.55 + i * 0.08) + phase;
      const raw = this.rotate3D(
        Math.cos(a) * orbitR,
        Math.sin(a) * orbitR * 0.85,
        Math.sin(a * 1.5 + phase) * 0.34,
        0.5 * i + tx,
        t * 0.25 + ty,
      );
      const pt = this.project(raw, cx, cy, R);
      nodes.push({ pt, c: i % 3 === 0 ? secondary : primary, i });
    }
    nodes.sort((a, b) => a.pt.z - b.pt.z);

    const drawNode = ({ pt, c, i }) => {
      const depth = Math.max(0.2, Math.min(1, (pt.z + 0.9) / 1.8));
      const rad = R * (0.16 + 0.08 * Math.sin(t * 0.9 + i) + lv * 0.08) * pt.scale;
      const g = ctx.createRadialGradient(pt.x, pt.y, 0, pt.x, pt.y, rad);
      g.addColorStop(0, this.rgba(c, (0.34 + lv * 0.26) * depth));
      g.addColorStop(0.45, this.rgba(c, (0.12 + lv * 0.1) * depth));
      g.addColorStop(1, this.rgba(c, 0));
      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, rad, 0, TAU);
      ctx.fill();
      ctx.restore();
    };

    // Back pass
    drawFilaments('back');
    for (const n of nodes) if (n.pt.z < 0) drawNode(n);

    // Volumetric core
    this.core(ctx, cx, cy, R * (0.25 + lv * 0.14), 1, primary, secondary);

    // Front pass
    for (const n of nodes) if (n.pt.z >= 0) drawNode(n);
    drawFilaments('front');

    // Outer 3D Fresnel glass containment sphere & equatorial magnetic ring
    this.draw3DGlassSphere(ctx, cx, cy, R * 0.84, primary, secondary, 0.95 + lv * 0.25);
    this.draw3DRing(ctx, cx, cy, R, {
      radius: 0.89,
      rx: 1.08 + tx,
      ry: ty,
      rz: t * 0.12,
      spin: t * 0.42,
      arcs: 4,
      arcDuty: 0.72,
      color: primary,
      width: 1.5,
      alpha: 0.52 + lv * 0.3,
      pass: 'front',
    });
  }

  /* --------------------------------------------------- 4. 3D WAVE SPHERE */

  drawWave(ctx, cx, cy, R, primary = this.colors.acc, secondary = this.colors.acc2) {
    const lv = this.level;
    const t = this.anim;
    const tx = this.tiltX;
    const ty = this.tiltY;

    // 4 tilted 3D acoustic harmonic ribbons
    const ribbons = [
      { baseR: 0.56, rx: 0.42 + tx, ry: 0.2 + ty, rz: 0, freq: 6, speed: 2.3, color: primary, w: 2.2 },
      { baseR: 0.64, rx: -0.68 + tx, ry: 0.58 + ty, rz: 0.4, freq: 8, speed: -2.9, color: secondary, w: 1.6 },
      { baseR: 0.72, rx: 0.95 + tx, ry: -0.45 + ty, rz: -0.3, freq: 5, speed: 1.9, color: primary, w: 1.35 },
      { baseR: 0.48, rx: 1.18 + tx, ry: 0.15 + ty, rz: 0.2, freq: 10, speed: 3.4, color: primary, w: 1.2 },
    ];

    const drawRibbons = (pass) => {
      const pts = 110;
      for (const rib of ribbons) {
        let prev = null;
        for (let i = 0; i <= pts; i++) {
          const a = (i / pts) * TAU;
          const wave =
            Math.sin(a * rib.freq + t * rib.speed) * (0.025 + lv * 0.115) +
            Math.cos(a * 3 - t * 1.7) * (0.014 + lv * 0.045);
          const r = rib.baseR + wave;
          const zLift = Math.sin(a * (rib.freq * 0.5) - t * 2.1) * (0.03 + lv * 0.08);
          const rot = this.rotate3D(Math.cos(a) * r, Math.sin(a) * r, zLift, rib.rx, rib.ry, rib.rz);
          const pt = this.project(rot, cx, cy, R);

          if (prev) {
            const zAvg = (prev.z + pt.z) * 0.5;
            if ((pass === 'back' && zAvg < 0) || (pass === 'front' && zAvg >= 0)) {
              const depth = Math.max(0.18, Math.min(1, (zAvg + 1.0) / 2.0));
              const alpha = (0.2 + depth * 0.55 + lv * 0.24);
              ctx.strokeStyle = this.rgba(rib.color, alpha * 0.28);
              ctx.lineWidth = rib.w * 2.8 * depth * pt.scale;
              ctx.beginPath();
              ctx.moveTo(prev.x, prev.y);
              ctx.lineTo(pt.x, pt.y);
              ctx.stroke();

              ctx.strokeStyle = this.rgba(rib.color, alpha);
              ctx.lineWidth = rib.w * (0.55 + depth * 0.55) * pt.scale;
              ctx.beginPath();
              ctx.moveTo(prev.x, prev.y);
              ctx.lineTo(pt.x, pt.y);
              ctx.stroke();
            }
          }
          prev = pt;
        }
      }
    };

    // 3D Equatorial Frequency Crown (56 bars oriented vertically in 3D tilted plane)
    const barCount = 56;
    const bars = [];
    for (let i = 0; i < barCount; i++) {
      const a = (i / barCount) * TAU + t * 0.16;
      const amp = 0.03 + Math.abs(Math.sin(i * 1.65 + t * 2.8) * Math.cos(i * 0.7 - t * 1.4)) * (0.08 + lv * 0.28);
      const rad = 0.8;
      const top = this.rotate3D(Math.cos(a) * rad, -amp, Math.sin(a) * rad, 0.42 + tx, ty);
      const bot = this.rotate3D(Math.cos(a) * rad, amp, Math.sin(a) * rad, 0.42 + tx, ty);
      const midZ = (top.z + bot.z) * 0.5;
      bars.push({
        pTop: this.project(top, cx, cy, R),
        pBot: this.project(bot, cx, cy, R),
        z: midZ,
        amp,
        hot: i % 7 === 0,
      });
    }
    bars.sort((a, b) => a.z - b.z);

    const drawBar = (b) => {
      const depth = Math.max(0.18, Math.min(1, (b.z + 1.0) / 2.0));
      const c = b.hot ? secondary : primary;
      ctx.strokeStyle = this.rgba(c, (0.24 + depth * 0.55 + lv * 0.25));
      ctx.lineWidth = (1.1 + depth * 1.3) * b.pTop.scale;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(b.pTop.x, b.pTop.y);
      ctx.lineTo(b.pBot.x, b.pBot.y);
      ctx.stroke();
    };

    // Back pass
    for (const b of bars) if (b.z < 0) drawBar(b);
    drawRibbons('back');

    // Core
    this.draw3DGlassSphere(ctx, cx, cy, R * (0.3 + lv * 0.06), primary, secondary, 0.75);
    this.core(ctx, cx, cy, R * (0.21 + lv * 0.12), 1, primary, secondary);

    // Front pass
    drawRibbons('front');
    for (const b of bars) if (b.z >= 0) drawBar(b);
  }

  /* --------------------------------------------------- 5. 3D MINIMAL ORB */

  drawMinimal(ctx, cx, cy, R, primary = this.colors.acc, secondary = this.colors.acc2) {
    const lv = this.level;
    const t = this.anim;
    const tx = this.tiltX;
    const ty = this.tiltY;

    const ring1 = {
      radius: 0.78,
      rx: 0.58 + tx,
      ry: 0.3 + ty + Math.sin(t * 0.25) * 0.15,
      rz: t * 0.12,
      spin: t * 0.35,
      arcs: 1,
      arcDuty: 1,
      color: primary,
      width: 1.35,
      alpha: 0.65 + lv * 0.3,
    };
    const ring2 = {
      radius: 0.86,
      rx: 1.15 + tx * 0.7,
      ry: -0.25 + ty * 0.7,
      rz: -t * 0.08,
      spin: -t * 0.48,
      arcs: 24,
      arcDuty: 0.28,
      color: secondary,
      width: 1.15,
      alpha: 0.52 + lv * 0.28,
    };

    // Back rings
    this.draw3DRing(ctx, cx, cy, R, { ...ring1, pass: 'back' });
    this.draw3DRing(ctx, cx, cy, R, { ...ring2, pass: 'back' });

    // 3D volumetric radar sweep disc along equatorial plane
    ctx.save();
    const sweepStart = t * 1.25;
    const sweepSteps = 18;
    const sweepSpan = 0.55;
    for (let i = 0; i < sweepSteps; i++) {
      const f0 = i / sweepSteps;
      const f1 = (i + 1) / sweepSteps;
      const a0 = sweepStart + f0 * sweepSpan;
      const a1 = sweepStart + f1 * sweepSpan;
      const p0 = this.project(this.rotate3D(Math.cos(a0) * 0.72, Math.sin(a0) * 0.72, 0, 1.05 + tx, ty), cx, cy, R);
      const p1 = this.project(this.rotate3D(Math.cos(a1) * 0.72, Math.sin(a1) * 0.72, 0, 1.05 + tx, ty), cx, cy, R);
      ctx.fillStyle = this.rgba(primary, f1 * (0.14 + lv * 0.16));
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();

    // Serene 3D crystal sphere + floating glowing nucleus
    this.draw3DGlassSphere(ctx, cx, cy, R * (0.58 + lv * 0.04), primary, secondary, 0.95 + lv * 0.25);
    this.core(ctx, cx, cy, R * (0.2 + lv * 0.16), 1, primary, secondary);

    // Front rings
    this.draw3DRing(ctx, cx, cy, R, { ...ring1, pass: 'front' });
    this.draw3DRing(ctx, cx, cy, R, { ...ring2, pass: 'front' });

    // Orbiting satellite beacon on ring 1
    const sat = this.rotate3D(
      Math.cos(t * 0.9) * 0.78,
      Math.sin(t * 0.9) * 0.78,
      0,
      ring1.rx,
      ring1.ry,
      ring1.rz,
    );
    const pSat = this.project(sat, cx, cy, R);
    ctx.fillStyle = 'rgba(255,255,255,0.95)';
    ctx.beginPath();
    ctx.arc(pSat.x, pSat.y, 2.8 * pSat.scale, 0, TAU);
    ctx.fill();
    ctx.fillStyle = this.rgba(primary, 0.35);
    ctx.beginPath();
    ctx.arc(pSat.x, pSat.y, 8 * pSat.scale, 0, TAU);
    ctx.fill();
  }
}
