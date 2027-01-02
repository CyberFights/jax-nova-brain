'use strict';
/** Qwen-Image via hosted API. Two routes:
 * 1. OpenAI-compatible /images/generations — needs a workspace MaaS
 *    domain ({WorkspaceId}.<region>.maas.aliyuncs.com); the generic
 *    dashscope host 404s it.
 * 2. DashScope native multimodal-generation on the generic host —
 *    works with a plain DashScope key, no workspace id.
 * Route 2 is tried automatically when route 1 returns 404.
 * Own renderer + FLUX stay fallbacks. Minors hard-blocked first. */
function createQwenImageEngine(config = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const enabled = Boolean(config.enabled && config.apiKey);
  const state = { enabled, ready: enabled,
    model: config.model || 'qwen-image-3.5', mode: 'api', error: null };

  function nativeUrl() {
    if (config.imageApiUrl) return config.imageApiUrl;
    const base = (config.apiUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1')
      .replace(/\/compatible-mode\/v1\/?$/, '');
    return `${base}/api/v1/services/aigc/multimodal-generation/generation`;
  }
  async function download(url) {
    const img = await fetchImpl(url);
    if (!img.ok) throw new Error(`Qwen image download HTTP ${img.status}`);
    return Buffer.from(await img.arrayBuffer());
  }
  async function viaCompatible({ prompt, width, height, seed, referencePng, referenceMime }) {
    const base = (config.apiUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/$/, '');
    const url = config.imageApiUrl && config.imageApiUrl.includes('/images/generations')
      ? config.imageApiUrl : `${base}/images/generations`;
    const body = { model: state.model, prompt, n: 1,
      size: `${Math.round(width)}x${Math.round(height)}`,
      ...(seed != null ? { seed: Math.max(0, Number(seed) || 0) } : {}) };
    const refs = (arguments[0].references && arguments[0].references.length)
      ? arguments[0].references : null;
    if (refs) body.image = refs.slice(0, 10).map((r) =>
      `data:${r.mime || 'image/png'};base64,${r.png.toString('base64')}`);
    else if (referencePng) body.image = `data:${referenceMime || 'image/png'};base64,${referencePng.toString('base64')}`;
    const res = await fetchImpl(url, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(config.timeoutMs || 180000) });
    if (!res.ok) { const e = new Error(`Qwen image HTTP ${res.status}: ${(await res.text()).slice(0, 240)}`);
      e.status = res.status; throw e; }
    const data = await res.json();
    const item = (data.data || [])[0] || {};
    if (item.b64_json) return Buffer.from(item.b64_json, 'base64');
    if (item.url) return download(item.url);
    throw new Error('Qwen image returned no image');
  }
  async function viaNative({ prompt, width, height, seed, referencePng, referenceMime }) {
    const content = [];
    if (referencePng) content.push({ image: `data:${referenceMime || 'image/png'};base64,${referencePng.toString('base64')}` });
    content.push({ text: prompt });
    const body = { model: state.model,
      input: { messages: [{ role: 'user', content }] },
      parameters: { size: `${Math.round(width)}*${Math.round(height)}`, n: 1,
        ...(seed != null ? { seed: Math.max(0, Number(seed) || 0) } : {}) } };
    const res = await fetchImpl(nativeUrl(), { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(config.timeoutMs || 180000) });
    if (!res.ok) throw new Error(`Qwen image (native) HTTP ${res.status}: ${(await res.text()).slice(0, 240)}`);
    const data = await res.json();
    const parts = (((data.output || {}).choices || [])[0] || {}).message?.content || [];
    const img = parts.find((p) => p.image);
    if (img) return download(img.image);
    throw new Error(`Qwen image (native) returned no image: ${JSON.stringify(data).slice(0, 200)}`);
  }
  function hostCandidates() {
    // null = the configured apiUrl untouched; then the two region
    // origins (a key belongs to exactly one region).
    const origins = [null];
    for (const h of ['https://dashscope.aliyuncs.com', 'https://dashscope-intl.aliyuncs.com']) {
      let origin = null;
      try { origin = new URL(config.apiUrl || '').origin; } catch { /* ignore */ }
      if (origin !== h) origins.push(h);
    }
    return origins;
  }
  async function generate(opts) {
    if (!enabled) throw new Error('Qwen image not enabled');
    if (/\b(child|children|minor|underage|teen|kid|schoolgirl|schoolboy|loli|shota)\b/i.test(opts.prompt)) {
      const e = new Error('Adults only.'); e.code = 'ADULTS_ONLY'; throw e;
    }
    // A DashScope key belongs to one region: a 401/404 on one host
    // means try the next region host (CN vs Intl) before giving up.
    let lastErr = null;
    for (const host of hostCandidates()) {
      const saved = config.apiUrl;
      if (host) config.apiUrl = `${host}/compatible-mode/v1`;
      try {
        const png = await viaCompatible(opts);
        config.apiUrl = saved;
        return { png, seed: opts.seed ?? null, engine: 'qwen-image' };
      } catch (err) {
        lastErr = err;
        if (err.status === 404) {
          try {
            const png = await viaNative(opts);
            config.apiUrl = saved;
            return { png, seed: opts.seed ?? null, engine: 'qwen-image' };
          } catch (err2) { lastErr = err2; }
        }
        config.apiUrl = saved;
        console.warn(`Qwen image on ${host || 'configured host'} failed (${lastErr.message.slice(0, 80)}) — trying next region`);
      }
    }
    throw lastErr || new Error('Qwen image failed on all region hosts');
  }
  return { generate, status: () => ({ ...state }) };
}
module.exports = { createQwenImageEngine };
