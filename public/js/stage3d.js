/**
 * Stage3D — passive ambient 3D holographic environment & spatial pointer parallax.
 * Purely visual: observes data-theme and body state classes without touching app logic.
 */

const TAU = Math.PI * 2;
const lerp = (a, b, t) => a + (b - a) * t;

class HoloStage3D {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: true });
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = 1;
    this.h = 1;
    this.t = 0;
    this.lastFrame = performance.now();
    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || false;

    this.pointer = { tx: 0, ty: 0, x: 0, y: 0 };
    this.colors = { acc: [95, 243, 255], acc2: [255, 181, 69] };

    this.dust = Array.from({ length: 68 }, () => this.spawnDust(true));
    this.pulses = [0, 0.33, 0.66];

    this.readTheme();
    this.resize();
    this.bindEvents();
    this.loop = this.loop.bind(this);
    requestAnimationFrame(this.loop);
  }

  spawnDust(initial = false) {
    return {
      x: (Math.random() - 0.5) * 2.4,
      y: (Math.random() - 0.5) * 1.5,
      z: initial ? Math.random() * 2.8 + 0.35 : 3.15,
      speed: 0.08 + Math.random() * 0.16,
      size: 0.7 + Math.random() * 1.7,
      warm: Math.random() < 0.22,
      phase: Math.random() * TAU,
    };
  }

  readTheme() {
    const cs = getComputedStyle(document.documentElement);
    const parse = (v, fb) => {
      const m = (v || '').match(/\d+(\.\d+)?/g);
      return m && m.length >= 3 ? m.slice(0, 3).map(Number) : fb;
    };
    this.colors.acc = parse(cs.getPropertyValue('--acc-rgb'), [95, 243, 255]);
    this.colors.acc2 = parse(cs.getPropertyValue('--acc2-rgb'), [255, 181, 69]);
  }

  rgba(c, a) {
    return `rgba(${c[0]},${c[1]},${c[2]},${a})`;
  }

  resize() {
    const w = Math.max(window.innerWidth, 1);
    const h = Math.max(window.innerHeight, 1);
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.w = w;
    this.h = h;
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  }

  bindEvents() {
    window.addEventListener('resize', () => this.resize(), { passive: true });

    if (!this.reducedMotion) {
      window.addEventListener(
        'pointermove',
        (e) => {
          this.pointer.tx = (e.clientX / Math.max(this.w, 1) - 0.5) * 2;
          this.pointer.ty = (e.clientY / Math.max(this.h, 1) - 0.5) * 2;
        },
        { passive: true },
      );
      window.addEventListener(
        'pointerleave',
        () => {
          this.pointer.tx = 0;
          this.pointer.ty = 0;
        },
        { passive: true },
      );
    }

    const mo = new MutationObserver(() => this.readTheme());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  readLevel() {
    const raw = document.body.style.getPropertyValue('--level');
    const n = parseFloat(raw);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
  }

  loop(now) {
    const dt = Math.min((now - this.lastFrame) / 1000, 0.05);
    this.lastFrame = now;

    if (document.hidden) {
      requestAnimationFrame(this.loop);
      return;
    }

    const body = document.body.classList;
    const asleep = body.contains('asleep');
    const listening = body.contains('listening');
    const thinking = body.contains('thinking');
    const speaking = body.contains('speaking');
    const level = asleep ? 0 : this.readLevel();

    const rate = this.reducedMotion ? 0 : asleep ? 0.25 : thinking ? 1.85 : listening ? 1.25 : speaking ? 1.15 : 0.75;
    this.t += dt * rate;

    // Smooth camera parallax shared with CSS 3D spatial cockpit
    this.pointer.x = lerp(this.pointer.x, this.pointer.tx, 0.06);
    this.pointer.y = lerp(this.pointer.y, this.pointer.ty, 0.06);
    const root = document.documentElement.style;
    root.setProperty('--px', this.pointer.x.toFixed(4));
    root.setProperty('--py', this.pointer.y.toFixed(4));

    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.w, this.h);

    const activeColor = listening ? this.colors.acc2 : this.colors.acc;
    const secondary = listening ? this.colors.acc : this.colors.acc2;
    const intensity = asleep ? 0.35 : 1 + level * 0.65;

    this.drawPerspectivePlane(ctx, 1, activeColor, intensity); // 3D floor grid
    this.drawPerspectivePlane(ctx, -1, this.colors.acc, intensity * 0.42); // subtle upper canopy grid
    this.drawFloorEmitter(ctx, activeColor, secondary, level, intensity);
    this.drawDepthDust(ctx, dt * rate, activeColor, secondary, intensity);

    requestAnimationFrame(this.loop);
  }

  /**
   * Draws a 3D perspective grid plane (dir = 1 for floor, -1 for ceiling)
   * receding toward a depth-fogged horizon with smooth pointer parallax.
   */
  drawPerspectivePlane(ctx, dir, color, intensity) {
    const w = this.w;
    const h = this.h;
    const horizonY = h * (dir > 0 ? 0.56 : 0.44) - this.pointer.y * h * 0.035;
    const centerX = w * 0.5 - this.pointer.x * w * 0.04;
    const fov = Math.min(w, h) * 0.72;
    const camY = 1.45;
    const zNear = 0.45;
    const zFar = 14;

    ctx.save();
    // Clip to floor or ceiling half
    ctx.beginPath();
    if (dir > 0) ctx.rect(0, horizonY, w, h - horizonY);
    else ctx.rect(0, 0, w, horizonY);
    ctx.clip();

    // Subtle atmospheric horizon band
    const hazeH = h * 0.24;
    const haze = ctx.createLinearGradient(0, horizonY, 0, horizonY + dir * hazeH);
    haze.addColorStop(0, this.rgba(color, 0.095 * intensity));
    haze.addColorStop(0.45, this.rgba(color, 0.03 * intensity));
    haze.addColorStop(1, this.rgba(color, 0));
    ctx.fillStyle = haze;
    ctx.fillRect(0, dir > 0 ? horizonY : horizonY - hazeH, w, hazeH);

    const project = (x, z) => {
      const s = fov / z;
      return { x: centerX + x * s, y: horizonY + dir * camY * s };
    };

    // Horizontal depth lines scrolling forward smoothly
    const scroll = (this.t * 0.62) % 1;
    const rows = 15;
    for (let i = 0; i < rows; i++) {
      const z = zNear + Math.pow((i + (1 - scroll)) / rows, 1.55) * (zFar - zNear);
      const pL = project(-18, z);
      const pR = project(18, z);
      const fade = Math.max(0, 1 - (z - zNear) / (zFar - zNear));
      const alpha = fade * fade * 0.22 * intensity;
      if (alpha < 0.004) continue;
      ctx.strokeStyle = this.rgba(color, alpha);
      ctx.lineWidth = 0.6 + fade * 0.75;
      ctx.beginPath();
      ctx.moveTo(pL.x, pL.y);
      ctx.lineTo(pR.x, pR.y);
      ctx.stroke();
    }

    // Longitudinal perspective rays converging toward vanishing point
    const cols = 14;
    const spacing = 1.35;
    for (let c = -cols; c <= cols; c++) {
      const x = c * spacing;
      const near = project(x, zNear);
      const far = project(x, zFar);
      const centerBoost = Math.max(0.15, 1 - Math.abs(c) / (cols + 1));
      const grad = ctx.createLinearGradient(near.x, near.y, far.x, far.y);
      grad.addColorStop(0, this.rgba(color, 0.19 * centerBoost * intensity));
      grad.addColorStop(0.55, this.rgba(color, 0.075 * centerBoost * intensity));
      grad.addColorStop(1, this.rgba(color, 0));
      ctx.strokeStyle = grad;
      ctx.lineWidth = c === 0 ? 1.1 : 0.75;
      ctx.beginPath();
      ctx.moveTo(near.x, near.y);
      ctx.lineTo(far.x, far.y);
      ctx.stroke();
    }

    // Precision glowing holo-nodes at near floor grid intersections
    if (dir > 0) {
      for (let i = 0; i < 8; i++) {
        const z = zNear + Math.pow((i + (1 - scroll)) / rows, 1.55) * (zFar - zNear);
        const fade = Math.max(0, 1 - (z - zNear) / (zFar * 0.55));
        if (fade <= 0.05) continue;
        for (let c = -5; c <= 5; c++) {
          const pt = project(c * spacing, z);
          const centerMask = Math.max(0, 1 - Math.abs(c) / 6);
          const a = fade * fade * centerMask * 0.42 * intensity;
          if (a < 0.02) continue;
          ctx.fillStyle = this.rgba(color, a);
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 1.15 + fade * 1.1, 0, TAU);
          ctx.fill();
        }
      }
    }

    ctx.restore();
  }

  /**
   * 3D projected holographic emitter rings + soft volumetric vertical light shaft
   * anchored along the reactor's central Z-axis.
   */
  drawFloorEmitter(ctx, color, secondary, level, intensity) {
    const w = this.w;
    const h = this.h;
    const cx = w * 0.5 - this.pointer.x * w * 0.024;
    const cy = h * 0.77 - this.pointer.y * h * 0.018;
    const baseRx = Math.min(w * 0.28, 320);
    const tilt = 0.26;

    ctx.save();
    // Upward volumetric hologram light cone
    const coneTopY = h * 0.24;
    const cone = ctx.createLinearGradient(cx, cy, cx, coneTopY);
    cone.addColorStop(0, this.rgba(color, (0.09 + level * 0.1) * intensity));
    cone.addColorStop(0.55, this.rgba(color, (0.035 + level * 0.05) * intensity));
    cone.addColorStop(1, this.rgba(color, 0));
    ctx.fillStyle = cone;
    ctx.beginPath();
    ctx.moveTo(cx - baseRx * 0.42, cy);
    ctx.lineTo(cx + baseRx * 0.42, cy);
    ctx.lineTo(cx + baseRx * 0.92, coneTopY);
    ctx.lineTo(cx - baseRx * 0.92, coneTopY);
    ctx.closePath();
    ctx.fill();

    // Expanding 3D pulse rings along the holographic floor
    for (let i = 0; i < this.pulses.length; i++) {
      const p = (this.pulses[i] + this.t * 0.18) % 1;
      const rx = baseRx * (0.28 + p * 1.15);
      const ry = rx * tilt;
      const alpha = Math.sin(p * Math.PI) * (0.18 + level * 0.16) * intensity;
      ctx.strokeStyle = this.rgba(i === 1 ? secondary : color, alpha);
      ctx.lineWidth = 1.2 - p * 0.6;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, TAU);
      ctx.stroke();
    }

    // Crisp static projection halo ellipses
    [0.52, 0.78].forEach((scale, idx) => {
      ctx.strokeStyle = this.rgba(idx ? secondary : color, (idx ? 0.1 : 0.15) * intensity);
      ctx.lineWidth = idx ? 0.8 : 1;
      ctx.setLineDash(idx ? [4, 10] : []);
      ctx.beginPath();
      ctx.ellipse(cx, cy, baseRx * scale, baseRx * scale * tilt, 0, 0, TAU);
      ctx.stroke();
    });
    ctx.setLineDash([]);
    ctx.restore();
  }

  /**
   * 3D floating atmospheric particles drifting forward through Z-space.
   */
  drawDepthDust(ctx, dt, color, secondary, intensity) {
    const w = this.w;
    const h = this.h;
    const cx = w * 0.5;
    const cy = h * 0.5;
    const fov = Math.min(w, h) * 0.68;

    for (const p of this.dust) {
      p.z -= dt * p.speed;
      if (p.z <= 0.25) Object.assign(p, this.spawnDust(false));

      const scale = fov / p.z;
      const x = cx + (p.x - this.pointer.x * 0.12) * scale;
      const y = cy + (p.y - this.pointer.y * 0.08) * scale;
      if (x < -20 || x > w + 20 || y < -20 || y > h + 20) continue;

      const depthAlpha = Math.min(1, (3.15 - p.z) / 1.4) * Math.min(1, (p.z - 0.25) / 0.5);
      const twinkle = 0.65 + 0.35 * Math.sin(this.t * 2.2 + p.phase);
      const alpha = depthAlpha * twinkle * 0.42 * intensity;
      const r = Math.max(0.5, (p.size / p.z) * 1.15);
      const c = p.warm ? secondary : color;

      ctx.fillStyle = this.rgba(c, alpha);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fill();

      // Soft bokeh halo on near particles
      if (r > 1.6) {
        ctx.fillStyle = this.rgba(c, alpha * 0.22);
        ctx.beginPath();
        ctx.arc(x, y, r * 2.8, 0, TAU);
        ctx.fill();
      }
    }
  }
}

const stageCanvas = document.getElementById('fxStage3d');
if (stageCanvas) {
  new HoloStage3D(stageCanvas);
}
