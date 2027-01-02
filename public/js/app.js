/**
 * Jax Nova holographic interface — recreated from CyberFights/jax-nova.
 * Voice (audio.js: Talker + Listener, wake word "Hey Jax") is the
 * original, untouched. The brain behind it is this AI: own brain chat,
 * battle/UGCW modes, personas, training, cross-verified research,
 * image generation with reference/character/NSFW, default personality.
 */
import { Reactor } from './reactor.js?v=20261223i';
import { Hud } from './hud.js';
import { Talker, Listener, MicMeter } from './audio.js';
import { recordVoiceprint } from './voiceprint.js';
import { readEmotionFromCamera } from './emotion.js?v=20261230b';

const $ = (s) => document.querySelector(s);
const state = {
  user: localStorage.getItem('jax.user') || 'jj',
  apiKey: sessionStorage.getItem('jax.apiKey') || '',
  speak: true,
  autoListen: true,
  wake: true,
};

const reactor = new Reactor($('#reactor'));
const hud = new Hud({ onTheme: () => reactor.readColors() });
const talker = new Talker({
  onLevel: (v) => reactor.setLevel(v),
  onState: (s) => setState(s === 'speaking' ? 'speaking' : 'idle'),
});
let interimTimer = null;
// Electron (the Windows 11 desktop app) ships Chromium without Google's
// speech service, so webkitSpeechRecognition exists but only ever errors
// ('network') and respawns forever — "Hey Jax" can never hear anything
// there, and the Scribe fallback never triggers because supported=true.
// Detect it and route voice-in to push-to-talk Scribe instead. (audio.js
// stays intact.)
const isElectron = /Electron\//.test(navigator.userAgent);
let recogNetErrors = 0;
const listener = new Listener({
  wakeWords: ['hey jax', 'hey nova', 'jax'],
  onWake: () => setState('listening'),
  onCommand: (text) => { if (text) sendChat(text); },
  onInterim: (text) => {
    const el = $('#interim');
    el.hidden = !text;
    el.querySelector('.interim-text').textContent = text || '';
    // Interim-only trap: Chrome sometimes sends interim transcripts
    // with no final result after the wake word. The Listener only
    // buffers final text and only arms its silence timer once the
    // buffer is non-empty, so he would sit in "listening" forever
    // and never respond. Mirror the interim text into the buffer
    // and finalize on our own silence timer. (audio.js stays intact.)
    clearTimeout(interimTimer);
    if (text && listener.mode === 'command') {
      const clean = text.replace(/^\s*(hey\s+)?(jax(\s+nova)?|nova)\b[\s,.:;!?-]*/i, '').trim();
      if (clean.length > 1) {
        if (!listener.buffer) listener.buffer = clean;
        interimTimer = setTimeout(() => {
          if (listener.mode === 'command' && listener.buffer) listener.finalizeCommand();
        }, 1800);
      }
    }
  },
  onStateChange: (s) => { if (s === 'wake') setState('wake'); },
  onError: (code) => {
    // Repeated network/service errors mean recognition is dead in this
    // shell (Electron) — stop the respawn loop and let the mic button
    // fall back to Scribe push-to-talk.
    if (code === 'network' || code === 'service-not-allowed') {
      recogNetErrors += 1;
      if (recogNetErrors >= 3) { listener.fatal = true; listener.shouldRun = false; }
    }
  },
});
try { new MicMeter(); } catch { /* meter optional */ }

// Same ElevenLabs voice as CyberFights/jax-nova: when the brain server
// has ELEVENLABS_API_KEY set, switch the Talker to /api/tts. The voice
// engine file (audio.js) stays untouched; only the instance is wired,
// with the access-code header its fetch doesn't send on its own.
let elevenAvailable = false;
// Header status chips: hud.setChips expects the voice-assistant repo's
// /api/capabilities shape and was never called here, so every chip sat
// red forever (and ENGINE stayed "—") even with ElevenLabs live.
// Drive them from this server's /health instead.
function refreshChips(health) {
  const chip = (id, ok, label, title, warn = false) => {
    const node = $(id);
    if (!node) return;
    node.classList.toggle('ok', Boolean(ok));
    node.classList.toggle('warn', Boolean(warn));
    node.querySelector('span').textContent = label;
    node.title = title;
  };
  const el = Boolean(health?.elevenlabs);
  chip('#chipBrain', Boolean(health?.ok), health?.brain || 'core',
    health?.ok ? `Own brain: ${health.brain} (${health.model || ''})` : 'Brain unreachable');
  chip('#chipVoice', el, el ? 'elevenlabs' : 'browser',
    el ? 'ElevenLabs voice configured' : 'Browser speech synthesis', !el);
  const micOk = Boolean(navigator.mediaDevices?.getUserMedia);
  chip('#chipMic', micOk, 'mic',
    micOk ? 'Microphone available' : 'No microphone access in this browser', !micOk);
  chip('#chipNet', navigator.onLine, navigator.onLine ? 'net' : 'offline', 'Network');
  chip('#chipUser', true, state.user, `Operator "${state.user}" — memory is scoped to this name`);
  const engine = $('#ttsEngine');
  if (engine) engine.textContent = el ? 'ELEVENLABS' : 'BROWSER';
}
let elVoices = [];
let elSelectedVoice = localStorage.getItem('jax.elVoiceId') || null;
async function enableElevenLabsVoice() {
  try {
    const health = await (await fetch('/health')).json();
    refreshChips(health);
    if (!health.elevenlabs) return;
    elevenAvailable = true;
    if (localStorage.getItem('jax.voiceEngine') !== 'browser') {
      talker.elevenlabs = true;
      if (elSelectedVoice) talker.voiceId = elSelectedVoice;
    }
    if (!talker._elWired) {
      talker._elWired = true;
      talker.fetchSpeech = async (text) => {
        const res = await fetch('/api/tts', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(state.apiKey ? { authorization: `Bearer ${state.apiKey}` } : {}),
          },
          body: JSON.stringify({ text, voiceId: talker.voiceId }),
        });
        if (res.status === 401) {
          document.querySelector('#lock').hidden = false;
          throw new Error('locked');
        }
        if (!res.ok) throw new Error(`tts ${res.status}`);
        return res.blob();
      };
      // audio.js permanently drops to browser voice after one failed
      // chunk (locked, quota blip, network). Retry ElevenLabs on the
      // next reply instead of staying on browser voice until reload.
      const originalSpeak = talker.speak.bind(talker);
      talker.speak = (text) => {
        if (elevenAvailable && localStorage.getItem('jax.voiceEngine') !== 'browser') {
          talker.elevenlabs = true;
        }
        return originalSpeak(text);
      };
    }
    // Voice list for the settings picker. Needs the access code, so
    // this is re-run after unlock; before that it just stays empty.
    try {
      const res = await fetch('/api/tts/voices', {
        headers: state.apiKey ? { authorization: `Bearer ${state.apiKey}` } : {},
      });
      if (res.ok) {
        const data = await res.json();
        elVoices = data.voices || [];
        if (!elSelectedVoice && data.selected) elSelectedVoice = data.selected;
        if (talker.elevenlabs && !talker.voiceId) talker.voiceId = elSelectedVoice;
      }
    } catch { /* picker retries after unlock */ }
    try { fillVoices(); } catch { /* picker not built yet on first load */ }
    log('voice: ElevenLabs');
  } catch { /* browser voice stays */ }
}
enableElevenLabsVoice();

// Push-to-talk via ElevenLabs Scribe for browsers with no
// SpeechRecognition (Safari/iPhone): the /api/stt endpoint existed but
// nothing in the HUD called it, and audio.js's transcribeClip sends no
// access-code header, so it would 401 behind the lock anyway. Record
// here (audio.js untouched) and post with the Bearer header.
let scribeRecording = false;
async function pushToTalkScribe() {
  if (scribeRecording) return;
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    log('voice in: recording unavailable in this browser');
    return;
  }
  scribeRecording = true;
  try {
    setState('listening');
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const stopped = new Promise((r) => (rec.onstop = r));
    rec.start(250);
    log('voice in: recording 6s (Scribe)…');
    await new Promise((r) => setTimeout(r, 6000));
    rec.stop();
    await stopped;
    stream.getTracks().forEach((t) => t.stop());
    const blob = new Blob(chunks, { type: mime || 'audio/webm' });
    if (blob.size < 1200) { log('voice in: clip too short'); return; }
    const res = await fetch('/api/stt', {
      method: 'POST',
      headers: {
        'content-type': blob.type || 'audio/webm',
        ...(state.apiKey ? { authorization: `Bearer ${state.apiKey}` } : {}),
      },
      body: blob,
    });
    if (res.status === 401) { $('#lock').hidden = false; throw new Error('locked'); }
    if (!res.ok) {
      const detail = await res.json().catch(() => ({}));
      throw new Error(`stt ${res.status}: ${detail.error || 'unknown'}`);
    }
    const text = ((await res.json()).text || '').trim();
    if (text) sendChat(text);
    else log('voice in: nothing heard');
  } catch (err) {
    log(`voice in failed: ${err.message}`);
  } finally {
    scribeRecording = false;
    setState(state.wake ? 'wake' : 'idle');
  }
}
function startListening() {
  if ((isElectron || !listener.supported || listener.fatal) && elevenAvailable) {
    pushToTalkScribe();
    return;
  }
  if (isElectron) { log('voice in: push-to-talk needs ElevenLabs configured on the server'); return; }
  listener.start();
  setState('listening');
}

function setState(s) {
  reactor.setState(s === 'wake' ? 'idle' : s);
  hud.setStateLabel(s);
  document.body.classList.remove('listening', 'thinking', 'speaking');
  if (['listening', 'thinking', 'speaking'].includes(s)) document.body.classList.add(s);
}
function log(text) {
  const li = document.createElement('li');
  li.textContent = `${new Date().toLocaleTimeString()} ${text}`;
  $('#eventLog')?.prepend(li);
}
function showUtterance(who, text) {
  const el = who === 'you' ? $('#utteranceUser') : $('#utteranceJax');
  el.hidden = false;
  el.querySelector('p').textContent = text;
}
function displayCard(title, bodyHtml) {
  $('#displayEmpty')?.remove();
  const card = document.createElement('div');
  card.className = 'display-card';
  card.innerHTML = `<h4></h4><div></div>`;
  card.querySelector('h4').textContent = title;
  card.querySelector('div').innerHTML = bodyHtml;
  $('#displayStack').prepend(card);
  $('#displayCount').textContent = String($('#displayStack').children.length);
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));


/* Electron has no native prompt — in-HUD password modal instead. */
function hudPrompt(message) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'holo-backdrop';
    wrap.innerHTML = `<div class="holo-popup" role="dialog" aria-label="password">
      <p style="margin:0 0 12px">${message}</p>
      <input type="password" autocomplete="current-password"
        style="width:100%;padding:10px;margin-bottom:12px">
      <div style="display:flex;gap:8px;justify-content:flex-end">
        <button type="button" data-act="cancel">cancel</button>
        <button type="button" data-act="ok">unlock</button>
      </div></div>`;
    document.body.appendChild(wrap);
    const input = wrap.querySelector('input');
    input.focus();
    const done = (v) => { wrap.remove(); resolve(v); };
    wrap.querySelector('[data-act="ok"]').onclick = () => done(input.value || null);
    wrap.querySelector('[data-act="cancel"]').onclick = () => done(null);
    input.onkeydown = (e) => { if (e.key === 'Enter') done(input.value || null);
      if (e.key === 'Escape') done(null); };
  });
}

async function api(path, options = {}) {
  const doFetch = () => fetch(path, {
    ...options,
    headers: {
      ...(options.body instanceof FormData ? {} : { 'content-type': 'application/json' }),
      ...(state.apiKey ? { authorization: `Bearer ${state.apiKey}` } : {}),
      ...(sessionStorage.getItem('jax.admin')
        ? { 'x-admin-password': sessionStorage.getItem('jax.admin') } : {}),
      ...(options.headers || {}),
    },
  });
  let res = await doFetch();
  if (res.status === 403) {
    const peek = await res.clone().json().catch(() => ({}));
    if (peek.code === 'admin_password_required') {
      const pw = await hudPrompt('Admin password required to change the brain, memory, training, personalities or datasets:');
      if (pw) {
        sessionStorage.setItem('jax.admin', pw);
        res = await doFetch();
        if (res.status === 403) sessionStorage.removeItem('jax.admin');
      }
    }
  }
  if (res.status === 401) {
    $('#lock').hidden = false;
    throw new Error('locked — enter the access code (AGENT_API_KEY)');
  }
  return res;
}
const apiJson = async (path, body) => {
  const res = await api(path, { method: 'POST', body: JSON.stringify(body) });
  return res.json();
};

async function sendChat(message) {
  showUtterance('you', message);
  setState('thinking');
  const mode = $('#aiMode').value;
  const route = mode === 'battle' ? '/wrestling_bot' : mode === 'ugcw' ? '/ugcw_rp' : '/chat';
  try {
    const data = await apiJson(route, {
      user_id: state.user,
      message,
      ...(mode === 'chat' && $('#aiPersona').value.trim()
        ? { person_name: $('#aiPersona').value.trim() } : {}),
    });
    const reply = data.response || data.error || '…';
    showUtterance('jax', reply);
    $('#brainBadge').textContent = (data.engine || 'own-brain').toUpperCase();
    if (data.research) {
      displayCard('Research', `<p>${esc(reply)}</p><small>verified: ${data.research.verified} · ` +
        `confidence ${Math.round((data.research.confidence || 0) * 100)}% · ` +
        `sources: ${data.research.sources.map((s) => esc(s.domain)).join(', ')}</small>`);
    }
    log(`${mode}: ${message.slice(0, 40)}`);
    if (state.speak) {
      setState('speaking');
      await talker.speak(reply);
    }
  } catch (err) {
    showUtterance('jax', err.message);
  }
  setState(state.wake ? 'wake' : 'idle');
}

/* ---- AI option panels ---- */
function panelError(err) {
  displayCard('Locked / error', `<p>${esc(err.message || err)}</p>`);
  showUtterance('jax', err.message || String(err));
}
$('#aiTrainBtn').onclick = async () => {
  const text = $('#aiTrain').value.trim();
  if (!text) return;
  try {
  const data = await apiJson('/train', { text });
  displayCard('Trained', `<p>Learned ${data.trained_sentences ?? '?'} sentences. Brain now holds ` +
    `${data.brain?.learned_knowledge ?? '?'} learned entries.</p>`);
  $('#aiTrain').value = '';
  refreshStats();
  } catch (err) { panelError(err); }
};
$('#aiResearchBtn').onclick = async () => {
  const query = $('#aiResearch').value.trim();
  if (!query) return;
  setState('thinking');
  try {
  const data = await apiJson('/research', { query });
  displayCard('Research', `<p>${esc(data.answer || 'Nothing verified found.')}</p>` +
    `<small>verified: ${data.verified} · confidence ${Math.round((data.confidence || 0) * 100)}% · ` +
    `saved to brain: ${data.saved_to_brain} · sources: ${(data.sources || []).map((s) => esc(s.domain)).join(', ')}</small>`);
  showUtterance('jax', data.answer || 'I could not verify that one.');
  if (state.speak && data.answer) await talker.speak(data.answer);
  } catch (err) { panelError(err); }
  setState('wake');
};
async function referencePixels() {
  const file = $('#aiReference').files?.[0];
  if (!file) return null;
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    // Safari fallback: decode via an <img> element instead.
    bitmap = await new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that reference image.')); };
      img.src = url;
    });
  }
  const canvas = document.createElement('canvas');
  canvas.width = 48; canvas.height = 48;
  canvas.getContext('2d').drawImage(bitmap, 0, 0, 48, 48);
  return [...canvas.getContext('2d').getImageData(0, 0, 48, 48).data]
    .filter((_, i) => i % 4 !== 3);
}
async function referenceDataUrls() {
  const files = [...($('#aiReference').files || [])];
  const out = [];
  for (const file of files.slice(0, 5)) {
    const one = await referenceDataUrl(file);
    if (one) out.push(one);
  }
  return out.length ? out : undefined;
}
async function referenceDataUrl(onlyFile) {
  const file = onlyFile || $('#aiReference').files?.[0];
  if (!file) return undefined;
  try {
    let bitmap;
    try { bitmap = await createImageBitmap(file); } catch {
      bitmap = await new Promise((resolve, reject) => {
        const img = new Image();
        const url = URL.createObjectURL(file);
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('reference')); };
        img.src = url;
      });
    }
    const scale = Math.min(1, 768 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    // JPEG keeps it well under the server's 1 MB body limit.
    return canvas.toDataURL('image/jpeg', 0.85);
  } catch { return undefined; }
}
$('#aiImageBtn').onclick = async () => {
  const prompt = $('#aiImage').value.trim();
  if (!prompt) return;
  setState('thinking');
  try {
  const data = await apiJson('/generate_image', {
    user_id: state.user, prompt,
    character: $('#aiCharacter').value.trim() || undefined,
    nsfw: $('#aiNsfw').checked,
    use_dataset: $('#aiUseDataset').checked,
    reference_pixels: await referencePixels(),
    reference_image: await referenceDataUrl(),
    reference_images: await referenceDataUrls(),
  });
  if (data.image) {
    displayCard('Image', `<img src="${data.image}" alt="" style="max-width:100%" />` +
      `<p><a class="mini" href="${data.image}" download="jax-nova-${Date.now()}.png" style="display:inline-block;padding:6px 14px;border:1px solid #22d3ee;border-radius:6px;color:#a5f3fc;text-decoration:none">⬇ save image</a></p>` +
      `<small>engine: ${esc(data.engine || '')} · scene: ${esc(data.scene || '')}` +
      `${data.dataset_reference && data.dataset_reference !== 'not requested' ? ' · database reference: ' + esc(data.dataset_reference) : ''}` +
      `${data.qwen_image_error ? ' · Qwen-Image failed, fell back: ' + esc(data.qwen_image_error) : ''}</small>`);
  } else {
    displayCard('Image', `<p>${esc(data.response || data.error || 'Generation failed.')}</p>`);
  }
  } catch (err) { panelError(err); }
  setState('wake');
};
$('#aiVideoBtn').onclick = async () => {
  const prompt = $('#aiImage').value.trim();
  if (!prompt) return;
  setState('thinking');
  try {
    const task = await apiJson('/generate_video', {
      prompt, nsfw: $('#aiNsfw').checked,
      reference_image: await referenceDataUrl(),
      reference_images: await referenceDataUrls(),
    });
    displayCard('Video', `<p>Generating — task ${esc(task.task_id || '')} (${esc(task.model || 'wan')}). Checking…</p>`);
    const started = Date.now();
    const timer = setInterval(async () => {
      try {
        const st = await (await api('/video_status?task_id=' + encodeURIComponent(task.task_id), { method: 'GET' })).json();
        if (st.status === 'SUCCEEDED' && st.video_url) {
          clearInterval(timer);
          displayCard('Video', `<video src="${esc(st.video_url)}" controls style="max-width:100%"></video>` +
            `<small>engine: qwen-video · <a href="${esc(st.video_url)}" target="_blank" rel="noopener">open / download</a> (link expires in 24h)</small>`);
          setState('wake');
        } else if (['FAILED', 'CANCELED', 'UNKNOWN'].includes(st.status) || Date.now() - started > 600000) {
          clearInterval(timer);
          displayCard('Video', `<p>Video ${esc(st.status || 'timed out')}${st.message ? ': ' + esc(st.message) : ''}</p>`);
          setState('wake');
        }
      } catch (err) { clearInterval(timer); panelError(err); setState('wake'); }
    }, 10000);
  } catch (err) { panelError(err); setState('wake'); }
};
$('#aiSaveCharacterBtn').onclick = async () => {
  const name = $('#aiCharacter').value.trim();
  if (!name) return;
  try {
  const data = await apiJson('/character', {
    user_id: state.user, name,
    description: $('#aiImage').value.trim(),
    reference_pixels: await referencePixels(),
  });
  displayCard('Character', `<p>Saved ${esc(name)} for consistent generation.</p>`);
  log(`character saved: ${name}`);
  return data;
  } catch (err) { panelError(err); }
};
$('#aiPersonalityBtn').onclick = async () => {
  const system_prompt = $('#aiPersonality').value.trim();
  try {
    await apiJson('/default_personality', { user_id: state.user, system_prompt });
    displayCard('Personality', '<p>Default personality saved for your user.</p>');
  } catch (err) { panelError(err); }
};
async function refreshStats() {
  try {
    const res = await api('/brain');
    const data = await res.json();
    $('#brainStats').textContent = JSON.stringify(data, null, 1);
    return true;
  } catch { $('#brainStats').textContent = 'locked'; return false; }
}
$('#aiStatsBtn').onclick = refreshStats;
let lastAudit = null;
$('#aiAuditBtn').onclick = async () => {
  try {
    lastAudit = await (await api('/brain/audit')).json();
    $('#brainStats').textContent =
      `learned ${lastAudit.total} · duplicates ${lastAudit.duplicate_count} · weak ${lastAudit.weak_count}\n` +
      `contradictions ${lastAudit.contradiction_count} · drift ${lastAudit.drift.score}/100 (${lastAudit.drift.verdict})\n` +
      `sources: ${JSON.stringify(lastAudit.by_source)}`;
  } catch (err) { panelError(err); }
};
$('#aiAuditForgetBtn').onclick = async () => {
  if (!lastAudit) { $('#brainStats').textContent = 'run the audit first'; return; }
  const texts = [...new Set(lastAudit.drift.flagged||[])];
  const duplicates = [...new Set(lastAudit.duplicates||[])].filter((x) => !texts.includes(x));
  if (!texts.length && !duplicates.length) { $('#brainStats').textContent = 'nothing flagged to forget'; return; }
  try {
    const data = await apiJson('/brain/audit/forget', { texts, duplicates });
    $('#brainStats').textContent = `forgot ${data.removed} flagged entries`;
    refreshStats();
  } catch (err) { panelError(err); }
};
$('#aiReportBtn').onclick = async () => {
  const topic = $('#aiResearch').value.trim();
  if (!topic) return;
  setState('thinking');
  try {
    const data = await apiJson('/research/report', { topic });
    displayCard('Research report', `<pre style="white-space:pre-wrap">${esc(data.report || data.error || '')}</pre>`);
  } catch (err) { panelError(err); }
  setState('wake');
};
$('#codeFixBtn').onclick = async () => {
  const code = $('#codeFixInput').value;
  if (!code.trim()) { $('#codeFixStatus').textContent = 'paste some code first'; return; }
  $('#codeFixStatus').textContent = 'testing…';
  setState('thinking');
  try {
    const data = await apiJson('/api/code/fix',
      { code, language: $('#codeFixLang').value });
    if (data.error && !data.fixed_code) throw new Error(data.error);
    $('#codeFixStatus').textContent =
      `${data.passed ? '✅ passing' : '❌ still failing'}` +
      `${data.changed ? ` · fixed in ${data.attempts} attempt(s) via ${data.fixer}` : ' · unchanged'}` +
      (data.error ? `\n${data.error}` : '') +
      (data.note ? `\n${data.note}` : '');
    if (data.fixed_code) $('#codeFixInput').value = data.fixed_code;
    if (data.test_output) displayCard('Code test output',
      `<pre style="white-space:pre-wrap">${esc(data.test_output)}</pre>`);
  } catch (err) { panelError(err); }
  setState('wake');
};
$('#aiDocBtn').onclick = async () => {
  const file = $('#aiDocFile').files?.[0];
  if (!file) { panelError(new Error('pick a document first')); return; }
  setState('thinking');
  try {
    const form = new FormData();
    form.append('file', file);
    form.append('train', $('#aiDocTrain').checked ? 'true' : 'false');
    const res = await api('/document/understand', { method: 'POST', body: form,
      headers: {} });
    const data = await res.json();
    displayCard('Document', `<p>${esc(data.summary || data.error || '')}</p>` +
      `<small>${data.chars || 0} chars${data.trained ? ' · trained on summary' : ''}</small>`);
  } catch (err) { panelError(err); }
  setState('wake');
};
async function refreshAutonomy() {
  try {
    const data = await (await api('/autonomy')).json();
    $('#autoStatus').textContent =
      `enabled: ${data.enabled}  every ${Math.round(data.interval_ms / 3600000)}h  cap ${data.daily_cap}/day\n` +
      `topics: ${data.topics.join(', ') || 'none'}\n` +
      data.projects.map((p) => `${p.title} [${p.status}] ${p.steps_done}/${p.steps_total} steps`).join('\n') +
      (data.log.length ? `\nlast: ${data.log[data.log.length - 1].summary}` : '');
  } catch { $('#autoStatus').textContent = 'locked'; }
}
$('#autoTopicBtn').onclick = async () => {
  const topic = $('#autoTopic').value.trim(); if (!topic) return;
  try { await apiJson('/autonomy/topic', { topic }); $('#autoTopic').value = ''; refreshAutonomy(); }
  catch (err) { panelError(err); }
};
$('#autoProjectBtn').onclick = async () => {
  const title = $('#autoProject').value.trim(); if (!title) return;
  try {
    await apiJson('/autonomy/project', { title, goal: $('#autoGoal').value.trim() });
    $('#autoProject').value = ''; $('#autoGoal').value = ''; refreshAutonomy();
    displayCard('Project', `<p>Jax took on: ${esc(title)}. He works one step per cycle.</p>`);
  } catch (err) { panelError(err); }
};
$('#autoRunBtn').onclick = async () => {
  try {
    $('#autoStatus').textContent = 'working…';
    const data = await apiJson('/autonomy/run', {});
    displayCard('Autonomous work', `<p>${esc(data.summary || 'done')}</p>`);
    refreshAutonomy(); refreshStats();
  } catch (err) { panelError(err); }
};
refreshAutonomy();
let agentPendingId = null;
let agentLatestFile = 'summary.txt';
let agentViewingFile = false;
async function refreshAgent() {
  try {
    const data = await (await api('/agent')).json();
    const pending = data.jobs.find((j) => j.pending);
    agentPendingId = pending ? pending.id : null;
    agentLatestFile = data.latest_file || 'summary.txt';
    $('#agentFileBtn').textContent = `view ${agentLatestFile}`;
    $('#agentDownloadBtn').textContent = `download ${agentLatestFile}`;
    // The 5s auto-refresh must not wipe a file JJ just opened to read,
    // nor reset his scroll while he reads an approval preview.
    if (agentViewingFile) return;
    const text =
      `tools: ${data.tools.join(', ')}  max ${data.max_steps} steps/job\nfiles: ${(data.files || []).join(', ') || 'none'}\n` +
      (data.jobs.map((j) => `${j.goal} [${j.status}] ${j.steps} steps` +
        (j.pending ? `\n  WAITING APPROVAL: ${j.pending.tool}${j.pending.path ? ' ' + j.pending.path : ''} — ${j.pending.reason}` +
          (j.pending.preview ? `\n  --- preview ---\n${j.pending.preview}` : '') : '') +
        (j.summary ? `\n  ${j.summary}` : '')).join('\n') || 'no goals yet');
    const box = $('#agentStatus');
    if (box.textContent !== text) {
      const scroll = box.scrollTop;
      box.textContent = text;
      box.scrollTop = scroll;
    }
  } catch { if (!agentViewingFile) $('#agentStatus').textContent = 'locked'; }
}
$('#agentGoalBtn').onclick = async () => {
  const goal = $('#agentGoal').value.trim(); if (!goal) return;
  try { await apiJson('/agent/goal', { goal }); $('#agentGoal').value = ''; agentViewingFile = false; refreshAgent(); }
  catch (err) { panelError(err); }
};
$('#agentAdvanceBtn').onclick = async () => {
  try {
    agentViewingFile = false; $('#agentStatus').textContent = 'working…';
    await apiJson('/agent/advance', {}); refreshAgent();
  } catch (err) { panelError(err); }
};
async function agentDecide(approve) {
  if (!agentPendingId) { $('#agentStatus').textContent = 'nothing waiting approval'; return; }
  try { await apiJson('/agent/decide', { id: agentPendingId, approve }); agentViewingFile = false; refreshAgent(); }
  catch (err) { panelError(err); }
}
$('#agentFileBtn').onclick = async () => {
  try {
    const data = await (await api(`/agent/file?path=${encodeURIComponent(agentLatestFile)}`)).json();
    agentViewingFile = true;
    $('#agentStatus').textContent = data.content || data.error || 'empty';
    $('#agentStatus').scrollTop = 0;
  } catch (err) { panelError(err); }
};
$('#agentDownloadBtn').onclick = async () => {
  try {
    const res = await api(`/agent/file?path=${encodeURIComponent(agentLatestFile)}&download=1`);
    if (!res.ok) throw new Error(`No ${agentLatestFile} yet.`);
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = url; a.download = agentLatestFile.split('/').pop(); a.click();
    URL.revokeObjectURL(url);
  } catch (err) { panelError(err); }
};
$('#agentApproveBtn').onclick = () => agentDecide(true);
$('#agentDenyBtn').onclick = () => agentDecide(false);
refreshAgent();
setInterval(() => {
  if (!document.querySelector('.holo-backdrop')?.hidden) refreshAgent();
}, 5000);
$('#aiTrainDatasetBtn').onclick = async () => {
  const name = $('#aiDatasetName').value;
  if (name === 'mcf') { $('#aiTrainDbBtn').click(); return; }
  if (name === 'internet-google') { $('#aiInternetBtn').click(); return; }
  const image = name.startsWith('synthetic');
  // Remember where each dataset left off so the next click pulls NEW
  // rows instead of re-training the same first slice.
  const offsetKey = `jax-dataset-offset:${name}`;
  const offset = Number(localStorage.getItem(offsetKey)) || 0;
  try {
    const data = await apiJson(image ? '/dataset/fetch_rows' : '/train/dataset',
      { name, rows: image ? 100 : 500, offset });
    if (typeof data.next_offset === 'number') {
      localStorage.setItem(offsetKey, String(data.next_offset));
    }
    displayCard('Training', `<p>${esc(name)}: ${data.trained ?? data.added ?? 0} ` +
      `${image ? 'images indexed' : 'rows trained into his brain'} ` +
      `(rows ${offset}–${data.next_offset ?? offset}).` +
      `${data.knowledge_cap_reached ? ' Generic-dataset limit reached (30,000) — 20,000 slots stay reserved for your database, research and manual training; new generic rows now only shape his voice.' : ''}</p>`);
    refreshStats();
  } catch (err) { displayCard('Training', `<p>${esc(err.message)}</p>`); }
};
$('#aiInternetBtn').onclick = async () => {
  const query = $('#aiInternet').value.trim();
  if (!query) return;
  try {
    const data = await apiJson('/train/internet', { query, pages: 6 });
    displayCard('Internet training', `<p>Learned ${data.added} new sentences on “${esc(query)}” ` +
      `from ${data.pages_read} pages via ${esc(data.via)}.` +
      `${data.google_error ? ` Google search failed (${esc(data.google_error)}), so keyless search covered it.` : ''}` +
      `${data.knowledge_cap_reached ? ' Internet-training limit reached (30,000) — 20,000 slots stay reserved for your database, research and manual training.' : ''}</p>`);
    refreshStats();
  } catch (e) { displayCard('Internet training', `<p>${esc(e.message)}</p>`); }
};
$('#aiTrainDbBtn').onclick = async () => {
  try {
    const data = await apiJson('/train/from_database', {});
    displayCard('Training', `<p>Trained on ${data.trained} prose sentences from ${data.entries} database entries ` +
      `(${data.added} new). Field details stay in live database knowledge.` +
      `${data.knowledge_cap_reached ? ' Database-training limit reached — 5,000 slots stay reserved for research and manual training.' : ''}</p>`);
    refreshStats();
  } catch (err) { displayCard('Training', `<p>${esc(err.message)}</p>`); }
};
$('#aiForgetDatasetBtn').onclick = async () => {
  const name = $('#aiDatasetName').value;
  try {
    const source = name === 'internet-google' ? 'internet:google' : `dataset:${name}`;
    const data = await apiJson('/brain/forget_source', { source });
    localStorage.removeItem(`jax-dataset-offset:${name}`);
    displayCard('Training', `<p>Forgot ${data.removed ?? 0} learned sentences from ${esc(name)}. ` +
      `His other training is untouched; voice flavour from it fades only on a full brain reset.</p>`);
    refreshStats();
  } catch (err) { displayCard('Training', `<p>${esc(err.message)}</p>`); }
};
$('#aiDatasetBtn').onclick = async () => {
  try {
    const data = await apiJson('/dataset/fetch', { filter: $('#aiDatasetFilter').value.trim() });
    displayCard('Dataset', `<p>Fetched ${esc(data.shard || '')}: ${data.added ?? 0} images indexed ` +
      `(${data.total ?? 0} total). Tick 'use image database references' in Generate image for real-photo palettes.</p>`);
  } catch (err) { displayCard('Dataset', `<p>${esc(err.message)}</p>`); }
};
$('#clearDisplay').onclick = () => { $('#displayStack').innerHTML = ''; };

/* ---- console, quick actions, reactor ---- */
$('#consoleForm').onsubmit = (e) => {
  e.preventDefault();
  const value = $('#consoleInput').value.trim();
  if (!value) return;
  $('#consoleInput').value = '';
  sendChat(value);
};
$('#quickActions').addEventListener('click', (e) => {
  const cmd = e.target.closest('[data-cmd]')?.dataset.cmd;
  if (cmd) sendChat(cmd);
});
$('#reactorWrap').addEventListener('click', () => {
  if (talker.playing) { talker.stopRequested = true; talker.generation += 1; }
  startListening();
});
$('#micBtn').onclick = () => startListening();

/* ---- voice recognition (own MFCC voiceprint, audio stays on device) ---- */
async function refreshVoices() {
  try {
    const res = await api(`/api/voice/list?user_id=${encodeURIComponent(state.user)}`);
    const { voices } = await res.json();
    $('#voiceStatus').textContent = voices.length
      ? voices.map((v) => `${v.name} · ${v.samples} sample${v.samples === 1 ? '' : 's'}`).join('\n')
      : 'no voices enrolled yet';
  } catch { /* locked or offline — status stays */ }
}
let voiceBusy = false;
async function voiceCapture(seconds, label) {
  if (voiceBusy) return null;
  voiceBusy = true;
  try {
    setState('listening');
    const print = await recordVoiceprint(seconds,
      (left) => { $('#voiceStatus').textContent = `${label} — speak now… ${left}`; });
    log(`voiceprint: ${print.frames} voiced frames, pitch ~${print.pitchHz}Hz`);
    return print;
  } catch (err) {
    $('#voiceStatus').textContent = `voice: ${err.message}`;
    return null;
  } finally {
    voiceBusy = false;
    setState(state.wake ? 'wake' : 'idle');
  }
}
$('#voiceEnrollBtn').onclick = async () => {
  const name = $('#voiceName').value.trim() || state.user;
  const print = await voiceCapture(4, `enrolling ${name}`);
  if (!print) return;
  const data = await apiJson('/api/voice/enroll',
    { user_id: state.user, name, fingerprint: print.vector });
  $('#voiceStatus').textContent = data.enrolled
    ? `${data.name} enrolled (${data.samples} sample${data.samples === 1 ? '' : 's'}) — enroll again to strengthen it`
    : `enroll failed: ${data.error || 'unknown'}`;
  log(`voice enrolled: ${name}`);
  refreshVoices();
};

/* ---- emotion reading (own, on-device; only metrics are sent) ---- */
let emotionBusy = false;
$('#emotionBtn').onclick = async () => {
  if (emotionBusy) return;
  emotionBusy = true;
  try {
    $('#emotionStatus').textContent = 'camera on — look at it, reading…';
    const { faceFound, metrics } = await readEmotionFromCamera($('#emotionVideo'));
    const data = await apiJson('/api/emotion',
      { user_id: state.user, metrics, face_found: faceFound });
    $('#emotionStatus').textContent =
      `${data.emotion} (${Math.round(data.confidence * 100)}%)${faceFound ? '' : ' — face not located, centred guide used'}`;
    showUtterance('jax', data.line);
    log(`emotion read: ${data.emotion}`);
    if (state.speak) await talker.speak(data.line);
  } catch (err) {
    $('#emotionStatus').textContent = `emotion: ${err.message}`;
  } finally { emotionBusy = false; }
};
$('#voiceIdentifyBtn').onclick = async () => {
  const print = await voiceCapture(3, 'identifying');
  if (!print) return;
  const data = await apiJson('/api/voice/identify',
    { user_id: state.user, fingerprint: print.vector });
  if (data.matched) {
    $('#voiceStatus').textContent =
      `recognised: ${data.name} (${Math.round(data.score * 100)}% match)`;
    // Link the voice to the name: Jax now loads that person's memory.
    state.user = data.name;
    localStorage.setItem('jax.user', state.user);
    $('#chipUser span').textContent = state.user;
    showUtterance('jax', `I know that voice. Good to hear you, ${data.name}.`);
    log(`voice recognised: ${data.name}`);
  } else {
    $('#voiceStatus').textContent = data.score
      ? `unknown voice (closest ${Math.round(data.score * 100)}% — below the match line)`
      : 'unknown voice — nobody enrolled yet';
    log('voice not recognised');
  }
};
$('#voiceForgetBtn').onclick = async () => {
  const name = $('#voiceName').value.trim();
  if (!name) { $('#voiceStatus').textContent = 'type the name to forget first'; return; }
  const res = await api('/api/voice', {
    method: 'DELETE', body: JSON.stringify({ user_id: state.user, name }) });
  const data = await res.json();
  $('#voiceStatus').textContent = data.deleted ? `${name} forgotten` : `no voice saved for ${name}`;
  refreshVoices();
};
refreshVoices();


/* ---- dock + drawer (original controls) ---- */
$('#themeSwatches').addEventListener('click', (e) => {
  const theme = e.target.closest('[data-theme]')?.dataset.theme;
  if (!theme) return;
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('jax.theme', theme);
  reactor.readColors();
});
const savedTheme = localStorage.getItem('jax.theme');
if (savedTheme) { document.documentElement.dataset.theme = savedTheme; reactor.readColors(); }
$('#styleSelect').onchange = (e) => { reactor.style = e.target.value; };
$('#densitySelect').onchange = (e) => { document.documentElement.dataset.density = e.target.value; };
$('#btnWake').onclick = () => {
  state.wake = !state.wake;
  if (state.wake && isElectron) log('voice in: desktop app uses mic button (push-to-talk) — no always-on Hey Jax in Electron');
  else if (state.wake) listener.start(); else listener.shouldRun = false;
  setState(state.wake ? 'wake' : 'idle');
};
$('#btnMute').onclick = () => {
  state.speak = !state.speak;
  talker.enabled = state.speak;
  setState(state.speak ? 'idle' : 'muted');
};
$('#btnFull').onclick = () => document.documentElement.requestFullscreen?.();
$('#btnSettings').onclick = () => { $('#drawer').hidden = false; $('#drawerBackdrop').hidden = false; };
$('#closeDrawer').onclick = () => { $('#drawer').hidden = true; $('#drawerBackdrop').hidden = true; };
$('#drawerBackdrop').onclick = () => $('#closeDrawer').click();
$('#applyUser').onclick = () => {
  state.user = $('#setUser').value.trim() || 'jj';
  localStorage.setItem('jax.user', state.user);
  $('#chipUser span').textContent = state.user;
};
$('#setWake').onchange = (e) => { listener.wakeWords = [e.target.value.trim() || 'hey jax', 'jax']; };
$('#setRate').oninput = (e) => { talker.rate = Number(e.target.value); };
$('#setPitch').oninput = (e) => { talker.pitch = Number(e.target.value); };
for (const [id, fn] of [
  ['setSpeak', (on) => { state.speak = on; talker.enabled = on; }],
  ['setAutoListen', (on) => { state.autoListen = on; }],
  ['setReactive', (on) => { reactor.reactive = on; }],
  ['setParticles', (on) => { reactor.particlesOn = on; }],
]) {
  const el = document.getElementById(id);
  el?.addEventListener('click', () => {
    const on = el.getAttribute('aria-pressed') !== 'true';
    el.setAttribute('aria-pressed', String(on));
    fn(on);
  });
}
const voiceSelect = $('#setVoice');
function fillVoices() {
  // ElevenLabs voices first (when the key is set), then browser voices.
  // Picking a browser voice used to silently do nothing while
  // ElevenLabs was speaking; now the choice actually switches engine.
  const browser = (window.speechSynthesis?.getVoices() || []).filter((v) => /^en/i.test(v.lang));
  const elOpts = elVoices.map((v) =>
    `<option value="el:${esc(v.id)}">${esc(v.name)}${v.labels?.accent ? ` · ${esc(v.labels.accent)}` : ''}</option>`).join('');
  const localOpts = browser.map((v) =>
    `<option value="local:${esc(v.name)}">${esc(v.name)}</option>`).join('');
  voiceSelect.innerHTML =
    (elOpts ? `<optgroup label="ElevenLabs">${elOpts}</optgroup>` : '') +
    (localOpts ? `<optgroup label="Browser">${localOpts}</optgroup>` : '') ||
    '<option value="local:">browser default</option>';
  voiceSelect.value = talker.elevenlabs && (talker.voiceId || elSelectedVoice)
    ? `el:${talker.voiceId || elSelectedVoice}`
    : `local:${talker.browserVoice?.name || ''}`;
}
fillVoices();
window.speechSynthesis?.addEventListener?.('voiceschanged', fillVoices);
voiceSelect.onchange = () => {
  const value = voiceSelect.value;
  if (value.startsWith('el:')) {
    talker.voiceId = value.slice(3);
    elSelectedVoice = talker.voiceId;
    talker.elevenlabs = true;
    localStorage.setItem('jax.elVoiceId', talker.voiceId);
    localStorage.setItem('jax.voiceEngine', 'elevenlabs');
    log('voice: ElevenLabs');
  } else {
    talker.elevenlabs = false;
    localStorage.setItem('jax.voiceEngine', 'browser');
    talker.setVoiceName(value.slice('local:'.length));
    log('voice: browser');
  }
};

/* ---- lock (AGENT_API_KEY) ---- */
$('#lockForm').onsubmit = async (e) => {
  e.preventDefault();
  state.user = $('#lockUser').value.trim() || state.user;
  state.apiKey = $('#lockCode').value;
  sessionStorage.setItem('jax.apiKey', state.apiKey);
  localStorage.setItem('jax.user', state.user);
  const unlocked = await refreshStats();
  if (unlocked) {
    $('#lock').hidden = true;
    $('#lockError').textContent = '';
    $('#chipUser span').textContent = state.user;
    enableElevenLabsVoice(); // voice list needs the access code
  } else {
    $('#lock').hidden = false;
    $('#lockError').textContent = 'That code was rejected — it must match AGENT_API_KEY exactly.';
  }
};

/* ---- boot ---- */
(async () => {
  const bootLog = $('#bootLog');
  const lines = ['reactor online', 'voice engine ready', 'own brain linked', 'memory scoped to operator'];
  for (const line of lines) {
    bootLog.textContent += `${line}\n`;
    await new Promise((r) => setTimeout(r, 180));
  }
  $('#bootEnter').hidden = false;
  $('#chipUser span').textContent = state.user;
  $('#setUser').value = state.user;
  refreshStats();
  try {
    const health = await (await fetch('/health')).json();
    refreshChips(health);
    $('#dockStatus').textContent = `${health.model || 'jax-nova-1'} · ${health.memory_backend || ''}`;
  } catch { $('#dockStatus').textContent = 'offline'; }
})();
$('#bootEnter').onclick = () => {
  document.body.classList.remove('asleep');
  $('#shell').classList.add('awake');
  $('#boot').classList.add('done');
  setTimeout(() => { $('#boot').hidden = true; }, 900);
  if (state.wake && !isElectron) listener.start();
  if (isElectron) log('voice in: desktop app — tap mic to talk (push-to-talk)');
  setState('wake');
};

/* ---- JAX BRAIN category buttons -> holographic popup panels ----
   Each control field becomes a category button; tapping it opens
   that field in a holographic popup. The field node itself moves
   into the popup (IDs and handlers untouched) and returns home
   on close, so every existing button keeps working. */
(function categoryPopups() {
  const panel = document.querySelector('[data-panel="ai-options"]');
  if (!panel) return;
  const fields = [...panel.querySelectorAll(':scope > .field')];
  if (!fields.length) return;
  const grid = document.createElement('div');
  grid.className = 'cat-grid';
  const backdrop = document.createElement('div');
  backdrop.className = 'holo-backdrop';
  backdrop.hidden = true;
  backdrop.innerHTML = '<div class="holo-popup" role="dialog" aria-modal="true">' +
    '<div class="holo-head"><h3 id="holoTitle"></h3>' +
    '<button class="holo-close" type="button">close</button></div>' +
    '<div id="holoBody"></div></div>';
  document.body.appendChild(backdrop);
  const title = backdrop.querySelector('#holoTitle');
  const body = backdrop.querySelector('#holoBody');
  let openField = null;
  let home = null;
  function close() {
    if (openField && home) { openField.hidden = true; home.parentNode.insertBefore(openField, home); }
    openField = null; home = null; backdrop.hidden = true;
  }
  backdrop.querySelector('.holo-close').onclick = close;
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  for (const field of fields) {
    const label = field.querySelector('label');
    const name = label ? label.textContent.trim() : 'Control';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cat-btn';
    btn.textContent = name;
    btn.onclick = () => {
      close();
      home = document.createComment('field-home');
      field.parentNode.insertBefore(home, field);
      title.textContent = name;
      body.appendChild(field);
      openField = field;
      backdrop.hidden = false;
    };
    grid.appendChild(btn);
    field.hidden = true;
  }
  panel.appendChild(grid);
  // Fields live hidden in the panel; the popup unhides its field.
  const observer = new MutationObserver(() => {
    if (openField) openField.hidden = false;
  });
  observer.observe(body, { childList: true });
})();
