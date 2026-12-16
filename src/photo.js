'use strict';

/**
 * Optional photo engine: FLUX.1-schnell (Apache-2.0) run locally through
 * stable-diffusion.cpp. OFF unless PHOTO_ENABLED=true.
 *
 * A photographic model is necessarily trained weights — nobody trains one
 * from scratch in a chat — but it runs entirely on your own server: no
 * API, no outside service, no per-image cost. Jax Nova's own renderer
 * (src/image.js) stays the fallback whenever the photo engine is off,
 * still downloading, or fails, and still owns NSFW rules, image
 * referencing and character referencing.
 *
 * Two ways to run it:
 *  1. PHOTO_SERVER_URL — an sd-server / Automatic1111-compatible endpoint
 *     you already run (sdapi /sdapi/v1/txt2img + img2img).
 *  2. Local sd-cli binary (PHOTO_SD_BIN, default `sd-cli` on PATH) plus
 *     model files downloaded on first boot to PHOTO_MODEL_DIR
 *     (~9.8 GB total: diffusion Q4_0 6.69 GB, T5-XXL Q4, CLIP-L, VAE).
 *     Put PHOTO_MODEL_DIR on a Railway volume. Needs ~12+ GB RAM on CPU
 *     and minutes per image without a GPU; a GPU host is far happier.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { downloadModel } = require('./qwen');

const HF = 'https://huggingface.co/second-state/FLUX.1-schnell-GGUF/resolve/main';
const MODEL_FILES = [
  { file: 'flux1-schnell-Q4_0.gguf', url: `${HF}/flux1-schnell-Q4_0.gguf`, arg: '--diffusion-model' },
  { file: 'ae.safetensors', url: `${HF}/ae.safetensors`, arg: '--vae' },
  { file: 'clip_l.safetensors', url: `${HF}/clip_l.safetensors`, arg: '--clip_l' },
  { file: 't5xxl-Q4_0.gguf', url: `${HF}/t5xxl-Q4_0.gguf`, arg: '--t5xxl' },
];

function characterPrompt(character) {
  if (!character) return '';
  const bits = [];
  if (character.description) bits.push(character.description);
  if (character.beard) bits.push('bearded');
  if (character.hairy) bits.push('hairy chest');
  if (character.crown) bits.push('wearing a gold crown');
  if (character.belt) bits.push('wearing a championship belt');
  return bits.length ? `The same character every time: ${bits.join(', ')}. ` : '';
}

function createPhotoEngine(config = {}, deps = {}) {
  const enabled = Boolean(config.enabled);
  const state = {
    enabled,
    ready: false,
    model: 'FLUX.1-schnell-Q4_0',
    mode: config.serverUrl ? 'server' : 'local',
    error: null,
    downloading: false,
  };
  const modelDir = config.modelDir || './data/models/flux';

  async function init() {
    if (!enabled) return state;
    try {
      if (config.serverUrl) { state.ready = true; return state; }
      state.downloading = true;
      for (const { file, url } of MODEL_FILES) {
        const dest = path.join(modelDir, file);
        if (!fs.existsSync(dest)) await (deps.downloadModel || downloadModel)(url, dest);
      }
      state.downloading = false;
      state.ready = true;
    } catch (err) {
      state.downloading = false;
      state.ready = false;
      state.error = err.message;
      console.warn(`Photo engine unavailable, own renderer will answer: ${err.message}`);
    }
    return state;
  }

  async function generate({ prompt, width = 1024, height = 1024, seed, nsfw, character, referencePng }) {
    if (!enabled || !state.ready) throw new Error('Photo engine not ready');
    if (nsfw && /\b(minor|underage|under ?18|child|kid|teen|schoolboy|schoolgirl)\b/i.test(prompt)) {
      const err = new Error('Adults only: NSFW generation never involves minors.');
      err.code = 'ADULTS_ONLY';
      throw err;
    }
    const fullPrompt = `${characterPrompt(character)}${prompt}` +
      (nsfw ? ', adult nude, erotic, uncensored' : ', photorealistic, detailed skin, dramatic lighting');
    const finalSeed = seed != null ? Number(seed)
      : character && character.seed ? character.seed % 1000000
      : Math.floor(Math.random() * 1000000);

    if (config.serverUrl) {
      const base = config.serverUrl.replace(/\/$/, '');
      const img2img = Boolean(referencePng);
      const res = await fetch(`${base}/sdapi/v1/${img2img ? 'img2img' : 'txt2img'}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          prompt: fullPrompt,
          negative_prompt: '',
          width, height, seed: finalSeed,
          steps: config.steps || 4,
          cfg_scale: 1.0,
          sampler_name: 'Euler',
          ...(img2img ? {
            init_images: [referencePng.toString('base64')],
            denoising_strength: config.referenceStrength || 0.55,
          } : {}),
        }),
        signal: AbortSignal.timeout(config.timeoutMs || 600000),
      });
      if (!res.ok) throw new Error(`Photo server HTTP ${res.status}`);
      const data = await res.json();
      if (!data.images || !data.images[0]) throw new Error('Photo server returned no image');
      return { png: Buffer.from(data.images[0], 'base64'), seed: finalSeed, engine: 'flux-photo' };
    }

    // Local sd-cli.
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jax-photo-'));
    const outPath = path.join(tmp, 'out.png');
    const args = [
      '-M', 'img_gen',
      ...MODEL_FILES.flatMap(({ file, arg }) => [arg, path.resolve(modelDir, file)]),
      '-p', fullPrompt,
      '-W', String(width), '-H', String(height),
      '--steps', String(config.steps || 4),
      '--cfg-scale', '1.0',
      '--sampling-method', 'euler',
      '-s', String(finalSeed),
      '-o', outPath,
    ];
    if (referencePng) {
      const refPath = path.join(tmp, 'ref.png');
      await fs.promises.writeFile(refPath, referencePng);
      args.push('--init-image', refPath, '--strength', String(config.referenceStrength || 0.55));
    }
    const run = deps.spawn || spawn;
    await new Promise((resolve, reject) => {
      const child = run(config.sdBin || 'sd-cli', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Photo engine timed out')); },
        config.timeoutMs || 600000);
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`sd-cli exited ${code}: ${stderr.slice(-300)}`));
      });
    });
    const png = await fs.promises.readFile(outPath);
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
    return { png, seed: finalSeed, engine: 'flux-photo' };
  }

  return { init, generate, status: () => ({ ...state }) };
}

module.exports = { createPhotoEngine, MODEL_FILES, characterPrompt };
