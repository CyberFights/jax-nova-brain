'use strict';
/** Qwen/Wan video generation via DashScope async API.
 * POST /api/v1/services/aigc/video-generation/video-synthesis
 * (X-DashScope-Async: enable) -> task_id; poll GET /api/v1/tasks/<id>
 * -> output.video_url. Reference image = first frame (img_url,
 * data URL accepted). Region hosts walked like the image engine.
 * Hosted Wan is content-filtered: NSFW video is refused here with a
 * clear error (no local video engine wired yet). Minors blocked. */
function createQwenVideoEngine(config = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const enabled = Boolean(config.enabled && config.apiKey);
  const state = { enabled, ready: enabled,
    model: config.model || 'wan2.6-i2v-flash',
    t2vModel: config.t2vModel || 'wan2.6-t2v',
    r2vModel: config.r2vModel || 'wan2.7-r2v',
    mode: 'api', error: null };
  const tasks = new Map(); // task_id -> host

  function hosts() {
    const list = [];
    const push = (h) => { if (h && !list.includes(h)) list.push(h); };
    if (config.apiUrl) { try { push(new URL(config.apiUrl).origin); } catch { /* ignore */ } }
    push('https://dashscope.aliyuncs.com');
    push('https://dashscope-intl.aliyuncs.com');
    return list;
  }
  async function submit({ prompt, referencePng, referenceMime, references, duration, resolution }) {
    if (!enabled) throw new Error('Qwen video not enabled');
    if (/\b(child|children|minor|underage|teen|kid|schoolgirl|schoolboy|loli|shota)\b/i.test(prompt)) {
      const e = new Error('Adults only.'); e.code = 'ADULTS_ONLY'; throw e;
    }
    if (/\b(nsfw|nude|naked|erotic)\b/i.test(prompt)) {
      const e = new Error('Hosted Wan is content-filtered — NSFW video cannot run there, and no local video engine is wired yet.');
      e.code = 'NSFW_HOSTED'; throw e;
    }
    const refs = (references && references.length)
      ? references : (referencePng ? [{ png: referencePng, mime: referenceMime }] : []);
    let body;
    if (refs.length > 1) {
      // Wan 2.7 reference-to-video: media array, up to 5 entities.
      body = { model: state.r2vModel,
        input: { prompt: String(prompt).slice(0, 1500),
          media: refs.slice(0, 5).map((r) => ({ type: 'reference_image',
            url: `data:${r.mime || 'image/png'};base64,${r.png.toString('base64')}` })) },
        parameters: { resolution: resolution || '720P', duration: duration || 5 } };
    } else if (refs.length === 1) {
      body = { model: state.model,
        input: { prompt: String(prompt).slice(0, 1500),
          img_url: `data:${refs[0].mime || 'image/png'};base64,${refs[0].png.toString('base64')}` },
        parameters: { resolution: resolution || '720P', duration: duration || 5 } };
    } else {
      body = { model: state.t2vModel,
        input: { prompt: String(prompt).slice(0, 1500) },
        parameters: { size: '1280*720', duration: duration || 5 } };
    }
    let lastErr = null;
    for (const host of hosts()) {
      try {
        const res = await fetchImpl(`${host}/api/v1/services/aigc/video-generation/video-synthesis`, {
          method: 'POST',
          headers: { 'content-type': 'application/json',
            authorization: `Bearer ${config.apiKey}`, 'x-dashscope-async': 'enable' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60000) });
        if (!res.ok) { const e = new Error(`Qwen video HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
          e.status = res.status; throw e; }
        const data = await res.json();
        const taskId = data.output && data.output.task_id;
        if (!taskId) throw new Error(`No task_id: ${JSON.stringify(data).slice(0, 200)}`);
        tasks.set(taskId, host);
        return { task_id: taskId, status: (data.output && data.output.task_status) || 'PENDING',
          model: body.model, engine: 'qwen-video' };
      } catch (err) { lastErr = err; }
    }
    throw lastErr || new Error('Qwen video submit failed');
  }
  async function poll(taskId) {
    const host = tasks.get(taskId) || hosts()[0];
    const res = await fetchImpl(`${host}/api/v1/tasks/${encodeURIComponent(taskId)}`, {
      headers: { authorization: `Bearer ${config.apiKey}` },
      signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`Qwen video poll HTTP ${res.status}`);
    const data = await res.json();
    const out = data.output || {};
    return { task_id: taskId, status: out.task_status || 'UNKNOWN',
      video_url: out.video_url || null,
      message: out.message || null, engine: 'qwen-video' };
  }
  return { submit, poll, status: () => ({ ...state }) };
}
module.exports = { createQwenVideoEngine };
