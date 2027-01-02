'use strict';

const { DEFAULT_PERSONALITY } = require('./default-personality');

function int(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
function floatIn(value, fallback, min, max) {
  const n = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}
function bool(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'y', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'n', 'off'].includes(s)) return false;
  return fallback;
}

/**
 * One config for the whole AI. The brain is built into this project
 * (src/brain.js) — it does not depend on any pre-existing AI.
 */
function loadConfig(env = process.env) {
  return {
    port: int(env.PORT, 8080),
    bodyLimitBytes: int(env.REQUEST_BODY_LIMIT_BYTES, 1024 * 1024),
    agentApiKey: env.AGENT_API_KEY || '',
    adminPassword: env.ADMIN_PASSWORD || '',
    defaultSystemPrompt: env.DEFAULT_SYSTEM_PROMPT || DEFAULT_PERSONALITY,
    // Existing-database knowledge source (read-only), e.g. Male Cyber
    // Fighters. KNOWLEDGE_MONGODB_URI turns it on.
    // Optional Qwen engine (off by default; own brain is the fallback).
    qwen: {
      enabled: bool(env.QWEN_ENABLED, false),
      modelUrl: env.QWEN_MODEL_URL || '',
      modelPath: env.QWEN_MODEL_PATH || './data/models/Huihui-Qwen3.5-9B-abliterated.Q4_K_M.gguf',
      serverUrl: env.QWEN_SERVER_URL || '',
      apiKey: env.QWEN_API_KEY || env.DASHSCOPE_API_KEY || '',
      apiUrl: env.QWEN_API_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiModel: env.QWEN_MODEL || 'qwen-plus',
      contextSize: int(env.QWEN_CONTEXT_SIZE, 4096),
      maxTokens: int(env.QWEN_MAX_TOKENS, 512),
      temperature: Number(env.QWEN_TEMPERATURE) || 0.8,
      timeoutMs: int(env.QWEN_TIMEOUT_MS, 120000),
    },
    // Mistral teacher (temporary bridge, off by default): Wrestle-ai
    // answers, pairs train the own brain. TEACHER_ENABLED=true +
    // WRESTLE_AI_URL=https://your-wrestle-ai.up.railway.app
    teacher: {
      enabled: bool(env.TEACHER_ENABLED, false),
      url: env.WRESTLE_AI_URL || env.TEACHER_URL || '',
      apiKey: env.TEACHER_API_KEY || '',
      timeoutMs: int(env.TEACHER_TIMEOUT_MS, 9000),
      // Merged wrestle_chat: direct Mistral when the key is set
      // (same key Wrestle-ai uses), Wrestle-ai hop otherwise.
      mistralApiKey: env.MISTRAL_API_KEY || '',
      mistralModel: env.MISTRAL_MODEL || '',
    },
    // Optional photo engine (FLUX.1-schnell local, off by default).
    dataset: {
      repo: env.DATASET_REPO || 'rectangleworm/real_photos_ref',
      dir: env.DATASET_DIR || './data/dataset',
    },
    photo: {
      enabled: bool(env.PHOTO_ENABLED, false),
      serverUrl: env.PHOTO_SERVER_URL || '',
      sdBin: env.PHOTO_SD_BIN || 'sd-cli',
      modelDir: env.PHOTO_MODEL_DIR || './data/models/flux',
      steps: int(env.PHOTO_STEPS, 4),
      referenceStrength: Number(env.PHOTO_REFERENCE_STRENGTH) || 0.55,
      timeoutMs: int(env.PHOTO_TIMEOUT_MS, 600000),
    },
    qwenVideo: {
      enabled: bool(env.QWEN_VIDEO_ENABLED, Boolean(env.QWEN_API_KEY || env.DASHSCOPE_API_KEY)),
      apiKey: env.QWEN_API_KEY || env.DASHSCOPE_API_KEY || '',
      apiUrl: env.QWEN_VIDEO_API_URL || env.QWEN_API_URL || '',
      model: env.QWEN_VIDEO_MODEL || 'wan2.6-i2v-flash',
      t2vModel: env.QWEN_VIDEO_T2V_MODEL || 'wan2.6-t2v',
    },
    qwenImage: {
      enabled: bool(env.QWEN_IMAGE_ENABLED, Boolean(env.QWEN_API_KEY || env.DASHSCOPE_API_KEY)),
      apiKey: env.QWEN_API_KEY || env.DASHSCOPE_API_KEY || '',
      // Image endpoint may live on a workspace/regional host separate
      // from chat; QWEN_IMAGE_API_URL wins when set.
      apiUrl: env.QWEN_IMAGE_API_URL || env.QWEN_API_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      // Compatible-mode image API only accepts versioned model IDs
      // (qwen-image-3.5 / 3.0 / 2.1 series); plain 'qwen-image' 400s.
      model: env.QWEN_IMAGE_MODEL || 'qwen-image-3.5',
      timeoutMs: int(env.QWEN_IMAGE_TIMEOUT_MS, 180000),
    },
    research: {
      enabled: bool(env.RESEARCH_ENABLED, true),
      auto: bool(env.RESEARCH_AUTO, true),
      maxPages: int(env.RESEARCH_MAX_PAGES, 6),
      timeoutMs: int(env.RESEARCH_TIMEOUT_MS, 12000),
      rapidApiKey: env.RAPIDAPI_KEY || '',
    },
    deepl: {
      // DeepL free API key (deepl.com/pro-api); env only, never stored.
      apiKey: env.DEEPL_API_KEY || '',
    },
    eleven: {
      // Same ElevenLabs voice as CyberFights/jax-nova; env only.
      key: env.ELEVENLABS_API_KEY || env.ELEVEN_LABS_API_KEY || '',
      voiceId: env.ELEVENLABS_VOICE_ID || '',
      model: env.ELEVENLABS_MODEL || 'eleven_turbo_v2_5',
      sttModel: env.ELEVENLABS_STT_MODEL || 'scribe_v2',
    },
    knowledge: {
      uri: env.KNOWLEDGE_MONGODB_URI || '',
      db: env.KNOWLEDGE_MONGODB_DB || '',
      collections: (env.KNOWLEDGE_COLLECTIONS || '')
        .split(',').map((c) => c.trim()).filter(Boolean),
      maxDocs: int(env.KNOWLEDGE_MAX_DOCS, 500),
      refreshMs: int(env.KNOWLEDGE_REFRESH_MS, 300000),
    },

    // The brain is built in (src/brain.js). No provider, no API key,
    // no network. BRAIN_FILE is where what it learns is stored.
    brain: {
      file: env.BRAIN_FILE || './data/brain.json',
      mongoUri: env.MONGODB_URI || env.MONGO_URL || env.MONGO_PUBLIC_URL || '',
      mongoDb: env.MONGO_DB_NAME || env.MONGODB_DB || '', // '' = db in URL, else wrestling_bot (Wrestle-ai paths)
      creativity: floatIn(env.BRAIN_CREATIVITY, 0.7, 0, 1),
      maxTokens: int(env.AI_MAX_TOKENS, 250),
      personaMaxTokens: int(env.PERSONA_CHAT_MAX_TOKENS, 800),
    },

    memory: {
      historyLimit: int(env.MODEL_HISTORY_LIMIT, 10),
      charLimit: int(env.MODEL_MEMORY_CHAR_LIMIT, 6000),
      file: env.MEMORY_FILE || './data/memory.json',
      mongoUri: env.MONGODB_URI || env.MONGO_URL || env.MONGO_PUBLIC_URL || '',
      mongoDb: env.MONGO_DB_NAME || env.MONGODB_DB || '', // '' = db in URL, else wrestling_bot (Wrestle-ai paths)
    },

    autonomy: {
      enabled: bool(env.AUTONOMY_ENABLED, true),
      intervalMs: int(env.AUTONOMY_INTERVAL_MS, 6 * 3600000),
      dailyCap: int(env.AUTONOMY_DAILY_CAP, 4),
      webhookUrl: env.DISCORD_WEBHOOK_URL || '',
      rapidApiKey: env.RAPIDAPI_KEY || '',
      topics: (env.AUTONOMY_TOPICS || '').split(',').map((t) => t.trim()).filter(Boolean),
    },
    agent: {
      workspace: env.AGENT_WORKSPACE || './data/agent-workspace',
      maxSteps: int(env.AGENT_MAX_STEPS, 8),
      codeTimeoutMs: int(env.AGENT_CODE_TIMEOUT_MS, 10000),
      rapidApiKey: env.RAPIDAPI_KEY || '',
    },
    // Code test-and-fix endpoint (POST /api/code/fix). Bearer agent
    // key required like every API route; CODE_FIX_ADMIN_ONLY=true
    // additionally requires the admin password (breaks BDFD use
    // unless the header is added there too).
    codeFix: {
      timeoutMs: int(env.CODE_FIX_TIMEOUT_MS, 5000),
      maxAttempts: int(env.CODE_FIX_MAX_ATTEMPTS, 3),
      adminOnly: bool(env.CODE_FIX_ADMIN_ONLY, false),
      pythonBin: env.CODE_FIX_PYTHON_BIN || 'python3',
      // BDFD's $httpPost times out at 35s (wiki changelog), so
      // format=text requests get a hard server-side budget well
      // under that: fix rounds stop and the validator error +
      // code return instead of hanging into BDFD silence.
      textBudgetMs: int(env.CODE_FIX_TEXT_BUDGET_MS, 25000),
    },
    humanizeDefault: bool(env.RESPONSE_HUMANIZER_ENABLED, true),
  };
}

module.exports = { loadConfig, int, floatIn, bool };
