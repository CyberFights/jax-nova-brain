'use strict';

/**
 * ElevenLabs TTS/STT — the same endpoints as CyberFights/jax-nova
 * (POST /api/tts, GET /api/tts/voices, POST /api/stt), ported so the
 * brain speaks with the same voice. Key only from ELEVENLABS_API_KEY
 * (or ELEVEN_LABS_API_KEY) env; without it, the HUD keeps using the
 * browser's built-in voice.
 */

const EL_BASE = 'https://api.elevenlabs.io/v1';
const DEFAULT_VOICE = 'pNInz6obpgDQGcFmaJgB'; // "Adam" — same default as jax-nova

function createElevenLabs(config = {}, deps = {}) {
  const key = config.key || '';
  const model = config.model || 'eleven_turbo_v2_5';
  const sttModel = config.sttModel || 'scribe_v2';
  const fetchImpl = deps.fetchImpl || fetch;
  let cachedVoiceId = config.voiceId || null;

  async function resolveVoiceId() {
    if (cachedVoiceId) return cachedVoiceId;
    try {
      const res = await fetchImpl(`${EL_BASE}/voices`, { headers: { 'xi-api-key': key } });
      if (res.ok) {
        const data = await res.json();
        const voices = (data && data.voices) || [];
        const preferred =
          voices.find((v) => /british|george|daniel|adam|brian/i.test(`${v.name} ${(v.labels && v.labels.accent) || ''}`)) ||
          voices[0];
        if (preferred && preferred.voice_id) {
          cachedVoiceId = preferred.voice_id;
          return cachedVoiceId;
        }
      }
    } catch { /* fall through */ }
    cachedVoiceId = DEFAULT_VOICE;
    return cachedVoiceId;
  }

  async function tts(text, { voiceId, model: modelOverride } = {}) {
    const id = voiceId || (await resolveVoiceId());
    const res = await fetchImpl(`${EL_BASE}/text-to-speech/${id}?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': key, 'content-type': 'application/json', accept: 'audio/mpeg' },
      body: JSON.stringify({
        text,
        model_id: modelOverride || model,
        voice_settings: { stability: 0.42, similarity_boost: 0.78, style: 0.3, use_speaker_boost: true },
      }),
    });
    if (!res.ok) {
      const err = await res.text().catch(() => '');
      throw new Error(`ElevenLabs TTS ${res.status}: ${err.slice(0, 240)}`);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  async function voices() {
    const res = await fetchImpl(`${EL_BASE}/voices`, { headers: { 'xi-api-key': key } });
    if (!res.ok) throw new Error(`ElevenLabs voices ${res.status}`);
    const data = await res.json();
    return {
      voices: ((data && data.voices) || []).map((v) => ({
        id: v.voice_id,
        name: v.name,
        labels: v.labels,
        preview: v.preview_url,
      })),
      selected: await resolveVoiceId(),
    };
  }

  async function stt(buffer, filename = 'speech.webm', mimetype = 'audio/webm') {
    let res;
    for (let attempt = 0; attempt < 2; attempt++) {
      const retryForm = new FormData();
      retryForm.append('file', new Blob([buffer], { type: mimetype }), filename);
      retryForm.append('model_id', sttModel);
      retryForm.append('tag_audio_events', 'false');
      retryForm.append('diarize', 'false');
      res = await fetchImpl(`${EL_BASE}/speech-to-text`, {
        method: 'POST',
        headers: { 'xi-api-key': key },
        body: retryForm,
      });
      if (res.ok || ![429, 500, 502, 503, 504].includes(res.status) || attempt === 1) break;
      await res.text().catch(() => '');
      await new Promise((r) => setTimeout(r, 800));
    }
    if (!res.ok) throw new Error(`ElevenLabs STT ${res.status}: ${(await res.text()).slice(0, 240)}`);
    const data = await res.json();
    return String((data && data.text) || '').trim();
  }

  return {
    configured: Boolean(key),
    model: key ? model : null,
    voiceId: config.voiceId || null,
    sttModel: key ? sttModel : null,
    tts, voices, stt, resolveVoiceId,
  };
}

function sanitizeForSpeech(text) {
  return String(text || '')
    .replace(/\*[^*]*\*/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

module.exports = { createElevenLabs, sanitizeForSpeech, EL_BASE, DEFAULT_VOICE };
