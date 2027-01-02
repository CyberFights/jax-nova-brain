'use strict';

/**
 * Optional Qwen engine: Huihui-Qwen3.5-9B-abliterated.Q4_K_M.gguf
 * (Alibaba Qwen3.5-9B with refusals removed, Apache-2.0), run locally
 * through node-llama-cpp. OFF unless QWEN_ENABLED=true.
 *
 * JJ's rule stands: Jax Nova's own brain is the AI. Qwen is only an
 * optional engine for open-ended chat. Memory, database knowledge,
 * personas, battles and learning stay with the own brain, which also
 * answers whenever Qwen is off, still downloading, or fails.
 *
 * The model file (~5.6 GB) is NOT bundled. On first boot with
 * QWEN_ENABLED=true it downloads from Hugging Face to QWEN_MODEL_PATH
 * (put that on a Railway volume, e.g. /app/data/models/...), then loads.
 * Needs roughly 7-8 GB RAM. Alternatively point QWEN_SERVER_URL at an
 * already-running llama-server / Ollama OpenAI-compatible endpoint and
 * nothing downloads or loads in-process.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_MODEL_URL =
  'https://huggingface.co/mradermacher/Huihui-Qwen3.5-9B-abliterated-GGUF/resolve/main/Huihui-Qwen3.5-9B-abliterated.Q4_K_M.gguf';
const MODEL_NAME = 'Huihui-Qwen3.5-9B-abliterated.Q4_K_M.gguf';

async function downloadModel(url, dest, log = console.log) {
  await fs.promises.mkdir(path.dirname(path.resolve(dest)), { recursive: true });
  const part = `${dest}.part`;
  log(`Qwen engine: downloading model (~5.6 GB) to ${dest} ...`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`Model download failed: HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  let received = 0;
  let lastLogged = 0;
  const out = fs.createWriteStream(part);
  try {
    for await (const chunk of res.body) {
      received += chunk.length;
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      if (total && received - lastLogged > total / 10) {
        lastLogged = received;
        log(`Qwen engine: download ${Math.round((received / total) * 100)}%`);
      }
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  } catch (err) {
    out.destroy();
    throw err;
  }
  await fs.promises.rename(part, dest);
  log(`Qwen engine: model downloaded (${(received / 1e9).toFixed(2)} GB).`);
}

function createQwenEngine(config = {}, deps = {}) {
  const enabled = Boolean(config.enabled);
  const state = {
    enabled,
    ready: false,
    model: MODEL_NAME,
    mode: config.apiKey ? 'api' : config.serverUrl ? 'server' : 'local',
    error: null,
    downloading: false,
  };
  let session = null;
  let queue = Promise.resolve();

  async function init() {
    if (!enabled) return state;
    try {
      if (config.apiKey) { state.ready = true; state.model = config.apiModel || 'qwen-plus'; return state; }
      if (config.serverUrl) {
        state.ready = true;
        return state;
      }
      const modelPath = config.modelPath || './data/models/' + MODEL_NAME;
      if (!fs.existsSync(modelPath)) {
        state.downloading = true;
        await (deps.downloadModel || downloadModel)(config.modelUrl || DEFAULT_MODEL_URL, modelPath);
        state.downloading = false;
      }
      let llamaCpp;
      try {
        llamaCpp = deps.llamaCpp || await import('node-llama-cpp');
      } catch {
        throw new Error('node-llama-cpp is not installed. Run: npm install node-llama-cpp');
      }
      const llama = await llamaCpp.getLlama();
      const model = await llama.loadModel({ modelPath: path.resolve(modelPath) });
      const context = await model.createContext({ contextSize: config.contextSize || 4096 });
      session = new llamaCpp.LlamaChatSession({
        contextSequence: context.getSequence(),
        systemPrompt: config.systemPrompt || undefined,
      });
      state.ready = true;
    } catch (err) {
      state.downloading = false;
      state.ready = false;
      state.error = err.message;
      console.warn(`Qwen engine unavailable, own brain will answer: ${err.message}`);
    }
    return state;
  }

  async function generate({ system, history = [], message }) {
    if (!enabled || !state.ready) throw new Error('Qwen engine not ready');
    const run = queue.then(async () => {
      if (config.apiKey || config.serverUrl) {
        const base = config.apiKey
          ? (config.apiUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/$/, '')
          : `${config.serverUrl.replace(/\/$/, '')}/v1`;
        const res = await (deps.fetchImpl || fetch)(`${base}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json',
            ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
          body: JSON.stringify({
            model: config.apiKey ? (config.apiModel || 'qwen-plus') : 'qwen',
            messages: [
              ...(system ? [{ role: 'system', content: system }] : []),
              ...history,
              { role: 'user', content: message },
            ],
            max_tokens: config.maxTokens || 512,
            temperature: config.temperature == null ? 0.8 : config.temperature,
          }),
          signal: AbortSignal.timeout(config.timeoutMs || 120000),
        });
        if (!res.ok) throw new Error(`Qwen ${config.apiKey ? 'API' : 'server'} HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
        const data = await res.json();
        const text = data.choices && data.choices[0] && data.choices[0].message.content;
        if (!text) throw new Error('Qwen server returned no text');
        return text.trim();
      }
      // Local session keeps its own history; reset per call and feed ours,
      // so per-user memory stays owned by Jax Nova's store, not the model.
      const prompt = [
        system ? `[System: ${system}]` : '',
        ...history.map((m) => `${m.role === 'assistant' ? 'Jax Nova' : 'User'}: ${m.content}`),
        `User: ${message}`,
      ].filter(Boolean).join('\n');
      const text = await session.prompt(prompt, {
        maxTokens: config.maxTokens || 512,
        temperature: config.temperature == null ? 0.8 : config.temperature,
      });
      if (typeof session.resetChatHistory === 'function') session.resetChatHistory();
      return String(text || '').trim();
    });
    queue = run.catch(() => {});
    return Promise.race([
      run,
      new Promise((_, reject) => setTimeout(
        () => reject(new Error('Qwen engine timed out')), config.timeoutMs || 120000,
      ).unref()),
    ]);
  }

  return { init, generate, status: () => ({ ...state }) };
}

module.exports = { createQwenEngine, downloadModel, DEFAULT_MODEL_URL, MODEL_NAME };
