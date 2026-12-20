'use strict';
/**
 * Mistral teacher mode (JJ's pick, temporary bridge): his existing
 * Wrestle-ai endpoint answers while every message+reply pair trains
 * the own brain, tagged 'mistral-teacher' so it can be forgotten in
 * one click. Off by default; own brain answers whenever the teacher
 * is off, unreachable, or slow. Flip TEACHER_ENABLED off and he is
 * fully independent again, keeping everything he learned.
 */
function createTeacher(config = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const enabled = Boolean(config.enabled && config.url);
  async function ask(userId, message) {
    if (!enabled) return null;
    const base = String(config.url).replace(/\/+$/, '');
    const endpoint = /\/wrestling_chat$/.test(base) ? base : `${base}/wrestling_chat`;
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json',
          ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
        body: JSON.stringify({ user_id: userId, message }),
        signal: AbortSignal.timeout(config.timeoutMs || 20000),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const reply = String(data.response || data.reply || '').trim();
      return reply || null;
    } catch { return null; }
  }
  return { ask, status: () => ({ enabled, configured: Boolean(config.url) }) };
}
module.exports = { createTeacher };
