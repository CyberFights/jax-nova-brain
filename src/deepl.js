'use strict';

/**
 * DeepL translation (free API). JJ's chosen translation provider.
 * Key comes only from the DEEPL_API_KEY environment variable — get a
 * free key at deepl.com/pro-api (500,000 characters/month free).
 * Free keys end in ":fx" and use api-free.deepl.com; paid keys use
 * api.deepl.com. When no key is set, callers fall back to the
 * built-in phrasebook in language.js.
 */

const TARGET_CODES = {
  en: 'EN-US', fr: 'FR', es: 'ES', de: 'DE', pt: 'PT-PT', it: 'IT',
  nl: 'NL', ja: 'JA', zh: 'ZH-HANS', ru: 'RU', ar: 'AR', ko: 'KO',
};
const SOURCE_CODES = {
  en: 'EN', fr: 'FR', es: 'ES', de: 'DE', pt: 'PT', it: 'IT',
  nl: 'NL', ja: 'JA', zh: 'ZH', ru: 'RU', ar: 'AR', ko: 'KO',
};

function endpointFor(key) {
  return String(key).endsWith(':fx')
    ? 'https://api-free.deepl.com/v2/translate'
    : 'https://api.deepl.com/v2/translate';
}

async function deeplTranslate(text, toCode, options = {}) {
  const key = options.apiKey || process.env.DEEPL_API_KEY || '';
  if (!key) return null;
  const target = TARGET_CODES[toCode];
  if (!target) return null;
  const fetchImpl = options.fetchImpl || fetch;
  const body = new URLSearchParams({ text: String(text), target_lang: target });
  const source = options.fromCode && SOURCE_CODES[options.fromCode];
  if (source && options.fromCode !== toCode) body.set('source_lang', source);
  const res = await fetchImpl(endpointFor(key), {
    method: 'POST',
    headers: {
      Authorization: `DeepL-Auth-Key ${key}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  });
  if (!res.ok) {
    const detail = res.status === 403
      ? 'DeepL rejected the key (403) — check DEEPL_API_KEY in Railway variables.'
      : res.status === 456
        ? 'DeepL free quota used up for this month (456).'
        : `DeepL returned ${res.status}.`;
    throw new Error(detail);
  }
  const data = await res.json();
  const first = data && data.translations && data.translations[0];
  if (!first || !first.text) return null;
  return {
    text: first.text,
    detectedSource: (first.detected_source_language || '').toLowerCase(),
    via: 'deepl',
  };
}

module.exports = { deeplTranslate, endpointFor, TARGET_CODES };
