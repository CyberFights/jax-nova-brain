'use strict';

/**
 * Failsafe: when anything errors, Jax Nova responds with what the error
 * is, where it happened, and recommended ways to fix it — instead of a
 * dead request or a silent crash. Secrets are redacted before anything
 * is reported.
 */

function redact(text) {
  return String(text || '')
    .replace(/(mongodb(?:\+srv)?:\/\/)[^@\s]+@/gi, '$1***@')
    .replace(/(https?:\/\/)[^@\s/]+@/gi, '$1***@')
    .replace(/\b(api[_-]?key|token|secret|password|authorization)\b\s*[:=]\s*\S+/gi, '$1=***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .slice(0, 600);
}

function whereFromStack(err) {
  const stack = String(err && err.stack || '');
  for (const line of stack.split('\n').slice(1)) {
    const m = /at\s+(?:async\s+)?([^\s(]+)?\s*\(?([^()\s]+):(\d+):(\d+)\)?/.exec(line.trim());
    if (m && !m[2].startsWith('node:')) {
      const file = m[2].replace(/^.*\/(jax-nova\/)/, '$1');
      return `${file}:${m[3]}${m[1] ? ` in ${m[1]}` : ''}`;
    }
  }
  return 'unknown location';
}

const FIX_RULES = [
  [/ECONNREFUSED|connect.*refused/i, [
    'The service it tried to reach is not running or not reachable — check the URL/port in your environment variables.',
    'If this is MongoDB, confirm the MongoDB service is running and MONGODB_URI points at it (on Railway: ${{MongoDB.MONGO_URL}} in the same project).',
  ]],
  [/mongo|MongoServer|authentication failed/i, [
    'Check MONGODB_URI / KNOWLEDGE_MONGODB_URI are correct and the database user/password match.',
    'Confirm the database name (MONGODB_DB / KNOWLEDGE_MONGODB_DB) exists — check /health and /sources after fixing.',
  ]],
  [/EADDRINUSE|address already in use/i, [
    'Another process is already using that port — stop it, or set PORT to a free port.',
    'On Railway, do not hardcode PORT; let Railway assign it.',
  ]],
  [/MODULE_NOT_FOUND|Cannot find module/i, [
    'A dependency is missing — run npm install (Railway does this on deploy; check the build logs).',
    'If it names mongodb or node-llama-cpp, those are optional: either install them or unset MONGODB_URI / QWEN_ENABLED.',
  ]],
  [/ENOSPC|no space/i, [
    'The disk/volume is full — Qwen (~5.6 GB) and FLUX (~9.8 GB) models are the usual culprits. Grow the volume or delete unused models from data/models.',
  ]],
  [/EACCES|EPERM|permission denied/i, [
    'The process cannot write where it needs to — check the volume mount path (/app/data) and its permissions.',
  ]],
  [/ENOENT|no such file/i, [
    'A file it expected is missing — check the path in the error, and that model/data files are on the volume, not just in the repo.',
  ]],
  [/timeout|timed out|aborted/i, [
    'Something took too long — check network access from the host (research/Qwen/photo downloads need direct internet).',
    'Raise the matching timeout variable (RESEARCH_TIMEOUT_MS, QWEN_TIMEOUT_MS, PHOTO_TIMEOUT_MS) if the service is just slow.',
  ]],
  [/fetch failed|ENOTFOUND|EAI_AGAIN|network/i, [
    'Network lookup/connection failed — confirm the host has internet access and DNS works.',
    'For research, set RESEARCH_ENABLED=false to run fully offline until networking is fixed.',
  ]],
  [/401|403|unauthorized|forbidden/i, [
    'Authentication was rejected — check AGENT_API_KEY matches what the client sends, or the access code/credentials for the service named.',
  ]],
  [/invalid json|unexpected token|json.*parse/i, [
    'The request body was not valid JSON — send the complete object as JSON; do not concatenate message text into it.',
  ]],
  [/qwen|llama|gguf/i, [
    'Check QWEN_ENABLED, that the model finished downloading to QWEN_MODEL_PATH on a volume, and that the host has ~7-8 GB RAM.',
    'Set QWEN_ENABLED=false to fall back to the own brain while you fix it.',
  ]],
  [/flux|sd-cli|photo/i, [
    'Check PHOTO_ENABLED, the sd-cli binary (Dockerfile.photo), model files in PHOTO_MODEL_DIR, and ~12+ GB RAM.',
    'Set PHOTO_ENABLED=false to fall back to the built-in renderer while you fix it.',
  ]],
  [/out of memory|heap|allocation failed/i, [
    'The host ran out of RAM — raise the service memory, or disable QWEN_ENABLED / PHOTO_ENABLED, which are the heavy engines.',
  ]],
];

function describeError(err, context = '') {
  const what = redact(err && err.message ? err.message : String(err));
  const code = err && err.code ? String(err.code) : '';
  const where = whereFromStack(err);
  let fixes = [];
  for (const [pattern, suggestions] of FIX_RULES) {
    if (pattern.test(`${code} ${what}`)) { fixes = suggestions; break; }
  }
  if (!fixes.length) {
    fixes = [
      'Check the server logs around this timestamp for the full stack trace.',
      'Restart the service; if it repeats on the same request, the input or config named above is the trigger.',
      'Check /health — it reports brain, storage, Qwen, photo and research status.',
    ];
  }
  const response =
    `Something broke on my end, so here's exactly what happened. ` +
    `Error: ${what}${code ? ` (${code})` : ''}. ` +
    `Where: ${where}${context ? `, while handling ${context}` : ''}. ` +
    `Recommended fixes: ${fixes.map((f, i) => `${i + 1}) ${f}`).join(' ')}`;
  return { what, code: code || undefined, where, context: context || undefined, fixes, response };
}

/** Keep the process alive on stray async errors, reporting them. */
function installProcessFailsafe(logger = console) {
  if (installProcessFailsafe.done) return;
  installProcessFailsafe.done = true;
  process.on('unhandledRejection', (err) => {
    logger.error('[failsafe] unhandled rejection:', describeError(err, 'background work').response);
  });
  process.on('uncaughtException', (err) => {
    logger.error('[failsafe] uncaught exception:', describeError(err, 'background work').response);
  });
}

module.exports = { describeError, installProcessFailsafe, redact };
