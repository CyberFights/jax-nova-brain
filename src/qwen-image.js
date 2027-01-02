'use strict';
/** Qwen-Image via hosted API (DashScope OpenAI-compatible
 * /images/generations). Optional engine: own renderer + FLUX stay
 * fallbacks. Minor guard enforced before any call. */
function createQwenImageEngine(config = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const enabled = Boolean(config.enabled && config.apiKey);
  const state = { enabled, ready: enabled,
    model: config.model || 'qwen-image-3.5', mode: 'api', error: null };
  async function generate({ prompt, width = 1024, height = 1024, seed, nsfw, referencePng, referenceMime }) {
    if (!enabled) throw new Error('Qwen image not enabled');
    if (/\b(child|children|minor|underage|teen|kid|schoolgirl|schoolboy|loli|shota)\b/i.test(prompt)) {
      const e = new Error('Adults only.'); e.code = 'ADULTS_ONLY'; throw e;
    }
    const base = (config.apiUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/$/, '');
    const clamp = (v) => Math.min(2048, Math.max(256, Math.round(Number(v) || 1024)));
    const body = { model: state.model, prompt, n: 1,
      size: `${clamp(width)}x${clamp(height)}`,
      ...(seed != null && Number.isFinite(Number(seed))
        ? { seed: Math.min(2147483647, Math.max(0, Math.floor(Number(seed)))) } : {}) };
    if (referencePng) body.image =
      `data:${referenceMime || 'image/png'};base64,${referencePng.toString('base64')}`;
    const res = await fetchImpl(`${base}/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json',
        authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs || 180000),
    });
    if (!res.ok) throw new Error(`Qwen image HTTP ${res.status}: ${(await res.text()).slice(0, 240)}`);
    const data = await res.json();
    const item = (data.data || [])[0] || {};
    if (item.b64_json) return { png: Buffer.from(item.b64_json, 'base64'),
      seed: body.seed || null, engine: 'qwen-image' };
    if (item.url) {
      const img = await fetchImpl(item.url);
      if (!img.ok) throw new Error(`Qwen image download HTTP ${img.status}`);
      return { png: Buffer.from(await img.arrayBuffer()),
        seed: body.seed || null, engine: 'qwen-image' };
    }
    throw new Error('Qwen image returned no image');
  }
  return { generate, status: () => ({ ...state }) };
}
module.exports = { createQwenImageEngine };
