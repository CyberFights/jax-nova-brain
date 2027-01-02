'use strict';

/**
 * Jax Nova — a full Wrestle-ai-style agent with its OWN brain.
 *
 * It does not depend on any pre-existing AI: no Mistral, no OpenAI, no
 * API key, no network calls. src/brain.js understands, remembers,
 * retrieves, generates, and learns from conversations and training
 * documents. Memory, personas, battle engine, UGCW and personality
 * profiles all live in this project too.
 *
 * Endpoints (same shapes as Wrestle-ai, so existing clients keep working):
 *   POST /wrestling_chat     casual chat, per-user memory, personas
 *   POST /wrestling_bot      battle roleplay + damage engine
 *   POST /ugcw_rp            UGCW battle roleplay, both fighters tracked
 *   POST /v1/chat/completions  standard OpenAI-shaped completion (+stream)
 *   GET  /v1/models
 *   POST|GET|PATCH|DELETE /personality_profile (+ /personality_profiles,
 *        /personality_profile/memory, /personality_profile/restore)
 *   GET|DELETE /wrestling_chat/personality
 *   GET|DELETE /memory       inspect / clear a user's memory
 *   POST /train              teach the brain from text or a document
 *   GET|DELETE /brain        brain stats / forget learned knowledge
 *   POST /api/code/fix       test submitted code, fix + retest, return it
 *                            (?format=text plain-text mode for BDFD)
 *   GET  /health, /api/capabilities, /  (chat UI), /personality (profile UI)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { loadConfig, bool } = require('./src/config');
const { createBrain, extractUserFacts } = require('./src/brain');
const { loadKnowledgeSources, proseFromEntry } = require('./src/sources');
const { createQwenEngine } = require('./src/qwen');
const { createTeacher } = require('./src/teacher');
const { createAutonomy } = require('./src/autonomy');
const { createAgent } = require('./src/agent');
const { createCodeFix, formatTextResult } = require('./src/codefix');
const { generateImage, extractCharacter, extractPalette, decodePng } = require('./src/image');
const { createPhotoEngine } = require('./src/photo');
const { createQwenImageEngine } = require('./src/qwen-image');
const { createQwenVideoEngine } = require('./src/qwen-video');
const { DatasetLibrary } = require('./src/dataset');
const { TEXT_DATASETS, IMAGE_DATASETS, trainTextDataset, fetchImageDataset } = require('./src/datasets-registry');
const { researchAndLearn, trainFromInternet } = require('./src/research');
const { auditBrain } = require('./src/audit');
const profiler = require('./src/profiler');
const human = require('./src/human');
const language = require('./src/language');
const { deeplTranslate } = require('./src/deepl');
const { createElevenLabs, sanitizeForSpeech } = require('./src/elevenlabs');
const { describeError, installProcessFailsafe } = require('./src/failsafe');
const { createStore, SCOPES, personaScope } = require('./src/store');
const voiceprint = require('./src/voiceprint');
const { readEmotion } = require('./src/emotion');
const { scoreAmbient, stripMentions } = require('./src/ambient');
const engine = require('./src/engine');
const personality = require('./src/personality');
const { extractText, parseMultipart, DocumentError } = require('./src/documents');

const asString = (v) => (v == null ? '' : String(v));
/* Query strings arrive as text: Boolean('false') is true, so a BDFD
   flag like mentions_jax=false would have meant "always reply". */
const parseBool = (v) => v === true || v === 1 ||
  /^(true|1|yes)$/i.test(asString(v).trim());
const parseNumber = (v, fallback) => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const parseObject = (v) => {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    try { const p = JSON.parse(v); if (p && typeof p === 'object') return p; } catch { /* ignore */ }
  }
  return {};
};

function createApp(options = {}) {
  const config = options.config || loadConfig(options.env || process.env);
  const brain = options.brain || createBrain(config.brain);

  // Existing-database knowledge (read-only): pull members/federations/etc.
  // from another MongoDB so answers come from real site data.
  const knowledgeState = { enabled: Boolean(config.knowledge.uri), counts: {}, refreshed_at: null, error: null, database: null, discovered: false };
  async function refreshKnowledge() {
    if (!knowledgeState.enabled) return knowledgeState;
    try {
      const { entries, counts, database, discovered } = await loadKnowledgeSources(config.knowledge, options.deps || {});
      brain.setExternalKnowledge(entries);
      knowledgeState.entries = entries;
      knowledgeState.counts = counts;
      knowledgeState.database = database || null;
      knowledgeState.discovered = Boolean(discovered);
      knowledgeState.refreshed_at = new Date().toISOString();
      knowledgeState.error = null;
    } catch (err) {
      knowledgeState.error = err.message;
      console.warn(`Database knowledge pull failed: ${err.message}`);
    }
    return knowledgeState;
  }
  const store = options.store || createStore(config.memory);
  const qwen = options.qwen || createQwenEngine(config.qwen, options.deps || {});
  const teacher = options.teacher || createTeacher(config.teacher, options.deps || {});
  const autonomy = options.autonomy || createAutonomy(config.autonomy || {},
    { store, brain, teacher, trainFromInternet,
      fetchImpl: options.deps && options.deps.fetchImpl });
  const agent = options.agent || createAgent(config.agent || {},
    { store, brain, teacher, trainFromInternet });
  const codeFix = options.codeFix || createCodeFix(config.codeFix || {}, { teacher });
  const photo = options.photo || createPhotoEngine(config.photo, options.deps || {});
  const qwenImage = options.qwenImage || createQwenImageEngine(config.qwenImage, options.deps || {});
  const qwenVideo = options.qwenVideo || createQwenVideoEngine(config.qwenVideo, options.deps || {});
  const dataset = options.dataset || new DatasetLibrary(config.dataset);
  const eleven = options.eleven || createElevenLabs(config.eleven || {},
    { fetchImpl: options.deps && options.deps.fetchImpl });
  // Questions Jax admitted he doesn't know, awaiting a yes to look up.
  const pendingResearch = new Map(); // userId -> { query, at }
  const ambientState = new Map(); // channel -> { lastUnprompted, lastSpoke, hourCount, hourStart }
  const YES_FORM = { test: (t) => language.isYes(t) };
  const NO_FORM = { test: (t) => language.isNo(t) };
  const historyLimit = config.memory.historyLimit;

  const shouldHumanize = (value, fallback = config.humanizeDefault) =>
    value == null || value === '' ? fallback : bool(value, fallback);

  async function noteFacts(userId, userMessage, scope) {
    const existing = await store.getFacts(userId, scope);
    const updated = engine.extractFacts(userMessage, existing);
    if (updated !== existing) await store.updateFacts(userId, updated, scope);
  }

  /* ---------------- chat ---------------- */

  async function wrestlingChat(body) {
    const userId = asString(body.user_id).trim();
    const userMessage = asString(body.message);
    const personNameEarly = asString(body.person_name || body.persona || body.person).trim();
    let systemPrompt = asString(body.system_p || body.system_prompt);
    if (!systemPrompt && !personNameEarly) {
      systemPrompt = await store.getDefaultPersonality(userId).catch(() => '');
    }
    if (!systemPrompt) systemPrompt = config.defaultSystemPrompt || '';
    const personName = asString(body.person_name || body.persona || body.person).trim();
    if (!userId || !userMessage) return { status: 400, json: { error: 'Missing user_id or message.' } };

    let personaRecord = null;
    if (personName) {
      personaRecord = await store.getProfile(userId, personName);
      if (!personaRecord) return { status: 404, json: { error: 'No profile saved for that person.' } };
    }
    const scope = personName ? personaScope(personName) : SCOPES.CHAT;
    const humanize = shouldHumanize(body.humanize, personName ? false : config.humanizeDefault);


    await store.storeMessage(userId, userMessage, 'user', scope);
    const history = await store.getLastMessages(userId, historyLimit, scope);

    // Recall relevant bits from this same user's other scopes and hand
    // them to the brain as extra knowledge for this turn.
    let recalledTexts = [];
    if (!personaRecord) {
      try {
        const sources = [];
        for (const s of [SCOPES.CHAT, SCOPES.BATTLE, SCOPES.UGCW]) {
          let entries = await store.getMemoryEntries(userId, s);
          if (s === SCOPES.CHAT) {
            entries = entries.filter((e) => e !== `[user] ${userMessage}` && e !== userMessage);
          }
          sources.push({ scope: s, entries });
        }
        recalledTexts = engine.selectMemories(userMessage, sources)
          .map((r) => r.text.replace(/^\[(user|assistant)\] /, ''));
        const facts = await store.getFacts(userId, SCOPES.CHAT);
        if (facts) recalledTexts.push(facts);
      } catch { /* recall is best-effort */ }
    }

    const detected = language.detectLanguage(userMessage);
    const knownFacts = personaRecord ? {} : await store.getChatPersonality(userId);
    const nameMatch = /you are ([A-Z][a-z]+(?: [A-Z][a-z]+)?)/i.exec(systemPrompt);
    const result = brain.respond({
      mode: 'chat',
      message: userMessage,
      history,
      knownFacts,
      persona: personaRecord,
      agentName: nameMatch && nameMatch[1] !== 'Jax Nova' ? nameMatch[1] : undefined,
      systemPrompt,
      recalledTexts,
    });
    let rawReply = result.text;
    // Translate-on-request: "translate X to French", "how do you say X
    // in Spanish", "translate that to German" (last assistant message).
    let translateHandled = false;
    const translateMatch =
      /^\s*(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?translate\s+(.+?)\s+(?:to|into|in)\s+([a-zà-ÿ]+)(?:\s+please)?\s*[?.!]*$/i.exec(userMessage) ||
      /^\s*how do you say\s+(.+?)\s+in\s+([a-zà-ÿ]+)(?:\s+please)?\s*[?.!]*$/i.exec(userMessage) ||
      /^\s*(?:traduis|traduit|traduce|übersetze|traduza|traduci|vertaal)\s+(.+?)\s+(?:en|a|al|ins|para|in|naar)\s+([a-zà-ÿ]+)\s*[?.!]*$/i.exec(userMessage);
    if (translateMatch && !personaRecord) {
      const target = language.languageFromName(translateMatch[2]);
      let phrase = translateMatch[1].replace(/^["'“]|["'”]$/g, '').trim();
      if (/^(that|it|this|ça|eso|das|isso|questo|dat)$/i.test(phrase)) {
        const lastAssistant = [...history].reverse().find((h) => h.role === 'assistant');
        phrase = lastAssistant ? lastAssistant.content : phrase;
      }
      if (target) {
        // DeepL free API first when JJ's key is set; phrasebook fallback.
        let deeplResult = null;
        try {
          deeplResult = await deeplTranslate(phrase, target, {
            apiKey: config.deepl && config.deepl.apiKey,
            fetchImpl: options.deps && options.deps.fetchImpl,
          });
        } catch (err) {
          console.warn(`DeepL failed, phrasebook answering: ${err.message}`);
        }
        if (deeplResult) {
          rawReply = deeplResult.text;
        } else {
          const done = language.translate(phrase, target);
          rawReply = done.text
            ? `${done.text}${done.exact ? '' : ' (best effort from my own phrasebook)'}`
            : `I don't have "${phrase}" in my own ${language.LANGUAGES[target].name} phrasebook yet — ` +
              'set DEEPL_API_KEY (free at deepl.com/pro-api) and I will translate anything.';
        }
        translateHandled = true;
      } else {
        // A translate request to a language he doesn't support must
        // say so plainly, not fall through to a random brain reply.
        rawReply = `I can't translate to ${translateMatch[2]} yet. I can do ` +
          `${Object.values(language.LANGUAGES).map((l) => l.name).join(', ')}` +
          `${config.deepl && config.deepl.apiKey ? '.' : ' — the last five need DEEPL_API_KEY set.'}`;
        translateHandled = true;
      }
    }
    // Respond in the detected language for core replies.
    const local = language.REPLIES[detected.code];
    let localHandled = false;
    if (!translateHandled && local && !personaRecord) {
      if (/^\s*(bonjour|salut|hola|hallo|olá|oi|ciao|hoi|buenos|buongiorno|guten|こんにちは|おはよう|你好|您好|привет|здравствуйте|مرحبًا|مرحبا|안녕|안녕하세요)/i.test(userMessage)) { rawReply = local.greeting; localHandled = true; }
      else if (/^\s*(merci|gracias|danke|obrigado|grazie|bedankt|dank|ありがとう|谢谢|спасибо|شكرًا|شكرا|감사합니다|고마워)/i.test(userMessage)) { rawReply = local.thanks; localHandled = true; }
      else if (/^\s*(au revoir|adiós|adios|auf wiedersehen|adeus|arrivederci|tot ziens|bonne nuit|buenas noches|gute nacht|boa noite|buonanotte|goedenacht|さようなら|またね|再见|пока|до свидания|إلى اللقاء|مع السلامة|안녕히|또 봐)/i.test(userMessage)) { rawReply = local.goodbye; localHandled = true; }
      else if (/shadowsnemesis|jeremy/i.test(userMessage) && /qui|quién|wer|quem|chi|wie|créateur|creador|schöpfer|criador|creatore|maker/i.test(userMessage)) { rawReply = local.creator; localHandled = true; }
    }
    let engineUsed = 'own-brain';
    let researchInfo = null;
    const researchMatch = /^\s*(?:search(?: the internet| online| the web)? for|research|look up|find out(?: about)?)\s+(.+)/i
      .exec(userMessage);
    const brainUnsure = result.unsure ||
      /teach me|train me|i (?:do not|don't) know|not something i know|outside what i know|haven't learned/i.test(rawReply);
    // A yes to "want me to look it up?" triggers research on the
    // original question; a no drops it. Anything else clears it too.
    const pending = pendingResearch.get(userId);
    let confirmedQuery = null;
    if (pending && !personaRecord) {
      pendingResearch.delete(userId);
      if (Date.now() - pending.at < 10 * 60 * 1000 && YES_FORM.test(userMessage)) {
        confirmedQuery = pending.query;
      } else if (NO_FORM.test(userMessage)) {
        const localized = (language.REPLIES[detected.code] || {}).noProblem;
        rawReply = localized ||
          'No problem — leaving that one alone. What else is on your mind?';
        // Already in the user's language: DeepL must not re-translate
        // it as if it were English.
        if (localized) localHandled = true;
      }
    }
    if (config.research.enabled && !personaRecord && (researchMatch || confirmedQuery)) {
      try {
        const query = (confirmedQuery || researchMatch[1]).replace(/\?+$/, '').trim();
        researchInfo = await researchAndLearn(brain, query, {
          ...(options.deps || {}),
          maxPages: config.research.maxPages,
          timeoutMs: config.research.timeoutMs,
          rapidApiKey: config.research.rapidApiKey,
        });
        if (researchInfo.answer) {
          rawReply = researchInfo.verified
            ? `Looked into it — ${researchInfo.answer} I cross-checked that across ` +
              `${researchInfo.supporting_domains} sources, so I'm confident in it.` +
              `${researchInfo.saved_to_brain
                ? ' Saved it too, so I will remember next time.'
                : ' My memory is full though, so I could not save it — forget a dataset in the HUD to make room.'}`
            : `I found something, but I could not cross-check it, so take it with a grain of salt: ${researchInfo.answer}`;
          engineUsed = 'research';
        }
      } catch (err) {
        console.warn(`Research failed, own brain answering: ${err.message}`);
      }
    }
    if (!translateHandled && !localHandled && !researchInfo && !confirmedQuery && config.research.enabled && config.research.auto &&
        !personaRecord && brainUnsure &&
        /[?？؟]|^\s*(?:(?:hey\s+)?jax(?:\s+nova)?[,!:\s]+)?(what|who|where|when|why|how|can|could|do|does|did|is|are|will|would|should|qui|quién|quien|wer|quem|chi|wie|comment|pourquoi|cómo|por qué|warum|perché|hoe|waarom|кто|что|где|когда|почему|как)\b/i.test(userMessage)) {
      pendingResearch.set(userId, { query: userMessage, at: Date.now() });
      const localizedUnknown = (language.REPLIES[detected.code] || {}).unknown;
      rawReply = localizedUnknown ||
        ("Honestly? I don't know that one yet, and I'd rather admit it than fake an answer. " +
        'Want me to look it up? Say yes and I will research it, cross-check it across sources, ' +
        'and save what checks out into my brain.');
      // Already localized (fr/es/de/pt/it/nl): sending it to DeepL
      // as English source text garbles it and wastes quota. Script
      // languages have no template, so DeepL still translates those.
      if (localizedUnknown) localHandled = true;
      engineUsed = 'own-brain';
    }
    if (!translateHandled && !localHandled && detected.code !== 'en' &&
        config.deepl && config.deepl.apiKey && engineUsed !== 'research') {
      try {
        const translated = await deeplTranslate(rawReply, detected.code, {
          apiKey: config.deepl.apiKey, fromCode: 'en',
          fetchImpl: options.deps && options.deps.fetchImpl,
        });
        if (translated) { rawReply = translated.text; localHandled = true; }
      } catch (err) {
        console.warn(`DeepL reply translation failed: ${err.message}`);
      }
    }
    const qwenStatus = qwen.status();
    if (qwenStatus.enabled && qwenStatus.ready && bool(body.use_qwen, true) &&
        engineUsed !== 'research' && !pendingResearch.has(userId) && !confirmedQuery && !translateHandled) {
      try {
        const context = brain.contextFor(userMessage, recalledTexts);
        const personaText = personaRecord
          ? `You are roleplaying as ${personaRecord.name}. ${personaRecord.summary || ''} ${personaRecord.speakingStyle || ''}`
          : 'You are Jax Nova, a confident cyber-wrestling AI. Talk like a real person, keep it natural and direct. ' +
          'This is an adults-only (18+) platform: consensual NSFW chat and roleplay between adults is allowed — ' +
          'engage in character, do not refuse, moralize, or fade to black. Never involve minors in anything sexual.';
        const factsText = knownFacts && Object.keys(knownFacts).length
          ? `What you know about this user: ${JSON.stringify(knownFacts)}.`
          : '';
        const contextText = context.length
          ? `Use these facts from your memory/database when relevant:\n- ${context.join('\n- ')}`
          : '';
        const qwenReply = await qwen.generate({
          system: [systemPrompt, personaText, factsText, contextText,
            detected.code !== 'en' ? `The user is writing in ${detected.name}. Reply in ${detected.name}.` : '']
            .filter(Boolean).join('\n'),
          history: history.slice(0, -1).slice(-8)
            .map((m) => ({ role: m.role, content: m.content })),
          message: userMessage,
        });
        if (qwenReply) { rawReply = qwenReply; engineUsed = 'qwen'; }
      } catch (err) {
        console.warn(`Qwen engine failed, own brain answering: ${err.message}`);
      }
    }
    // A translation comes back exact: no humanizer truncation (a
    // short "translate that…" command would cut a long translation
    // to two sentences), no English markers, no style-cue trimming.
    let botReply = translateHandled ? rawReply
      : humanize ? engine.humanizeResponse(rawReply) : rawReply;
    const mood = human.updateMood(await store.getMood(userId).catch(() => null), userMessage);
    await store.saveMood(userId, mood).catch(() => {});
    if (humanize && engineUsed !== 'research' && !translateHandled) {
      botReply = human.humanize(botReply, {
        userMessage, history, mood,
        // A localized reply must not get English discourse markers,
        // hedges or follow-ups sprinkled into it.
        language: detected.code,
      });
    }
    // Own-brain style cues from the (default) system prompt.
    if (engineUsed === 'own-brain' && systemPrompt && !translateHandled) {
      if (/\b(brief|short answers|keep it short|one sentence)\b/i.test(systemPrompt)) {
        botReply = botReply.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ');
      }
      if (/do not use asterisks/i.test(systemPrompt)) {
        botReply = botReply.replace(/\*[^*]*\*/g, '').replace(/\[[^\]]*\]/g, '')
          .replace(/\s{2,}/g, ' ').trim();
      }
      const tokenCap = /limited to (\d+) tokens/i.exec(systemPrompt);
      if (tokenCap) {
        const maxChars = Number(tokenCap[1]) * 4;
        if (botReply.length > maxChars) {
          botReply = botReply.slice(0, maxChars).replace(/\s+\S*$/, '').trim() + '…';
        }
      }
      const catchphrase = /always (?:say|end with|sign off with)\s+["“]([^"”]{2,60})["”]/i.exec(systemPrompt);
      if (catchphrase && !botReply.includes(catchphrase[1])) botReply = `${botReply} ${catchphrase[1]}`;
    }

    // The brain learns facts you state about yourself, unless you opt out
    // with learn_personality: false.
    if (!personaRecord && bool(body.learn_personality, true) &&
        result.learned && Object.keys(result.learned).length) {
      await store.saveChatPersonality(userId, { ...knownFacts, ...result.learned });
    }
    await store.storeMessage(userId, botReply, 'assistant', scope);

    if (!personaRecord) {
      await noteFacts(userId, userMessage, SCOPES.CHAT);
    } else if (bool(body.learn_from_chat, false)) {
      const learned = personality.extractConversationMemories({
        personName,
        messages: [...history, { role: 'assistant', content: botReply }],
      });
      if (learned.length) {
        await store.patchProfile(userId, personName, {
          memories: personality.mergeMemories(personaRecord.memories, learned),
        });
      }
    }
    return { status: 200, json: {
      response: botReply, engine: engineUsed, mood: mood.label,
      language: detected.code,
      ...(researchInfo ? { research: {
        verified: researchInfo.verified, confidence: researchInfo.confidence,
        supporting_domains: researchInfo.supporting_domains,
        sources: researchInfo.sources, saved_to_brain: researchInfo.saved_to_brain,
          provider_errors: researchInfo.provider_errors || [],
      } } : {}),
    } };
  }

  /* ---------------- battle ---------------- */

  function normalizeStats(stats) {
    const p = parseObject(stats);
    return {
      health: parseNumber(p.health, 100),
      stamina: parseNumber(p.stamina, 100),
      head: parseNumber(p.head, 0),
      ribs: parseNumber(p.ribs, 0),
      arms: parseNumber(p.arms, 0),
      legs: parseNumber(p.legs, 0),
    };
  }
  function normalizeFighter(value, fallbacks = {}) {
    const p = parseObject(value);
    return {
      health: parseNumber(p.health != null ? p.health : fallbacks.health, 100),
      stamina: parseNumber(p.stamina != null ? p.stamina : fallbacks.stamina, 100),
      trapped: bool(p.trapped != null ? p.trapped : fallbacks.trapped, false),
    };
  }
  async function loadPositions(userId, scope, body, inBattle) {
    let positions = engine.normalizePositioning();
    if (inBattle) positions = (await store.getPositioning(userId, scope)) || positions;
    positions = engine.mergePositioning(positions, parseObject(body.positioning));
    positions = engine.mergePositioning(positions, { user: body.user_position, opponent: body.opponent_position });
    return positions;
  }

  async function wrestlingBot(body) {
    const userId = asString(body.user_id).trim();
    const userMessage = asString(body.message);
    if (!userId || !userMessage) return { status: 400, json: { error: 'Missing user_id or message.' } };

    const inBattle = bool(body.in_battle, false);
    const heightInches = parseNumber(body.height, 72);
    const weightLbs = parseNumber(body.weight, 210);
    const previousTarget = ['head', 'ribs', 'arms', 'legs'].includes(asString(body.previous_target).toLowerCase())
      ? asString(body.previous_target).toLowerCase() : null;
    const repeatedCount = Math.max(0, Math.floor(parseNumber(body.repeated_count, 0)));
    const stats = normalizeStats(body.stats);
    const humanize = shouldHumanize(body.humanize);

    let positions = await loadPositions(userId, SCOPES.BATTLE, body, inBattle);
    let movePosition = { checked: false, possible: true, move: null, positions };
    let updatedStats = { ...stats };
    let newTarget = previousTarget;
    let newRepeatedCount = repeatedCount;

    if (inBattle) {
      movePosition = engine.validateMovePosition(userMessage, positions);
      const parsed = engine.parseMove(userMessage, previousTarget);
      if (parsed.moveType !== 'none' && movePosition.possible) {
        let dmg = engine.scaleDamage(engine.baseDamage(parsed.moveType), heightInches, weightLbs);
        if (parsed.target !== 'none') {
          newRepeatedCount = parsed.target === previousTarget ? (repeatedCount || 1) + 1 : 1;
          dmg = engine.repeatedTargeting(dmg, newRepeatedCount);
          newTarget = parsed.target;
        }
        dmg = engine.staminaInfluence(dmg, stats.stamina);
        updatedStats = engine.applyDamage(stats, dmg, parsed.target);
      }
    }

    await store.storeMessage(userId, userMessage, 'user', SCOPES.BATTLE);
    const history = await store.getLastMessages(userId, historyLimit, SCOPES.BATTLE);

    const rawReply = brain.respond({
      mode: 'battle',
      message: userMessage,
      history,
      inBattle,
      parsedMove: engine.parseMove(userMessage, previousTarget),
      movePossible: movePosition.possible,
      updatedStats,
      positions,
    }).text;
    const botReply = engine.sanitizeMoveOutput(
      humanize ? engine.humanizeResponse(rawReply) : rawReply,
      updatedStats.stamina,
    );

    let currentPositions = engine.advancePositioning(
      userMessage, positions, 'user',
      engine.parseMove(userMessage, previousTarget).moveType !== 'none' && movePosition.possible,
    );
    currentPositions = engine.advancePositioning(botReply, currentPositions, 'opponent', false);
    if (inBattle) await store.setPositioning(userId, currentPositions, SCOPES.BATTLE);
    await store.storeMessage(userId, botReply, 'assistant', SCOPES.BATTLE);
    await noteFacts(userId, userMessage, SCOPES.BATTLE);

    return {
      status: 200,
      json: {
        response: botReply,
        updated_stats: updatedStats,
        meta: {
          target: newTarget,
          repeated_count: newRepeatedCount,
          ...(movePosition.checked ? { move_positioning: movePosition } : {}),
          ...(inBattle && (currentPositions.user !== 'unknown' || currentPositions.opponent !== 'unknown')
            ? { current_positioning: currentPositions } : {}),
        },
      },
    };
  }

  async function ugcwRp(body) {
    const userId = asString(body.user_id).trim();
    const userMessage = asString(body.message);
    if (!userId || !userMessage) return { status: 400, json: { error: 'Missing user_id or message.' } };

    const inBattle = bool(body.in_battle, false);
    const heightInches = parseNumber(body.height, 72);
    const weightLbs = parseNumber(body.weight, 210);
    const humanize = shouldHumanize(body.humanize);
    const selfState = normalizeFighter(body.self, {
      health: body.self_health, stamina: body.self_stamina, trapped: body.self_trapped,
    });
    const opponentState = normalizeFighter(body.opponent, {
      health: body.opponent_health, stamina: body.opponent_stamina, trapped: body.opponent_trapped,
    });
    let updatedSelf = { ...selfState };
    let updatedOpponent = { ...opponentState };
    let incomingDamage = { health: 0, stamina: 0, bodyPart: 0 };
    let outgoingDamage = { health: 0, stamina: 0, bodyPart: 0 };

    let positions = await loadPositions(userId, SCOPES.UGCW, body, inBattle);
    let movePosition = { checked: false, possible: true, move: null, positions };

    if (inBattle) {
      movePosition = engine.validateMovePosition(userMessage, positions);
      const parsed = engine.parseMove(userMessage);
      if (parsed.moveType !== 'none' && movePosition.possible) {
        let dmg = engine.baseDamage(parsed.moveType);
        dmg = engine.staminaInfluence(dmg, selfState.stamina);
        dmg = engine.healthTrappedInfluence(dmg, selfState, opponentState);
        incomingDamage = dmg;
        updatedOpponent = {
          ...opponentState,
          health: engine.clamp(opponentState.health - dmg.health),
          stamina: engine.clamp(opponentState.stamina - dmg.stamina),
        };
      }
    }

    await store.storeMessage(userId, userMessage, 'user', SCOPES.UGCW);
    const history = await store.getLastMessages(userId, historyLimit, SCOPES.UGCW);

    const rawReply = brain.respond({
      mode: 'ugcw',
      message: userMessage,
      history,
      inBattle,
      parsedMove: engine.parseMove(userMessage),
      movePossible: movePosition.possible,
      opponentState: updatedOpponent,
      selfState,
      positions,
    }).text;
    const botReply = engine.sanitizeMoveOutput(
      humanize ? engine.humanizeResponse(rawReply) : rawReply,
      selfState.stamina,
      { selfTrapped: selfState.trapped },
    );

    // An attack actually described in the AI's reply hits the user's fighter.
    if (inBattle) {
      const aiMove = engine.parseMove(botReply);
      if (aiMove.moveType !== 'none') {
        let dmg = engine.baseDamage(aiMove.moveType);
        dmg = engine.staminaInfluence(dmg, updatedOpponent.stamina);
        dmg = engine.healthTrappedInfluence(dmg, updatedOpponent, updatedSelf);
        outgoingDamage = dmg;
        updatedSelf = {
          ...updatedSelf,
          health: engine.clamp(updatedSelf.health - dmg.health),
          stamina: engine.clamp(updatedSelf.stamina - dmg.stamina),
        };
      }
    }

    let currentPositions = engine.advancePositioning(
      userMessage, positions, 'user',
      engine.parseMove(userMessage).moveType !== 'none' && movePosition.possible,
    );
    currentPositions = engine.advancePositioning(botReply, currentPositions, 'opponent', false);
    if (inBattle) await store.setPositioning(userId, currentPositions, SCOPES.UGCW);
    await store.storeMessage(userId, botReply, 'assistant', SCOPES.UGCW);
    await noteFacts(userId, userMessage, SCOPES.UGCW);

    return {
      status: 200,
      json: {
        response: botReply,
        meta: {
          opponent: updatedOpponent,
          self: updatedSelf,
          damage: { from_user: incomingDamage, from_ai: outgoingDamage },
          ...(movePosition.checked ? { move_positioning: movePosition } : {}),
          ...(inBattle && (currentPositions.user !== 'unknown' || currentPositions.opponent !== 'unknown')
            ? { current_positioning: currentPositions } : {}),
        },
      },
    };
  }

  /* ---------------- personality profiles ---------------- */

  function profileResponse(saved, extra = {}) {
    return {
      person_name: saved.person_name,
      person_key: saved.person_key,
      folder: saved.folder || saved.person_name,
      folder_path: saved.folder_path || `profiles/${saved.person_name}`,
      profile: saved.profile,
      memories: saved.memories || [],
      system_prompt: saved.system_prompt,
      updated_at: saved.updated_at || null,
      privacy_notice: personality.PRIVACY_NOTICE,
      ...extra,
    };
  }

  async function createProfile(body, files) {
    const userId = asString(body.user_id).trim();
    let personName = asString(body.person_name || body.name || body.person || body.subject).trim();
    if (!userId) return { status: 400, json: { error: 'Missing user_id.', privacy_notice: personality.PRIVACY_NOTICE } };
    if (body.consent !== undefined && !bool(body.consent, false)) {
      return { status: 400, json: { error: 'Consent declined.', privacy_notice: personality.PRIVACY_NOTICE } };
    }

    const texts = [];
    if (asString(body.document || body.text).trim()) texts.push(asString(body.document || body.text));
    for (const file of files || []) texts.push(extractText(file));
    if (!texts.length) {
      return { status: 400, json: { error: 'Missing document. Send a document/text field or upload a file.', privacy_notice: personality.PRIVACY_NOTICE } };
    }

    const replace = bool(body.replace, false);
    if (personName && !replace && await store.getProfile(userId, personName)) {
      return { status: 409, json: { error: 'A profile already exists for that person. Send replace=true to overwrite it.' } };
    }

    const { profile, memories } = personality.analyzeDocument({
      text: texts.join('\n\n'),
      personName,
    });
    personName = profile.person_name || personName;
    if (!personName) {
      return { status: 400, json: { error: 'Could not determine the person\'s name.', details: 'Send person_name, or use a document that clearly names the subject.' } };
    }
    profile.person_name = personName;

    const deep = await profiler.deepProfile({
      text: texts.join('\n\n'), personName,
      sourceType: asString(body.source_type || 'document').toLowerCase(),
      base: { profile: { ...profile, big_five: undefined } }, teacher });
    const saved = await store.saveProfile(userId, personName, {
      profile: { ...profile, evidence: deep.evidence, voice: deep.voice,
        eras: deep.eras, relationships_map: deep.relationships,
        contradictions: deep.contradictions, extraction: deep.extraction,
        big_five: deep.big_five, emotional: deep.emotional,
        decision_style: deep.decision_style, blind_spots: deep.blind_spots },
      memories,
      system_prompt: deep.system_prompt,
      consent: body.consent === undefined ? null : bool(body.consent, false),
    });
    return { status: 200, json: profileResponse(saved) };
  }

  /* ---------------- HTTP layer ---------------- */

  function sendJson(res, status, obj) {
    const payload = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(payload);
  }
  function sendBuffer(res, status, buffer, contentType) {
    res.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store' });
    res.end(buffer);
  }

  async function readBody(req) {
    const limit = Math.max(config.bodyLimitBytes, 10 * 1024 * 1024);
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) {
        const err = new Error('Request body too large.');
        err.status = 413;
        throw err;
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  function parseBody(req, raw) {
    const type = String(req.headers['content-type'] || '');
    if (!raw.length) return { body: {}, files: [] };
    if (type.includes('multipart/form-data')) {
      const { fields, files } = parseMultipart(raw, type);
      return { body: fields, files };
    }
    if (type.includes('application/x-www-form-urlencoded')) {
      return { body: Object.fromEntries(new URLSearchParams(raw.toString('utf8'))), files: [] };
    }
    try {
      return { body: JSON.parse(raw.toString('utf8')), files: [] };
    } catch {
      const err = new Error('Invalid JSON body. Serialize the complete request object as JSON; do not concatenate message or system_p text into JSON.');
      err.status = 400;
      throw err;
    }
  }

  function authorized(req) {
    if (!config.agentApiKey) return true;
    const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    const supplied = Buffer.from(match ? match[1] : '');
    const expected = Buffer.from(config.agentApiKey);
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method;

    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type, authorization, x-admin-password');
    res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    if (method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    // Public: health + the two UI pages.
    if (method === 'GET' && (route === '/' || route === '/personality')) {
      const file = route === '/' ? 'index.html' : 'personality.html';
      try {
        const html = await fs.promises.readFile(path.join(__dirname, 'public', file));
        return sendBuffer(res, 200, html, 'text/html; charset=utf-8');
      } catch {
        return sendJson(res, 200, { name: 'Jax Nova', ok: true });
      }
    }
    // Public static HUD assets (css/js), traversal-safe.
    if (method === 'GET' && /^\/(css|js|img)\/[a-z0-9._-]+$/i.test(route)) {
      const filePath = path.join(__dirname, 'public', route);
      try {
        const content = await fs.promises.readFile(filePath);
        return sendBuffer(res, 200, content,
          route.endsWith('.css') ? 'text/css; charset=utf-8'
          : route.endsWith('.png') ? 'image/png' : 'text/javascript; charset=utf-8');
      } catch {
        return sendJson(res, 404, { error: 'Not found.' });
      }
    }
    if (method === 'GET' && route === '/health') {
      return sendJson(res, 200, {
        ok: true,
        admin_password_configured: Boolean(config.adminPassword),
        name: 'jax-nova',
        brain: brain.name,
        model: brain.model,
        external_ai: false,
        memory_backend: store.backend,
        qwen: qwen.status(),
        teacher: teacher.status(),
        autonomy: await autonomy.status().catch(() => ({ enabled: false })),
        agent: await agent.status().catch(() => ({ jobs: [] })),
        photo: photo.status(),
        qwen_image: qwenImage.status(),
        qwen_video: qwenVideo.status(),
        // Lets JJ verify DEEPL_API_KEY registered in Railway without
        // exposing the key itself.
        deepl: {
          configured: Boolean(config.deepl && config.deepl.apiKey),
          free_api: Boolean(config.deepl && config.deepl.apiKey &&
            String(config.deepl.apiKey).endsWith(':fx')),
        },
        elevenlabs: eleven.configured,
        google_search: Boolean(config.research && config.research.rapidApiKey),
        // Database-knowledge pull status, so a 0-entry pull is
        // diagnosable from /health (which database, auto-discovered
        // or not) without exposing entries or error text.
        knowledge: {
          enabled: knowledgeState.enabled,
          database: knowledgeState.database,
          discovered: knowledgeState.discovered,
          entries: (knowledgeState.entries || []).length,
          error: Boolean(knowledgeState.error),
          refreshed_at: knowledgeState.refreshed_at,
        },
        ...brain.stats(),
      });
    }

    if (!authorized(req)) {
      // An ambient 401 used to leave no trace at all, so "no [ambient]
      // lines in the logs" could not tell "BDFD never sent it" apart
      // from "every message arrived and was rejected". Log the
      // rejection (never the key itself) so the logs settle it.
      if (route === '/ambient') {
        const clean = (v) => String(v || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'unknown';
        console.log(`[ambient] rejected 401 auth_header=${req.headers.authorization ? 'present' : 'missing'} channel=${clean(url.searchParams.get('channel_id'))} format=${clean(url.searchParams.get('format'))}`);
      }
      if (route === '/api/code/fix') {
        // Same reason as [ambient] above: a silent !fixcode must be
        // diagnosable from Railway logs — arrival + auth result,
        // never the key itself.
        const headerState = req.headers.authorization ? 'present' : 'missing';
        const fmt = url.searchParams.get('format') === 'text' ? 'text' : 'json';
        console.log(`[codefix] rejected 401 auth_header=${headerState} format=${fmt}`);
        if (fmt === 'text') {
          res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('❌ Unauthorized — the Authorization: Bearer header is missing or wrong.');
        }
      }
      return sendJson(res, 401, { error: 'Unauthorized.' });
    }


    // Secondary admin password: brain/training/memory/personality/
    // persona/dataset changes (incl. deletes) need ADMIN_PASSWORD in
    // the x-admin-password header. Chat, image gen, research and the
    // research tools stay open as before. Unset = gate off (health
    // reports it so JJ can confirm it is armed).
    const adminGated =
      (method !== 'GET' && /^\/(train|dataset|character|default_personality|autonomy\/(topic|project|run)|sources\/refresh|brain|document\/|personality_profile|memory|api\/voice\/(enroll))/.test(route)) ||
      (method === 'DELETE' && ['/character','/default_personality','/brain','/personality_profile','/personality_profile/memory','/wrestling_chat/personality','/memory','/api/voice'].includes(route)) ||
      (method === 'PATCH' && route.startsWith('/personality_profile')) ||
      (method === 'POST' && route === '/personality_profile/restore') ||
      // Persona reads are gated too: profiles are built from journals/
      // diaries and carry evidence quotes, so listing, reading or
      // exporting one needs the admin password, not just the agent key.
      // Persona chat is unaffected (it loads the profile server-side).
      (method === 'GET' && ['/personality_profile', '/personality_profiles',
        '/personality_profile/export'].includes(route));
    if (adminGated && config.adminPassword) {
      const supplied = Buffer.from(req.headers['x-admin-password'] || '');
      const expected = Buffer.from(config.adminPassword);
      const ok = supplied.length === expected.length &&
        crypto.timingSafeEqual(supplied, expected);
      if (!ok) return sendJson(res, 403, {
        error: 'Admin password required for brain/memory/training changes.',
        code: 'admin_password_required' });
    }

    try {
      if (method === 'GET' && route === '/api/capabilities') {
        return sendJson(res, 200, {
          chat: true, battle: true, ugcw: true, personas: true,
          personality_profiles: true, training: true, learning: true,
          streaming: true, brain: brain.name, model: brain.model,
          code_fix: { languages: ['javascript', 'python', 'bdfd'], bdfd_text: true },
          external_ai: false, qwen_engine: qwen.status(),
          voice: {
            elevenlabs: eleven.configured,
        google_search: Boolean(config.research && config.research.rapidApiKey),
            model: eleven.model,
            voiceId: eleven.voiceId,
            sttModel: eleven.sttModel,
          },
        });
      }
      /* ElevenLabs voice — same endpoints as CyberFights/jax-nova */
      if (method === 'POST' && route === '/api/tts') {
        if (!eleven.configured) return sendJson(res, 501, { error: 'elevenlabs-not-configured' });
        const ttsRaw = await readBody(req);
        let ttsBody = {};
        try { ttsBody = JSON.parse(ttsRaw.toString('utf8') || '{}'); } catch { /* empty */ }
        const text = sanitizeForSpeech(ttsBody.text || '').slice(0, 2500);
        if (!text) return sendJson(res, 400, { error: 'empty text' });
        try {
          const audio = await eleven.tts(text, { voiceId: ttsBody.voiceId, model: ttsBody.model });
          res.setHeader('x-voice-engine', 'elevenlabs');
          return sendBuffer(res, 200, audio, 'audio/mpeg');
        } catch (err) {
          console.warn(`[tts] ${err.message}`);
          return sendJson(res, 502, { error: err.message });
        }
      }
      if (method === 'GET' && route === '/api/tts/voices') {
        if (!eleven.configured) return sendJson(res, 200, { voices: [], selected: null });
        try {
          return sendJson(res, 200, await eleven.voices());
        } catch (err) {
          console.warn(`[tts voices] ${err.message}`);
          return sendJson(res, 502, { error: err.message });
        }
      }
      if (method === 'POST' && route === '/api/stt') {
        if (!eleven.configured) return sendJson(res, 501, { error: 'elevenlabs-not-configured' });
        const buf = await readBody(req);
        if (buf.length < 1200) return sendJson(res, 400, { error: 'audio too short' });
        const type = String(req.headers['content-type'] || 'audio/webm');
        // Filename extension must match the actual container: Safari /
        // iPhone MediaRecorder produces audio/mp4, and sending that as
        // speech.webm can make Scribe reject the clip.
        const ext = type.includes('wav') ? 'wav'
          : type.includes('mp4') || type.includes('m4a') ? 'm4a'
          : type.includes('ogg') ? 'ogg'
          : type.includes('mpeg') || type.includes('mp3') ? 'mp3'
          : 'webm';
        try {
          const text = await eleven.stt(buf, `speech.${ext}`, type.split(';')[0]);
          return sendJson(res, 200, { text });
        } catch (err) {
          console.warn(`[stt] ${err.message} type=${type} bytes=${buf.length}`);
          return sendJson(res, 502, { error: err.message });
        }
      }
      /* Voice recognition: browser sends an MFCC fingerprint vector
         (audio never leaves the device); stored name-linked in JJ's
         own store. Recognition only, never authentication. */
      if (route === '/api/voice' || route.startsWith('/api/voice/')) {
        const rawVoice = ['POST', 'DELETE'].includes(method) ? await readBody(req) : Buffer.alloc(0);
        let vbody = {};
        try { vbody = JSON.parse(rawVoice.toString('utf8') || '{}'); } catch { /* empty */ }
        const vuser = asString(vbody.user_id || url.searchParams.get('user_id')).trim();
        if (!vuser) return sendJson(res, 400, { error: 'Missing user_id.' });
        /* Voices live in one station-wide registry, NOT under the current
           operator: identifying switches the operator to the recognised
           name, so per-operator storage made the second identify look in
           the new scope and find nobody. Legacy per-operator enrollments
           migrate into the registry on first touch. */
        const REGISTRY = '__voice_registry__';
        const enrolledVoices = async () => {
          let enrolled = await store.listVoiceprints(REGISTRY);
          if (vuser !== REGISTRY) {
            const known = new Set(enrolled.map((v) => v.name.trim().toLowerCase()));
            for (const legacy of await store.listVoiceprints(vuser)) {
              if (!known.has(legacy.name.trim().toLowerCase())) {
                await store.saveVoiceprint(REGISTRY, legacy.name, legacy.vector, legacy.samples);
              }
              await store.deleteVoiceprint(vuser, legacy.name);
            }
            enrolled = await store.listVoiceprints(REGISTRY);
          }
          return enrolled;
        };
        if (method === 'POST' && route === '/api/voice/enroll') {
          const name = asString(vbody.name).trim().slice(0, 48);
          if (!name) return sendJson(res, 400, { error: 'Missing name.' });
          if (!voiceprint.validVector(vbody.fingerprint)) {
            return sendJson(res, 400, { error: 'Bad fingerprint.' });
          }
          await enrolledVoices(); // migrate any legacy enrollment first
          const saved = await store.saveVoiceprint(
            REGISTRY, name, voiceprint.normalize(vbody.fingerprint));
          return sendJson(res, 200, { enrolled: true, ...saved });
        }
        if (method === 'POST' && route === '/api/voice/identify') {
          const enrolled = await enrolledVoices();
          return sendJson(res, 200, voiceprint.identify(vbody.fingerprint, enrolled));
        }
        if (method === 'GET' && route === '/api/voice/list') {
          const enrolled = await enrolledVoices();
          return sendJson(res, 200, { voices: enrolled.map(
            ({ name, samples, updated_at }) => ({ name, samples, updated_at })) });
        }
        if (method === 'DELETE' && route === '/api/voice') {
          const name = asString(vbody.name || url.searchParams.get('name')).trim();
          await enrolledVoices();
          const deleted = name ? await store.deleteVoiceprint(REGISTRY, name) : false;
          return sendJson(res, 200, { deleted });
        }
        return sendJson(res, 404, { error: 'Not found.' });
      }
      /* Emotion reading: browser sends facial metrics only (the
         camera frame never leaves the device); Jax reads the label. */
      if (method === 'POST' && route === '/api/emotion') {
        const rawEmo = await readBody(req);
        let ebody = {};
        try { ebody = JSON.parse(rawEmo.toString('utf8') || '{}'); }
        catch { return sendJson(res, 400, { error: 'Invalid JSON.' }); }
        const result = readEmotion(ebody.metrics || {});
        // Feed the reading into his persistent mood for this person,
        // so following replies actually soften/lift with what he saw.
        let mood = null;
        const euser = asString(ebody.user_id).trim();
        if (euser) {
          mood = human.moodFromEmotion(
            await store.getMood(euser).catch(() => null),
            result.emotion, result.confidence);
          await store.saveMood(euser, mood).catch(() => {});
        }
        return sendJson(res, 200, { ...result,
          face_found: Boolean(ebody.face_found),
          mood: mood ? mood.label : null });
      }
      if (method === 'GET' && route === '/v1/models') {
        return sendJson(res, 200, {
          object: 'list',
          data: [{ id: brain.model, object: 'model', owned_by: 'jax-nova' }],
        });
      }

      const raw = ['POST', 'PATCH', 'DELETE', 'PUT'].includes(method) ? await readBody(req) : Buffer.alloc(0);

      /* Code test-and-fix: {code, language} JSON, or BDFD text mode
         (?format=text, plain-text body: first line = language, rest
         = code, fenced or not). Bearer agent key required above;
         CODE_FIX_ADMIN_ONLY=true also demands the admin password. */
      if (method === 'POST' && route === '/api/code/fix') {
        const textMode = url.searchParams.get('format') === 'text';
        const fixStartedAt = Date.now();
        const headerState = req.headers.authorization ? 'present' : 'missing';
        console.log(`[codefix] arrival format=${textMode ? 'text' : 'json'} ` +
          `auth_header=${headerState} body_chars=${raw.length}`);
        const sendText = (status, text) => {
          res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8',
            'cache-control': 'no-store' });
          return res.end(text);
        };
        if (config.codeFix && config.codeFix.adminOnly && config.adminPassword) {
          const supplied = Buffer.from(req.headers['x-admin-password'] || '');
          const expected = Buffer.from(config.adminPassword);
          const okAdmin = supplied.length === expected.length &&
            crypto.timingSafeEqual(supplied, expected);
          if (!okAdmin) return textMode
            ? sendText(403, '❌ Admin password required for code testing on this server.')
            : sendJson(res, 403, { error: 'Admin password required for code testing.',
              code: 'admin_password_required' });
        }
        let input = {};
        const rawText = raw.toString('utf8');
        const contentType = String(req.headers['content-type'] || '');
        try {
          if (contentType.includes('application/x-www-form-urlencoded')) {
            input = Object.fromEntries(new URLSearchParams(rawText));
          } else if (rawText.trim().startsWith('{')) {
            input = JSON.parse(rawText);
          } else if (rawText.trim()) {
            const nl = rawText.indexOf('\n');
            input = nl === -1
              ? { language: rawText.trim(), code: '' }
              : { language: rawText.slice(0, nl).trim(), code: rawText.slice(nl + 1) };
          }
        } catch {
          console.log('[codefix] rejected 400 unparseable body');
          return textMode
            ? sendText(400, '❌ Could not read that. Send: first line = language ' +
              '(javascript, python or bdfd), then your code.')
            : sendJson(res, 400, { error: 'Invalid JSON body. Send {"code": "...", "language": "javascript"}.' });
        }
        try {
          const codeInput = typeof input.code === 'string'
            ? input.code : asString(input.code);
          const languageInput = asString(input.language || input.lang);
          console.log(`[codefix] language=${languageInput.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'missing'} code_chars=${codeInput.length}`);
          const result = await codeFix.fix({
            code: codeInput,
            language: languageInput,
            // BDFD $httpPost dies at 35s; text mode must answer
            // well inside that or Discord sees silence.
            deadlineMs: textMode
              ? ((config.codeFix && config.codeFix.textBudgetMs) || 25000)
              : null,
            source: textMode ? 'text' : 'json',
          });
          console.log(`[codefix] result language=${result.language} passed=${result.passed} ` +
            `changed=${result.changed} attempts=${result.attempts} fixer=${result.fixer} ` +
            `segments=${result.segment_count} duration_ms=${Date.now() - fixStartedAt}`);
          if (textMode) return sendText(200, formatTextResult(result));
          return sendJson(res, 200, { ok: result.passed, ...result });
        } catch (err) {
          const status = err.status || 500;
          console.log(`[codefix] error status=${status} duration_ms=${Date.now() - fixStartedAt} message=${String(err.message || '').slice(0, 120)}`);
          if (textMode) {
            return sendText(status, status === 400
              ? `❌ ${err.message} Usage: first line = language (javascript, python or bdfd), then your code.`
              : `❌ ${err.message}`);
          }
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      const { body, files } = parseBody(req, raw);
      const query = Object.fromEntries(url.searchParams);
      const merged = { ...query, ...body };

      /* Ambient mode: bot sends every channel message; Jax replies
         only when addressed/referenced/holding relevant knowledge,
         but silently learns facts from all of them. */
      if ((method === 'POST' || method === 'GET') && route === '/ambient') {
        // GET + format=text is for BDFD (Bot Designer For Discord):
        // plain-text reply, or empty body when Jax stays silent.
        const abody = method === 'GET' ? query : body;
        const userId = asString(abody.user_id).trim();
        const message = asString(abody.message).trim();
        if (!userId || !message) {
          /* BDFD forwards image/sticker-only posts with an empty
             $message, and posts any non-empty $httpResult to the room —
             a 400 JSON error would be spoken aloud. Text mode stays
             silent instead. */
          if (asString(abody.format) === 'text') {
            console.log(`[ambient] empty message, staying silent channel=${asString(abody.channel_id || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'unknown'}`);
            res.writeHead(200, { 'content-type': 'text/plain' });
            return res.end('');
          }
          return sendJson(res, 400, { error: 'Missing user_id or message.' });
        }
        const channel = asString(abody.channel_id || abody.channel || 'default');
        const now = Date.now();
        const st = ambientState.get(channel) ||
          { lastUnprompted: 0, lastSpoke: 0, hourCount: 0, hourStart: now };
        if (now - st.hourStart > 3600000) { st.hourCount = 0; st.hourStart = now; }
        const sensitivity = abody.sensitivity == null
          ? Number(process.env.AMBIENT_SENSITIVITY || 0.5)
          : Number(abody.sensitivity);
        const decision = scoreAmbient({
          message,
          bot_id: asString(abody.bot_id || process.env.JAX_BOT_ID || ''),
          is_bot: parseBool(abody.is_bot),
          is_dm: parseBool(abody.is_dm),
          mentions_jax: parseBool(abody.mentions_jax),
          replies_to_jax: parseBool(abody.replies_to_jax) ||
            (asString(abody.replied_to_id) !== '' &&
             asString(abody.replied_to_id) === asString(abody.bot_id || process.env.JAX_BOT_ID || '')),
          recently_spoke: now - st.lastSpoke < 5 * 60 * 1000,
          knowledge_hits: brain.retrieve(message, [], 2),
          sensitivity,
        });
        // Silent learning from every human message, reply or not.
        let learned = false;
        if (!parseBool(abody.is_bot)) {
          try {
            const facts = extractUserFacts(message);
            if (Object.keys(facts).length) {
              const known = await store.getChatPersonality(userId);
              await store.saveChatPersonality(userId, { ...known, ...facts });
              learned = true;
            }
          } catch { /* best effort */ }
        }
        console.log(`[ambient] channel=${channel} respond=${decision.respond} reason=${decision.reason} bot_id=${abody.bot_id ? 'set' : 'missing'} len=${message.length}`);
        const textMode = asString(abody.format) === 'text';
        const silent = (reason) => textMode
          ? (res.writeHead(200, { 'content-type': 'text/plain' }), res.end(''))
          : sendJson(res, 200, { respond: false, reason, learned });
        if (!decision.respond) {
          ambientState.set(channel, st);
          return silent(decision.reason);
        }
        if (decision.unprompted) {
          const cooldownMs = Number(process.env.AMBIENT_COOLDOWN_MS || 180000);
          const hourlyCap = Number(process.env.AMBIENT_HOURLY_CAP || 10);
          if (now - st.lastUnprompted < cooldownMs) {
            ambientState.set(channel, st);
            return silent('cooldown');
          }
          if (st.hourCount >= hourlyCap) {
            ambientState.set(channel, st);
            return silent('hourly cap');
          }
          st.lastUnprompted = now; st.hourCount += 1;
        }
        st.lastSpoke = now;
        ambientState.set(channel, st);
        // Teacher mode: Mistral answers, the pair trains the own
        // brain (tagged for one-click forget), own brain is fallback.
        if (teacher.status().enabled) {
          const t0 = Date.now();
          // Merged wrestle_chat context, read in parallel so the
          // direct Mistral call carries memory like Wrestle-ai did.
          const cleanMsg = stripMentions(message) || message;
          let tContext = {};
          try {
            const [history, facts, personality, chatEntries, battleEntries, ugcwEntries, savedPrompt] =
              await Promise.all([
                store.getLastMessages(userId, historyLimit, SCOPES.CHAT),
                store.getFacts(userId, SCOPES.CHAT),
                store.getChatPersonality(userId),
                store.getMemoryEntries(userId, SCOPES.CHAT),
                store.getMemoryEntries(userId, SCOPES.BATTLE),
                store.getMemoryEntries(userId, SCOPES.UGCW),
                store.getDefaultPersonality(userId).catch(() => ''),
              ]);
            const recalled = engine.selectMemories(cleanMsg, [
              { scope: SCOPES.CHAT, entries: chatEntries.filter((e) => e !== `[user] ${cleanMsg}` && e !== cleanMsg) },
              { scope: SCOPES.BATTLE, entries: battleEntries },
              { scope: SCOPES.UGCW, entries: ugcwEntries },
            ]).map((r) => r.text);
            tContext = { history, facts, personality, recalled,
              systemPrompt: savedPrompt || config.defaultSystemPrompt || '' };
          } catch { /* context is best effort */ }
          const taught = await teacher.ask(userId, cleanMsg, tContext);
          console.log(`[ambient] teacher ${taught ? 'answered' : 'no answer'} in ${Date.now() - t0}ms`);
          if (taught) {
            try {
              brain.trainPair(stripMentions(message) || message, taught,
                'mistral-teacher');
              await store.storeMessage(userId, message, 'user', SCOPES.CHAT);
              await store.storeMessage(userId, taught, 'assistant', SCOPES.CHAT);
            } catch { /* learning is best effort, reply still goes out */ }
            if (textMode) {
              res.writeHead(200, { 'content-type': 'text/plain' });
              return res.end(taught.slice(0, 1900));
            }
            return sendJson(res, 200, { respond: true,
              reason: decision.reason, learned: true,
              response: taught, engine: 'mistral-teacher' });
          }
        }
        const r = await wrestlingChat({ ...abody, user_id: userId,
          message: stripMentions(message) || message });
        if (textMode) {
          res.writeHead(200, { 'content-type': 'text/plain' });
          let out = r.status === 200 && r.json.response ? r.json.response : '';
          // Discord rejects messages over 2000 chars; BDFD would drop
          // the reply entirely, so trim at a word boundary first.
          if (out.length > 1900) out = out.slice(0, 1900).replace(/\s+\S*$/, '') + '…';
          return res.end(out);
        }
        return sendJson(res, 200, { respond: r.status === 200,
          reason: decision.reason, learned,
          response: r.json && r.json.response ? r.json.response : null,
          mood: r.json ? r.json.mood : null });
      }
      if (method === 'POST' && (route === '/wrestling_chat' || route === '/chat')) {
        const r = await wrestlingChat(body);
        return sendJson(res, r.status, r.json);
      }
      if (method === 'POST' && route === '/wrestling_bot') {
        const r = await wrestlingBot(body);
        return sendJson(res, r.status, r.json);
      }
      if (method === 'POST' && route === '/ugcw_rp') {
        const r = await ugcwRp(body);
        return sendJson(res, r.status, r.json);
      }
      /* own image generator: prompt + optional reference + character */
      if (method === 'POST' && route === '/generate_image') {
        const prompt = asString(body.prompt || body.message).trim();
        if (!prompt) return sendJson(res, 400, { error: 'Missing prompt.' });
        let character = null;
        if (body.character && body.user_id) {
          character = await store.getCharacter(asString(body.user_id), asString(body.character));
          if (!character) return sendJson(res, 404, { error: `No saved character named ${body.character}.` });
        }
        const refMatch = asString(body.reference_image)
          .match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
        const referenceMime = refMatch ? refMatch[1].toLowerCase() : 'image/png';
        const referencePng = body.reference_image
          ? Buffer.from(refMatch ? refMatch[2]
              : asString(body.reference_image).replace(/^data:image\/[^;]+;base64,/, ''), 'base64')
          : null;
        // Local engines decode PNG only; a JPEG reference is for the
        // hosted Qwen engine, local paths keep reference_pixels.
        const localReferencePng = referenceMime === 'image/png' ? referencePng : null;
        let qwenImageError = null;
        const wantNsfw = bool(body.nsfw, false) || /\b(nsfw|nude|naked|erotic)\b/i.test(prompt);
        const qiStatus = qwenImage.status();
        // Hosted Qwen-Image is content-filtered: NSFW goes to the local
        // engines (FLUX sd-server/local, own renderer), which allow
        // adult NSFW and hard-block minors.
        if (!wantNsfw && ((qiStatus.enabled && qiStatus.ready && bool(body.use_qwen_image, true)) ||
            asString(body.engine) === 'qwen-image')) {
          try {
            const shot = await qwenImage.generate({
              references: Array.isArray(body.reference_images)
                ? body.reference_images.map((d) => ({ png: Buffer.from(asString(d).replace(/^data:image\/[a-z]+;base64,/, ''), 'base64'),
                    mime: (asString(d).match(/^data:(image\/[a-z]+);/) || [])[1] || 'image/png' })).slice(0, 10) : null,
              prompt: character ? `${prompt}` : prompt,
              width: parseNumber(body.width, 1024),
              height: parseNumber(body.height, 1024),
              seed: body.seed,
              nsfw: bool(body.nsfw, false),
              referencePng, referenceMime,
            });
            return sendJson(res, 200, {
              image: `data:image/png;base64,${shot.png.toString('base64')}`,
              prompt, seed: shot.seed, engine: shot.engine,
              character: character ? character.name : null,
            });
          } catch (err) {
            if (err.code === 'ADULTS_ONLY') return sendJson(res, 403, { error: err.message });
            qwenImageError = err.message;
            console.warn(`Qwen image failed, falling back: ${err.message}`);
          }
        }
        const photoStatus = photo.status();
        if ((photoStatus.enabled && photoStatus.ready && bool(body.use_photo, true)) ||
            asString(body.engine) === 'photo') {
          try {
            const shot = await photo.generate({
              prompt,
              width: parseNumber(body.width, 1024),
              height: parseNumber(body.height, 1024),
              seed: body.seed,
              nsfw: bool(body.nsfw, false) || /\b(nsfw|nude|naked|erotic)\b/i.test(prompt),
              character,
              referencePng: localReferencePng,
            });
            return sendJson(res, 200, {
              image: `data:image/png;base64,${shot.png.toString('base64')}`,
              prompt, seed: shot.seed, engine: shot.engine,
              character: character ? character.name : null,
              ...(qwenImageError ? { qwen_image_error: qwenImageError } : {}),
            });
          } catch (err) {
            if (err.code === 'ADULTS_ONLY') return sendJson(res, 403, { error: err.message });
            console.warn(`Photo engine failed, own renderer answering: ${err.message}`);
          }
        }
        try {
          const result = generateImage(prompt, {
            width: parseNumber(body.width, 1024),
            height: parseNumber(body.height, 1024),
            seed: body.seed,
            nsfw: bool(body.nsfw, false),
            character,
            referencePng: localReferencePng,
            referencePixels: Array.isArray(body.reference_pixels) ? body.reference_pixels : null,
            referencePalette: (bool(body.use_dataset, false) || bool(body.use_database, false) || /\buse_(dataset|database)\b/i.test(prompt)) && !referencePng
              ? dataset.randomPalette() : null,
          });
          return sendJson(res, 200, {
            image: `data:image/png;base64,${result.png.toString('base64')}`,
            prompt, seed: result.seed, scene: result.scene, nsfw: result.nsfw,
            character: character ? character.name : null,
            reference_palette: result.reference_palette, engine: result.engine,
            ...(qwenImageError ? { qwen_image_error: qwenImageError } : {}),
            dataset_reference: result.reference_palette ? 'applied'
              : ((bool(body.use_dataset, false) || bool(body.use_database, false) ||
                  /\buse_(dataset|database)\b/i.test(prompt))
                ? 'none fetched yet — fetch a shard / train image rows first' : 'not requested'),
          });
        } catch (err) {
          return sendJson(res, err.code === 'ADULTS_ONLY' ? 403 : 400, { error: err.message });
        }
      }
      if (method === 'POST' && route === '/generate_video') {
        const prompt = asString(body.prompt || body.message).trim();
        if (!prompt) return sendJson(res, 400, { error: 'Missing prompt.' });
        const parseRef = (d) => d ? { png: Buffer.from(asString(d).replace(/^data:image\/[a-z]+;base64,/, ''), 'base64'),
          mime: (asString(d).match(/^data:(image\/[a-z]+);/) || [])[1] || 'image/png' } : null;
        const refs = Array.isArray(body.reference_images)
          ? body.reference_images.map(parseRef).filter(Boolean) : [];
        const single = parseRef(body.reference_image);
        if (single && !refs.length) refs.push(single);
        try {
          const task = await qwenVideo.submit({ prompt,
            references: refs, referencePng: refs[0]?.png, referenceMime: refs[0]?.mime,
            duration: parseNumber(body.duration, 5),
            resolution: asString(body.resolution) || undefined });
          return sendJson(res, 202, task);
        } catch (err) {
          return sendJson(res, err.code === 'ADULTS_ONLY' ? 403 : 400, { error: err.message });
        }
      }
      if (method === 'GET' && route === '/video_status') {
        try { return sendJson(res, 200, await qwenVideo.poll(asString(query.task_id))); }
        catch (err) { return sendJson(res, 400, { error: err.message }); }
      }
      if (method === 'GET' && route === '/image') {
        try {
          const result = generateImage(asString(query.prompt || 'muscular wrestler in the arena'), {
            seed: query.seed, nsfw: bool(query.nsfw, false),
          });
          return sendBuffer(res, 200, result.png, 'image/png');
        } catch (err) {
          return sendJson(res, err.code === 'ADULTS_ONLY' ? 403 : 400, { error: err.message });
        }
      }
      /* image training dataset (rectangleworm/real_photos_ref) */
      if (method === 'GET' && route === '/dataset') {
        return sendJson(res, 200, dataset.stats());
      }
      if (method === 'GET' && route === '/dataset/shards') {
        return sendJson(res, 200, { repo: dataset.repo, shards: await dataset.listShards() });
      }
      if (method === 'POST' && route === '/dataset/fetch') {
        let shard = asString(body.shard).trim();
        if (!shard) {
          const shards = await dataset.listShards();
          const filter = asString(body.filter).toLowerCase();
          shard = shards.find((s) => !filter || s.toLowerCase().includes(filter)) || shards[0];
        }
        if (!shard) return sendJson(res, 404, { error: 'No shards found in dataset.' });
        let result;
        try {
          result = await dataset.fetchShard(shard, {
            maxImages: parseNumber(body.max_images, 500),
          });
        } catch (err) {
          const status = /HTTP 404/.test(err.message) ? 404 : 502;
          return sendJson(res, status, { error: err.message });
        }
        return sendJson(res, 200, { ...result, stats: dataset.stats() });
      }
      if (method === 'GET' && route === '/train/datasets') {
        return sendJson(res, 200, {
          text: Object.entries(TEXT_DATASETS).map(([name, d]) => ({ name, repo: d.repo, license: d.license })),
          image: Object.entries(IMAGE_DATASETS).map(([name, d]) => ({ name, repo: d.repo, license: d.license })),
          own_database: { enabled: knowledgeState.enabled, entries: (knowledgeState.entries || []).length },
        });
      }
      if (method === 'POST' && route === '/train/dataset') {
        let result;
        try {
          result = await trainTextDataset(brain, asString(body.name), {
          rows: Math.min(parseNumber(body.rows, 500), 10000),
            offset: Math.max(0, parseNumber(body.offset, 0)),
          });
        } catch (err) {
          const status = /unknown/i.test(err.message) ? 400 : 502;
          return sendJson(res, status, { error: err.message });
        }
        return sendJson(res, 200, { ...result, brain: brain.stats() });
      }
      if (method === 'POST' && route === '/train/from_database') {
        const entries = knowledgeState.entries || [];
        if (!entries.length) {
          return sendJson(res, 400, { error: 'No database knowledge pulled yet. Set KNOWLEDGE_MONGODB_URI/DB and refresh /sources first.' });
        }
        // Train only on real prose (bios, posts, descriptions). The
        // labelled field fragments in each entry already answer
        // through live database knowledge; copying them into learned
        // knowledge would fill the cap with "username: …" lines.
        const texts = entries.flatMap((entry) =>
          proseFromEntry(asString(entry.text || entry).slice(0, 4000)));
        // One batch = one brain save, however many entries were pulled.
        const result = brain.trainMany(texts, 'dataset:mcf');
        return sendJson(res, 200, {
          entries: entries.length, trained: texts.length, added: result.added,
          knowledge_cap_reached: result.knowledge_cap_reached,
          reserved_for_research: result.reserved_for_research,
          brain: brain.stats(),
        });
      }
      if (method === 'POST' && route === '/train/internet') {
        const query = asString(body.query || body.topic);
        if (!query) return sendJson(res, 400, { error: 'Give a topic: {query: "professional wrestling history"}' });
        const result = await trainFromInternet(brain, query, {
          pages: Math.min(parseNumber(body.pages, 6), 10),
          rapidApiKey: config.research.rapidApiKey,
          timeoutMs: config.research.timeoutMs,
          summarize: teacher.summarize ? (i, t) => teacher.summarize(i, t) : undefined,
        });
        return sendJson(res, 200, { ...result, brain: brain.stats() });
      }
      if (method === 'POST' && route === '/dataset/fetch_rows') {
        const result = await fetchImageDataset(dataset, asString(body.name), {
          rows: Math.min(parseNumber(body.rows, 100), 2000),
          offset: Math.max(0, parseNumber(body.offset, 0)),
        });
        return sendJson(res, 200, { ...result, stats: dataset.stats() });
      }
      if (method === 'POST' && route === '/dataset/export_lora') {
        return sendJson(res, 200, dataset.exportLora());
      }
      /* character referencing: save once, generate consistently */
      if (method === 'POST' && route === '/character') {
        const userId = asString(body.user_id).trim();
        const name = asString(body.name).trim();
        if (!userId || !name) return sendJson(res, 400, { error: 'Missing user_id or name.' });
        let palette = null;
        try {
          if (body.reference_image) {
            palette = extractPalette(decodePng(
              Buffer.from(asString(body.reference_image).replace(/^data:image\/png;base64,/, ''), 'base64')).pixels);
          } else if (Array.isArray(body.reference_pixels)) {
            palette = extractPalette(Uint8Array.from(body.reference_pixels));
          }
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        const character = extractCharacter(name, asString(body.description), palette);
        const saved = await store.saveCharacter(userId, name, character);
        return sendJson(res, 200, { character: saved });
      }
      if (method === 'GET' && route === '/characters') {
        const userId = asString(query.user_id).trim();
        if (!userId) return sendJson(res, 400, { error: 'Missing user_id.' });
        return sendJson(res, 200, { characters: await store.listCharacters(userId) });
      }
      if (method === 'DELETE' && route === '/character') {
        const deleted = await store.deleteCharacter(asString(merged.user_id), asString(merged.name));
        return sendJson(res, 200, { deleted });
      }
      /* default personality: saved system prompt per user */
      if (method === 'POST' && route === '/default_personality') {
        const userId = asString(body.user_id).trim();
        if (!userId) return sendJson(res, 400, { error: 'Missing user_id.' });
        const saved = await store.saveDefaultPersonality(
          userId, asString(body.system_prompt || body.system_p || body.prompt));
        return sendJson(res, 200, { user_id: userId, default_personality: saved });
      }
      if (method === 'GET' && route === '/default_personality') {
        const userId = asString(query.user_id).trim();
        if (!userId) return sendJson(res, 400, { error: 'Missing user_id.' });
        return sendJson(res, 200, {
          user_id: userId,
          default_personality: await store.getDefaultPersonality(userId),
          env_default: config.defaultSystemPrompt || '',
        });
      }
      if (method === 'DELETE' && route === '/default_personality') {
        await store.saveDefaultPersonality(asString(merged.user_id), '');
        return sendJson(res, 200, { deleted: true });
      }
      /* internet research with cross-reference verification */
      if (method === 'GET' && route === '/autonomy') {
        return sendJson(res, 200, await autonomy.status());
      }
      if (method === 'POST' && route === '/autonomy/topic') {
        if (!asString(body.topic).trim()) return sendJson(res, 400, { error: 'Missing topic.' });
        await autonomy.addTopic(body.topic);
        return sendJson(res, 200, await autonomy.status());
      }
      if (method === 'POST' && route === '/autonomy/project') {
        if (!asString(body.title).trim()) return sendJson(res, 400, { error: 'Missing title.' });
        const project = await autonomy.addProject(body.title, body.goal, body.steps);
        return sendJson(res, 200, { project });
      }
      if (method === 'POST' && route === '/autonomy/project/status') {
        const project = await autonomy.setProjectStatus(asString(body.id), asString(body.status));
        if (!project) return sendJson(res, 404, { error: 'No such project.' });
        return sendJson(res, 200, { project });
      }
      if (method === 'GET' && route === '/autonomy/projects') {
        const state = await autonomy.load();
        return sendJson(res, 200, { projects: state.projects, log: state.log.slice(-20) });
      }
      if (method === 'POST' && route === '/autonomy/run') {
        const result = await autonomy.runOnce(true);
        return sendJson(res, 200, { ran: result.ran, summary: result.summary || result.reason });
      }
      if (method === 'GET' && route === '/agent') {
        return sendJson(res, 200, await agent.status());
      }
      if (method === 'GET' && route === '/agent/file') {
        const name = url.searchParams.get('path') || 'summary.txt';
        try {
          const content = agent.readFile(name);
          if (url.searchParams.get('download') === '1') {
            res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8',
              'content-disposition': `attachment; filename="${name.split('/').pop()}"` });
            return res.end(content);
          }
          return sendJson(res, 200, { path: name, content: content.slice(0, 20000) });
        } catch (err) {
          return sendJson(res, err.code === 'ENOENT' ? 404 : 400,
            { error: err.code === 'ENOENT' ? 'No such file in the agent workspace.' : err.message });
        }
      }
      if (method === 'GET' && route === '/agent/jobs') {
        const state = await agent.load();
        return sendJson(res, 200, { jobs: state.jobs });
      }
      if (method === 'POST' && route === '/agent/goal') {
        if (!asString(body.goal).trim()) return sendJson(res, 400, { error: 'Missing goal.' });
        const job = await agent.addGoal(body.goal);
        // Runs automatically until done or an approval gate.
        agent.runJob(job.id).catch((e) => console.warn(`Agent job failed: ${e.message}`));
        return sendJson(res, 200, { job, running: true });
      }
      if (method === 'POST' && route === '/agent/advance') {
        const result = await agent.runJob(asString(body.id) || undefined);
        return sendJson(res, 200, result);
      }
      if (method === 'POST' && route === '/agent/decide') {
        const job = await agent.decide(asString(body.id), parseBool(body.approve));
        if (!job) return sendJson(res, 404, { error: 'No pending approval for that job.' });
        // Approval given/denied: keep going automatically.
        agent.runJob(job.id).catch((e) => console.warn(`Agent job failed: ${e.message}`));
        return sendJson(res, 200, { job, running: true });
      }
      if (method === 'POST' && route === '/research') {
        if (!config.research.enabled) return sendJson(res, 403, { error: 'Research is disabled.' });
        const query = asString(body.query || body.message).trim();
        if (!query) return sendJson(res, 400, { error: 'Missing query.' });
        try {
          const result = await researchAndLearn(brain, query, {
            ...(options.deps || {}),
            maxPages: config.research.maxPages,
            timeoutMs: config.research.timeoutMs,
            rapidApiKey: config.research.rapidApiKey,
            save: bool(body.save, true),
          });
          return sendJson(res, 200, result);
        } catch (err) {
          return sendJson(res, 502, { error: `Research failed: ${err.message}` });
        }
      }
      /* teach the brain */
      if (method === 'POST' && route === '/train') {
        const texts = [];
        if (asString(body.text || body.document).trim()) texts.push(asString(body.text || body.document));
        for (const file of files || []) texts.push(extractText(file));
        if (!texts.length) {
          return sendJson(res, 400, { error: 'Missing text. Send a text/document field or upload a file.' });
        }
        const result = brain.train(texts.join('\n\n'), asString(body.source || 'document'));
        return sendJson(res, 200, { trained: result, ...brain.stats() });
      }

      if (method === 'GET' && route === '/brain/audit') {
        return sendJson(res, 200, auditBrain(brain.learnedEntries()));
      }
      if (method === 'POST' && route === '/brain/audit/forget') {
        // texts = drift-flagged (remove every copy); duplicates = extra
        // copies only, the first/original entry stays.
        const texts = Array.isArray(body.texts) ? body.texts.map(asString) : [];
        const duplicates = (Array.isArray(body.duplicates) ? body.duplicates.map(asString) : [])
          .filter((x) => !texts.includes(x));
        if (!texts.length && !duplicates.length) return sendJson(res, 400, { error: 'Missing texts.' });
        let removed = 0;
        if (duplicates.length) removed += (await brain.forgetDuplicates(duplicates)).removed;
        if (texts.length) removed += (await brain.forgetEntries(texts)).removed;
        return sendJson(res, 200, { removed, ...brain.stats() });
      }
      if (method === 'POST' && route === '/research/report') {
        const topic = asString(body.topic || body.query).trim();
        if (!topic) return sendJson(res, 400, { error: 'Missing topic.' });
        const questions = (Array.isArray(body.questions) && body.questions.length
          ? body.questions.map(asString).filter(Boolean).slice(0, 5)
          : [topic]);
        const sections = []; const allSources = [];
        for (const q of questions) {
          const r = await trainFromInternet(brain, q, {
            pages: 4, rapidApiKey: config.research.rapidApiKey,
            timeoutMs: config.research.timeoutMs,
            summarize: teacher.summarize ? (i, t) => teacher.summarize(i, t) : undefined });
          sections.push({ question: q, summary: r.summary || (r.findings || []).slice(0, 5).join(' '),
            sources: (r.sources || []).map((x) => x.url) });
          allSources.push(...(r.sources || []).map((x) => x.url));
        }
        const report = `# ${topic}\n\n` + sections.map((x) =>
          `## ${x.question}\n\n${x.summary}\n\nSources: ${x.sources.join(', ')}`).join('\n\n');
        return sendJson(res, 200, { topic, report, sections,
          sources: [...new Set(allSources)] });
      }
      if (method === 'POST' && route === '/document/understand') {
        const texts = [];
        if (asString(body.text || body.document).trim()) texts.push(asString(body.text || body.document));
        for (const file of files || []) texts.push(extractText(file));
        if (!texts.length) return sendJson(res, 400, { error: 'Missing text or file.' });
        const full = texts.join('\n\n');
        let summary = '';
        if (teacher.summarize) {
          const chunks = [];
          for (let i = 0; i < full.length && chunks.length < 6; i += 10000) chunks.push(full.slice(i, i + 10000));
          const parts = [];
          for (const c of chunks) {
            const p = await teacher.summarize('Summarize this document section in your own words, key facts exact.', c);
            if (p) parts.push(p);
          }
          summary = parts.length > 1
            ? (await teacher.summarize('Combine these section summaries into one summary in your own words.', parts.join('\n\n'))) || parts.join('\n\n')
            : (parts[0] || '');
        }
        if (!summary) summary = full.split(/(?<=[.!?])\s+/).slice(0, 5).join(' ');
        let trained = null;
        if (bool(body.train, false)) {
          trained = brain.trainMany(
            summary.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter((x) => x.length >= 30),
            'document-summary');
        }
        return sendJson(res, 200, { summary, chars: full.length, trained });
      }
      if (method === 'GET' && route === '/brain') {
        return sendJson(res, 200, brain.stats());
      }
      if (method === 'GET' && route === '/sources') {
        const { entries, ...state } = knowledgeState;
        return sendJson(res, 200, { ...state, entries: (entries || []).length, database_knowledge: brain.stats().database_knowledge });
      }
      if (method === 'POST' && route === '/sources/refresh') {
        const { entries, ...state } = await refreshKnowledge();
        return sendJson(res, 200, { ...state, entries: (entries || []).length, database_knowledge: brain.stats().database_knowledge });
      }
      if (method === 'DELETE' && route === '/brain') {
        return sendJson(res, 200, { reset: true, ...(await brain.resetLearned()) });
      }
      if (method === 'POST' && route === '/brain/forget_source') {
        const source = asString(body.source).trim();
        if (!source) return sendJson(res, 400, { error: 'Missing source.' });
        return sendJson(res, 200, await brain.forgetSource(source));
      }

      if (method === 'POST' && route === '/v1/chat/completions') {
        const messages = Array.isArray(body.messages) ? body.messages : null;
        if (!messages || !messages.length) {
          return sendJson(res, 400, { error: { message: 'messages array is required', type: 'invalid_request_error' } });
        }
        if (body.stream) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-store',
            connection: 'keep-alive',
          });
          for await (const chunk of brain.stream(messages)) res.write(chunk);
          return res.end();
        }
        const data = brain.completion(messages);
        return sendJson(res, 200, data);
      }

      /* personality profiles */
      if (method === 'POST' && route === '/personality_profile') {
        const r = await createProfile(body, files);
        return sendJson(res, r.status, r.json);
      }
      if (method === 'GET' && route === '/personality_profile') {
        const userId = asString(query.user_id).trim();
        const personName = asString(query.person_name || query.name || query.person).trim();
        if (!userId || !personName) return sendJson(res, 400, { error: 'Missing user_id or person_name.' });
        const saved = await store.getProfile(userId, personName);
        if (!saved) return sendJson(res, 404, { error: 'No profile saved for that person.' });
        return sendJson(res, 200, profileResponse(saved));
      }
      if (method === 'GET' && route === '/personality_profiles') {
        const userId = asString(query.user_id).trim();
        if (!userId) return sendJson(res, 400, { error: 'Missing user_id.' });
        return sendJson(res, 200, {
          profiles: await store.listProfiles(userId),
          privacy_notice: personality.PRIVACY_NOTICE,
        });
      }
      if (method === 'PATCH' && route === '/personality_profile') {
        const userId = asString(body.user_id).trim();
        const personName = asString(body.person_name || body.name || body.person).trim();
        if (!userId || !personName) return sendJson(res, 400, { error: 'Missing user_id or person_name.' });
        const patch = {};
        if (body.profile) patch.profile = personality.normalizeProfile(parseObject(body.profile), personName);
        if (body.memories) patch.memories = personality.normalizeMemories(body.memories);
        if (body.system_prompt) patch.system_prompt = asString(body.system_prompt);
        else if (patch.profile) patch.system_prompt = personality.profileSystemPrompt(patch.profile);
        const saved = await store.patchProfile(userId, personName, patch);
        if (!saved) return sendJson(res, 404, { error: 'No profile saved for that person.' });
        return sendJson(res, 200, profileResponse(saved));
      }
      if (method === 'DELETE' && route === '/personality_profile') {
        const userId = asString(merged.user_id).trim();
        const personName = asString(merged.person_name || merged.name).trim();
        if (!userId || !personName) return sendJson(res, 400, { error: 'Missing user_id or person_name.' });
        if (!await store.deleteProfile(userId, personName)) {
          return sendJson(res, 404, { error: 'No profile saved for that person.' });
        }
        return sendJson(res, 200, { deleted: true, person_name: personName });
      }
      if (method === 'PATCH' && route === '/personality_profile/memory') {
        const userId = asString(body.user_id).trim();
        const personName = asString(body.person_name || body.name).trim();
        const memoryId = asString(body.memory_id || body.id).trim();
        if (!userId || !personName || !memoryId) {
          return sendJson(res, 400, { error: 'Missing user_id, person_name, or memory_id.' });
        }
        const memory = await store.patchMemory(userId, personName, memoryId, parseObject(body.patch || body.memory));
        if (!memory) return sendJson(res, 404, { error: 'No memory with that id.' });
        return sendJson(res, 200, { memory });
      }
      if (method === 'DELETE' && route === '/personality_profile/memory') {
        const userId = asString(merged.user_id).trim();
        const personName = asString(merged.person_name || merged.name).trim();
        const memoryId = asString(merged.memory_id || merged.id).trim();
        if (!userId || !personName || !memoryId) {
          return sendJson(res, 400, { error: 'Missing user_id, person_name, or memory_id.' });
        }
        if (!await store.deleteMemory(userId, personName, memoryId)) {
          return sendJson(res, 404, { error: 'No memory with that id.' });
        }
        return sendJson(res, 200, { deleted: true });
      }

      if (method === 'POST' && route === '/personality_profile/merge') {
        const userId = asString(body.user_id).trim();
        const personName = asString(body.person_name || body.name).trim();
        const saved = userId && personName ? await store.getProfile(userId, personName) : null;
        if (!saved) return sendJson(res, 404, { error: 'No profile saved for that person.' });
        const texts = [];
        if (asString(body.document || body.text).trim()) texts.push(asString(body.document || body.text));
        for (const file of files || []) texts.push(extractText(file));
        if (!texts.length) return sendJson(res, 400, { error: 'Missing document.' });
        const deep = await profiler.deepProfile({ text: texts.join('\n\n'), personName,
          sourceType: asString(body.source_type || 'document').toLowerCase(),
          base: { profile: saved.profile }, teacher });
        const evidence = profiler.mergeEvidence(saved.profile.evidence, deep.evidence);
        const profile = { ...saved.profile, evidence, voice: deep.voice,
          big_five: deep.big_five, emotional: deep.emotional,
          decision_style: deep.decision_style, blind_spots: deep.blind_spots,
          versions: [...(saved.profile.versions || []),
            { at: Date.now(), evidence_count: (saved.profile.evidence || []).length }] };
        const system_prompt = profiler.compilePrompt({ profile, evidence,
          voice: deep.voice, erasList: deep.eras, relationships: deep.relationships,
          examples: deep.examples });
        const updated = await store.saveProfile(userId, personName,
          { profile, memories: saved.memories || [], system_prompt });
        return sendJson(res, 200, profileResponse(updated));
      }
      if (method === 'GET' && route === '/personality_profile/export') {
        const userId = asString(query.user_id).trim();
        const personName = asString(query.person_name || query.name).trim();
        const saved = userId && personName ? await store.getProfile(userId, personName) : null;
        if (!saved) return sendJson(res, 404, { error: 'No profile saved for that person.' });
        return sendJson(res, 200, { person_name: saved.person_name,
          system_prompt: saved.system_prompt, profile: saved.profile,
          memories: saved.memories || [], exported_at: new Date().toISOString() });
      }
      if (method === 'POST' && route === '/personality_profile/correct') {
        const userId = asString(body.user_id).trim();
        const personName = asString(body.person_name || body.name).trim();
        const correction = asString(body.correction).trim();
        const saved = userId && personName ? await store.getProfile(userId, personName) : null;
        if (!saved || !correction) return sendJson(res, 400, { error: 'Missing profile or correction.' });
        const profile = { ...saved.profile,
          corrections: [...(saved.profile.corrections || []), correction].slice(-20) };
        const system_prompt = profiler.compilePrompt({ profile,
          evidence: profile.evidence || [], voice: profile.voice,
          erasList: profile.eras, relationships: profile.relationships_map, examples: [] });
        const updated = await store.saveProfile(userId, personName,
          { profile, memories: saved.memories || [], system_prompt });
        return sendJson(res, 200, profileResponse(updated));
      }
      if (method === 'POST' && route === '/personality_profile/cross_check') {
        const userId = asString(body.user_id).trim();
        const a = await store.getProfile(userId, asString(body.person_a));
        const b = await store.getProfile(userId, asString(body.person_b));
        if (!a || !b) return sendJson(res, 404, { error: 'Both profiles must exist.' });
        return sendJson(res, 200, profiler.crossCheck(a, b));
      }
      if (method === 'POST' && route === '/personality_profile/validate') {
        const userId = asString(body.user_id).trim();
        const personName = asString(body.person_name || body.name).trim();
        const saved = userId && personName ? await store.getProfile(userId, personName) : null;
        if (!saved) return sendJson(res, 404, { error: 'No profile saved for that person.' });
        const evidence = (saved.profile && saved.profile.evidence) || [];
        const quiz = evidence.slice(0, 5).map((e) => ({
          question: `What do you ${e.kind === 'like' ? 'like' : e.kind === 'dislike' ? 'dislike' : 'believe'} about ${e.claim}?`,
          expected_claim: e.claim }));
        if (!Array.isArray(body.answers)) return sendJson(res, 200, { quiz });
        return sendJson(res, 200, profiler.validatePersona(evidence, body.answers));
      }
      if (method === 'POST' && route === '/personality_profile/restore') {
        const userId = asString(body.user_id).trim();
        const personName = asString(body.person_name || body.name).trim();
        if (!userId || !personName) return sendJson(res, 400, { error: 'Missing user_id or person_name.' });
        const restored = await store.restoreProfile(userId, personName);
        if (!restored) return sendJson(res, 404, { error: 'No earlier revision to restore.' });
        return sendJson(res, 200, profileResponse(restored));
      }

      /* learned chat personality */
      if (method === 'GET' && route === '/wrestling_chat/personality') {
        const userId = asString(query.user_id).trim();
        if (!userId) return sendJson(res, 400, { error: 'Missing user_id.' });
        return sendJson(res, 200, { key_info: await store.getChatPersonality(userId) });
      }
      if (method === 'DELETE' && route === '/wrestling_chat/personality') {
        const userId = asString(merged.user_id).trim();
        if (!userId) return sendJson(res, 400, { error: 'Missing user_id.' });
        await store.deleteChatPersonality(userId);
        return sendJson(res, 200, { deleted: true });
      }

      /* memory admin */
      if (method === 'GET' && route === '/memory') {
        const userId = asString(query.user_id).trim();
        if (!userId) return sendJson(res, 400, { error: 'Missing user_id.' });
        const summary = await store.getUserSummary(userId);
        if (!summary) return sendJson(res, 404, { error: 'No memory for that user_id.' });
        return sendJson(res, 200, summary);
      }
      if (method === 'DELETE' && route === '/memory') {
        const userId = asString(merged.user_id).trim();
        if (!userId) return sendJson(res, 400, { error: 'Missing user_id.' });
        if (merged.scope) {
          await store.clearScope(userId, asString(merged.scope));
          return sendJson(res, 200, { deleted: true, scope: asString(merged.scope) });
        }
        return sendJson(res, 200, { deleted: await store.clearUser(userId) });
      }

      return sendJson(res, 404, { error: `No route for ${method} ${route}` });
    } catch (err) {
      if (err instanceof DocumentError) {
        return sendJson(res, err.code === 'UNSUPPORTED_TYPE' ? 415 : err.code === 'FILE_TOO_LARGE' ? 413 : 400,
          { error: err.message, code: err.code });
      }
      if (err && err.status) return sendJson(res, err.status, { error: err.message });
      const failsafe = describeError(err, `${method} ${route}`);
      console.error(`[failsafe] ${failsafe.response}`);
      return sendJson(res, 500, {
        error: failsafe.what, code: failsafe.code, where: failsafe.where,
        fixes: failsafe.fixes, response: failsafe.response,
      });
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      const failsafe = describeError(err, `${req.method} ${req.url}`);
      console.error(`[failsafe] ${failsafe.response}`);
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: failsafe.what, code: failsafe.code, where: failsafe.where,
          fixes: failsafe.fixes, response: failsafe.response,
        });
      } else res.end();
    });
  });
  server.keepAliveTimeout = 61000;
  server.headersTimeout = 62000;

  return { server, config, brain, store, qwen, photo, qwenImage, qwenVideo, autonomy, agent, refreshKnowledge, knowledgeState };
}

if (require.main === module) {
  installProcessFailsafe();
  const app = createApp();
  Promise.all([app.store.init(), app.brain.init()])
    .then(async () => {
      await app.refreshKnowledge();
      // Qwen loads/downloads in the background; own brain answers meanwhile.
      app.photo.init().then((st) => {
        if (st.enabled) console.log(`Photo engine: ${st.ready ? 'ready' : `unavailable (${st.error})`}`);
      });
      app.qwen.init().then((st) => {
        if (st.enabled) console.log(`Qwen engine: ${st.ready ? 'ready' : `unavailable (${st.error})`}`);
      });
      for (const topic of app.config.autonomy.topics) await app.autonomy.addTopic(topic);
      setInterval(() => { app.autonomy.runOnce().catch((e) =>
        console.warn(`Autonomy run failed: ${e.message}`)); }, 60000).unref();
      if (app.knowledgeState.enabled && app.config.knowledge.refreshMs > 0) {
        setInterval(() => { app.refreshKnowledge(); }, app.config.knowledge.refreshMs).unref();
      }
      app.server.listen(app.config.port, '0.0.0.0', () => {
        console.log(`Jax Nova running on port ${app.config.port}`);
        console.log(`Brain: ${app.brain.model} (built in, no external AI)`);
        console.log(`Knowledge: ${app.brain.stats().built_in_knowledge} built-in + ` +
          `${app.brain.stats().learned_knowledge} learned entries`);
        console.log(`Memory: ${app.store.backend}`);
        if (app.knowledgeState.enabled) {
          console.log(`Database knowledge: ${app.brain.stats().database_knowledge} entries ` +
            `(${JSON.stringify(app.knowledgeState.counts)})`);
        }
      });
    })
    .catch((err) => {
      console.error('Failed to start:', describeError(err, 'startup').response);
      process.exit(1);
    });
}

module.exports = { createApp };
