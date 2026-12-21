'use strict';
/**
 * Direct Mistral client, merged from Wrestle-ai's mistralClient.js
 * (JJ's ask, 2026-12-21) so teacher mode skips the Wrestle-ai hop:
 * BDFD -> jax-nova-brain -> Mistral, instead of through Wrestle-ai.
 * Same defaults Wrestle-ai uses: Large 3, 250 max tokens,
 * temperature 0.9, top_p 0.95. Zero dependencies (fetch).
 * Errors never carry the API key.
 */
const DEFAULT_URL = 'https://api.mistral.ai/v1/chat/completions';
const DEFAULT_MODEL = 'mistral-large-2512';
const RETRYABLE = new Set([408, 409, 425, 429, 499, 500, 502, 503, 504]);

function createMistral(config = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const apiKey = config.apiKey || '';
  const model = config.model || DEFAULT_MODEL;
  const url = config.url || DEFAULT_URL;
  async function chat(messages, opts = {}) {
    if (!apiKey) return null;
    const deadline = Date.now() + (opts.timeoutMs || config.timeoutMs || 9000);
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = deadline - Date.now();
      if (left <= 500) return null;
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json',
            authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            messages,
            max_tokens: opts.maxTokens || config.maxTokens || 250,
            temperature: config.temperature == null ? 0.9 : config.temperature,
            top_p: config.topP == null ? 0.95 : config.topP,
          }),
          signal: AbortSignal.timeout(left),
        });
        if (!res.ok) {
          // One fast retry on transient statuses only, and only if
          // plenty of deadline remains — a slow retry is worse than
          // the own-brain fallback in a live room.
          if (RETRYABLE.has(res.status) && attempt === 0 &&
              deadline - Date.now() > 4000) continue;
          return null;
        }
        const data = await res.json();
        const reply = data && data.choices && data.choices[0] &&
          data.choices[0].message && data.choices[0].message.content;
        return String(reply || '').trim() || null;
      } catch { return null; }
    }
    return null;
  }
  return { chat, configured: Boolean(apiKey), model };
}
module.exports = { createMistral, DEFAULT_MODEL };
