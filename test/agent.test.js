'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createApp } = require('../server');
const { loadConfig } = require('../src/config');
const { createBrain, extractUserFacts } = require('../src/brain');
const { memoryStore } = require('../src/store');
const engine = require('../src/engine');

async function startApp(t, env = {}, deps = {}) {
  const config = loadConfig({ BRAIN_FILE: '', ...env });
  config.brain.file = null; // in-memory brain for tests
  const app = createApp({ config, store: memoryStore(), brain: createBrain({ file: null }), deps });
  await Promise.all([app.store.init(), app.brain.init()]);
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(() => app.server.close());
  return { base, brain: app.brain };
}

const post = async (base, route, body, headers = {}) => {
  const res = await fetch(base + route, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};

test('health reports its own brain, no external AI', async (t) => {
  const { base } = await startApp(t);
  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.ok, true);
  assert.equal(health.brain, 'jax-nova');
  assert.equal(health.external_ai, false);
  assert.ok(health.built_in_knowledge > 40);
  const caps = await (await fetch(base + '/api/capabilities')).json();
  assert.equal(caps.training, true);
  assert.equal(caps.external_ai, false);
});

test('chat answers from built-in knowledge and does math', async (t) => {
  const { base } = await startApp(t);
  const suplex = await post(base, '/wrestling_chat', { user_id: 'jj', message: 'what is a suplex?' });
  assert.equal(suplex.status, 200);
  assert.match(suplex.json.response, /suplex/i);
  const math = await post(base, '/wrestling_chat', { user_id: 'jj', message: 'what is 12 * 8 + 4?' });
  assert.match(math.json.response, /100/);
  const unknown = await post(base, '/wrestling_chat', { user_id: 'jj', message: 'tell me about quantum computers' });
  assert.match(unknown.json.response, /learn|teach|train/i);
});

test('brain learns facts about you and recalls them', async (t) => {
  const { base } = await startApp(t);
  const teach = await post(base, '/wrestling_chat', {
    user_id: 'jj', message: 'my name is JJ and I live in Toronto',
  });
  assert.match(teach.json.response, /JJ/);
  assert.match(teach.json.response, /Toronto/);
  const recall = await post(base, '/wrestling_chat', { user_id: 'jj', message: "what's my name?" });
  assert.match(recall.json.response, /JJ/);
  const home = await post(base, '/wrestling_chat', { user_id: 'jj', message: 'where do I live?' });
  assert.match(home.json.response, /Toronto/);
  const keyInfo = await (await fetch(base + '/wrestling_chat/personality?user_id=jj')).json();
  assert.equal(keyInfo.key_info.name, 'JJ');
  assert.equal(keyInfo.key_info.hometown, 'Toronto');
});

test('training teaches the brain new knowledge, reset forgets it', async (t) => {
  const { base } = await startApp(t);
  const trained = await post(base, '/train', {
    text: 'Quantum computers use qubits that can exist in superposition, letting them explore many possibilities at once.',
  });
  assert.equal(trained.status, 200);
  assert.ok(trained.json.learned_knowledge >= 1);
  const answer = await post(base, '/wrestling_chat', { user_id: 'jj', message: 'tell me about quantum computers' });
  assert.match(answer.json.response, /qubits/i);
  const stats = await (await fetch(base + '/brain')).json();
  assert.ok(stats.trained_chars > 0);
  const reset = await fetch(base + '/brain', { method: 'DELETE' });
  assert.equal((await reset.json()).learned_knowledge, 0);
  const forgotten = await post(base, '/wrestling_chat', { user_id: 'someone-else', message: 'tell me about quantum computers' });
  assert.doesNotMatch(forgotten.json.response, /qubits/i);
});

test('wrestling_bot runs the damage engine and narrates itself', async (t) => {
  const { base } = await startApp(t);
  const r = await post(base, '/wrestling_bot', {
    user_id: 'jj', message: 'I slam you down and stomp your ribs',
    in_battle: true, height: 72, weight: 210,
    stats: { health: 100, stamina: 100, head: 0, ribs: 0, arms: 0, legs: 0 },
  });
  assert.equal(r.status, 200);
  assert.ok(r.json.updated_stats.health < 100);
  assert.ok(r.json.updated_stats.ribs > 0);
  assert.equal(r.json.meta.target, 'ribs');
  assert.match(r.json.response, /your turn\.$/);
  const talk = await post(base, '/wrestling_bot', {
    user_id: 'jj', message: 'nice boots, champ', in_battle: true,
    stats: r.json.updated_stats, previous_target: 'ribs', repeated_count: 1,
  });
  assert.equal(talk.json.updated_stats.health, r.json.updated_stats.health);
});

test('ugcw_rp damages both fighters', async (t) => {
  const { base } = await startApp(t);
  const r = await post(base, '/ugcw_rp', {
    user_id: 'jj', message: 'I suplex you hard', in_battle: true,
    self: { health: 100, stamina: 100, trapped: false },
    opponent: { health: 100, stamina: 100, trapped: false },
  });
  assert.equal(r.status, 200);
  assert.ok(r.json.meta.opponent.health < 100, 'user move hurt the AI fighter');
  assert.ok(r.json.meta.self.health < 100, 'AI counter hurt the user fighter');
  assert.ok(r.json.meta.damage.from_ai.health > 0);
});

test('personality profile lifecycle + persona chat (all local)', async (t) => {
  const { base } = await startApp(t);
  const created = await post(base, '/personality_profile', {
    user_id: 'jj', person_name: 'Marcus',
    document: 'Marcus is a cocky, loyal heavyweight wrestler from Toronto. ' +
      'He likes steel chairs and loud crowds. He hates losing. ' +
      'He won his first title in 2019. He always says "Come get some." His rival is Jax Nova.',
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.person_name, 'Marcus');
  assert.ok(created.json.profile.traits.includes('cocky'));
  assert.ok(created.json.memories.length >= 1);

  const dupe = await post(base, '/personality_profile', {
    user_id: 'jj', person_name: 'Marcus', document: 'again',
  });
  assert.equal(dupe.status, 409);

  const chat = await post(base, '/wrestling_chat', {
    user_id: 'jj', message: 'when did you win your first title?', person_name: 'Marcus',
  });
  assert.equal(chat.status, 200);
  assert.match(chat.json.response, /2019/);

  const who = await post(base, '/wrestling_chat', {
    user_id: 'jj', message: 'who are you?', person_name: 'Marcus',
  });
  assert.match(who.json.response, /Marcus/);

  const del = await fetch(base + '/personality_profile?user_id=jj&person_name=Marcus', { method: 'DELETE' });
  assert.equal((await del.json()).deleted, true);
  const gone = await post(base, '/wrestling_chat', { user_id: 'jj', message: 'hi', person_name: 'Marcus' });
  assert.equal(gone.status, 404);
});

test('chat-completions shape, streaming, and models — served by the brain', async (t) => {
  const { base } = await startApp(t);
  const r = await post(base, '/v1/chat/completions', {
    messages: [{ role: 'user', content: 'what is a bearhug?' }],
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.model, 'jax-nova-1');
  assert.match(r.json.choices[0].message.content, /bearhug/i);

  const streamRes = await fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hello there' }], stream: true }),
  });
  const text = await streamRes.text();
  assert.match(text, /chat\.completion\.chunk/);
  assert.match(text, /\[DONE\]/);

  const models = await (await fetch(base + '/v1/models')).json();
  assert.equal(models.data[0].id, 'jax-nova-1');
});

test('AGENT_API_KEY locks the API but not /health', async (t) => {
  const { base } = await startApp(t, { AGENT_API_KEY: 'sekrit' });
  assert.equal((await post(base, '/wrestling_chat', { user_id: 'jj', message: 'hi' })).status, 401);
  const allowed = await post(base, '/wrestling_chat',
    { user_id: 'jj', message: 'hi' }, { authorization: 'Bearer sekrit' });
  assert.equal(allowed.status, 200);
  assert.equal((await fetch(base + '/health')).status, 200);
  // The bundled UI must be able to unlock itself, and every helper it
  // calls must exist (addMsg was undefined, breaking image/personality).
  const personality = await (await fetch(base + '/personality')).text();
  assert.match(personality, /apiFetch/);
  assert.match(personality, /authorization.*Bearer/);
  // Holographic interface: lock screen takes the AGENT_API_KEY, app.js
  // sends it as a Bearer token on every API call.
  const index = await (await fetch(base + '/')).text();
  assert.match(index, /lockCode/);
  const appJs = await (await fetch(base + '/js/app.js')).text();
  assert.match(appJs, /authorization: `Bearer/);
});

test('memory admin: inspect and clear', async (t) => {
  const { base } = await startApp(t);
  await post(base, '/wrestling_chat', { user_id: 'jj', message: 'hello there' });
  const summary = await (await fetch(base + '/memory?user_id=jj')).json();
  assert.equal(summary.scopes.chat.messages, 2);
  const cleared = await fetch(base + '/memory?user_id=jj', { method: 'DELETE' });
  assert.equal((await cleared.json()).deleted, true);
  assert.equal((await fetch(base + '/memory?user_id=jj')).status, 404);
});

test('brain units: fact extraction, generation, engine', () => {
  assert.deepEqual(
    extractUserFacts('my name is JJ and I live in Toronto'),
    { name: 'JJ', hometown: 'Toronto' },
  );
  const brain = createBrain({ file: null });
  const reply = brain.respond({ message: 'I had a great match today' }).text;
  assert.ok(reply.length > 10);
  assert.equal(brain.stats().external_ai, false);
  const positions = { user: 'grounded', opponent: 'standing' };
  assert.equal(engine.validateMovePosition('I dropkick your head', positions).possible, false);
  assert.equal(engine.sanitizeMoveOutput('Nice try.', 100), 'Nice try. your turn.');
});

test('MongoDB storage: memory + learned knowledge round-trip', async () => {
  const { createStore } = require('../src/store');
  // Minimal in-memory stand-in for a MongoDB database.
  const collections = new Map();
  const fakeConnect = async () => ({
    collection(name) {
      if (!collections.has(name)) collections.set(name, new Map());
      const docs = collections.get(name);
      return {
        async findOne({ _id }) { return docs.get(_id) || null; },
        async updateOne({ _id }, { $set }) { docs.set(_id, { _id, ...$set }); },
        async deleteOne({ _id }) { return { deletedCount: docs.delete(_id) ? 1 : 0 }; },
      };
    },
  });

  const store = createStore(
    { mongoUri: 'mongodb://fake', mongoDb: 'jax_nova', file: null },
    { connectMongo: fakeConnect },
  );
  await store.init();
  assert.equal(store.backend, 'mongodb');
  await store.storeMessage('jj', 'hello mongo', 'user', 'chat');
  await store.saveChatPersonality('jj', { name: 'JJ' });
  const history = await store.getLastMessages('jj', 10, 'chat');
  assert.equal(history[0].content, 'hello mongo');
  assert.equal((await store.getChatPersonality('jj')).name, 'JJ');

  const brain1 = createBrain({ file: null, mongoUri: 'mongodb://fake', connectMongo: fakeConnect });
  await brain1.init();
  assert.equal(brain1.stats().storage, 'mongodb');
  brain1.train('The UGCW championship was first won by Marcus in 2019.');
  // persist is queued; give it a tick, then a fresh brain must recall it.
  await new Promise((r) => setTimeout(r, 20));
  const brain2 = createBrain({ file: null, mongoUri: 'mongodb://fake', connectMongo: fakeConnect });
  await brain2.init();
  assert.ok(brain2.stats().learned_knowledge >= 1);
  assert.match(
    brain2.respond({ message: 'who won the UGCW championship?' }).text,
    /Marcus in 2019/,
  );
});

test('pulls knowledge from an existing database, secrets excluded', async () => {
  const { loadKnowledgeSources, docToEntry } = require('../src/sources');
  const data = {
    users: [
      {
        username: 'Shadow', display: 'Shadow King', email: 'shadow@example.com',
        passwordHash: '$2b$10$supersecrethash', height: "5'11\"", weight: 210,
        info: 'Shadow is the reigning underground champion from Toronto.',
        stats: { wins: 14, losses: 2 },
      },
      { username: 'Marcus', display: 'Marcus Steel', passwordHash: 'x', info: 'Marcus won the first UGCW title in 2019.' },
    ],
    federations: [{ name: 'Underground Kings', description: 'The Underground Kings federation runs Friday night shows.' }],
  };
  const fakeConnect = async () => ({
    collection: (name) => ({
      find: () => ({ limit: () => ({ toArray: async () => data[name] || [] }) }),
    }),
  });

  const { entries, counts } = await loadKnowledgeSources(
    { uri: 'mongodb://fake', db: 'cyberfights', collections: ['users', 'federations'], maxDocs: 500 },
    { connectMongo: fakeConnect },
  );
  assert.equal(counts.users, 2);
  assert.equal(counts.federations, 1);
  const all = entries.map((e) => e.text).join(' ');
  assert.match(all, /Shadow/);
  assert.doesNotMatch(all, /supersecrethash|shadow@example\.com|passwordHash/);
  assert.equal(docToEntry('users', { passwordHash: 'only-secret' }), null);

  const brain = createBrain({ file: null });
  brain.setExternalKnowledge(entries);
  assert.equal(brain.stats().database_knowledge, 3);
  assert.match(brain.respond({ message: 'who is Shadow?' }).text, /Shadow/);
  assert.match(
    brain.respond({ message: 'tell me about the Underground Kings federation' }).text,
    /Underground Kings/,
  );
  // Asking for a secret must not surface one.
  assert.doesNotMatch(
    brain.respond({ message: 'what is Shadow password hash?' }).text,
    /supersecrethash/,
  );
});

test('knowledge pull auto-discovers the MCF database when pointed at an empty one', async () => {
  const { loadKnowledgeSources } = require('../src/sources');
  // JJ live shape: KNOWLEDGE_MONGODB_URI set, no DB name anywhere, so
  // the pull searched wrestling_bot and found 0; MCF data sits in
  // cyberfights on the same cluster.
  const clusters = {
    wrestling_bot: { memory_r_jj_chats: [{ chats: [] }] },
    cyberfights: {
      users: [{ username: 'Shadow', display: 'Shadow King', passwordHash: 'supersecrethash', info: 'Shadow is the reigning underground champion from Toronto.' }],
      federations: [{ name: 'Underground Kings', description: 'The Underground Kings federation runs Friday night shows.' }],
    },
  };
  const fakeDb = (name) => ({
    collection: (coll) => ({
      find: () => ({ limit: () => ({ toArray: async () => (clusters[name] || {})[coll] || [] }) }),
    }),
    listCollections: () => ({ toArray: async () => Object.keys(clusters[name] || {}).map((n) => ({ name: n })) }),
    admin: () => ({ listDatabases: async () => ({ databases: Object.keys(clusters).map((n) => ({ name: n })) }) }),
  });
  const result = await loadKnowledgeSources(
    { uri: 'mongodb://fake', db: '', collections: ['users', 'federations'], maxDocs: 500 },
    {
      connectMongo: async (uri, dbName) => fakeDb(dbName || 'wrestling_bot'),
      connectMongoClient: async () => ({ db: (name) => fakeDb(name || 'wrestling_bot') }),
    },
  );
  assert.equal(result.database, 'cyberfights');
  assert.equal(result.discovered, true);
  assert.equal(result.counts.users, 1);
  assert.equal(result.counts.federations, 1);
  assert.doesNotMatch(result.entries.map((e) => e.text).join(' '), /supersecrethash/);
});

test('train from database keeps prose, not field fragments', async (t) => {
  const data = {
    users: [{
      username: 'Shadow', height: 180, weight: 210, hometown: 'Toronto',
      bio: 'Shadow has wrestled underground for ten years and never backs down from a challenge in the ring.',
    }],
  };
  const { base, brain } = await startApp(t,
    { KNOWLEDGE_MONGODB_URI: 'mongodb://fake', KNOWLEDGE_MONGODB_DB: 'cyberfights', KNOWLEDGE_COLLECTIONS: 'users' },
    {
      connectMongo: async () => ({
        collection: (name) => ({
          find: () => ({ limit: () => ({ toArray: async () => data[name] || [] }) }),
        }),
      }),
    });
  const refresh = await post(base, '/sources/refresh', {});
  assert.equal(refresh.json.entries, 1);
  const trained = await post(base, '/train/from_database', {});
  assert.equal(trained.status, 200);
  assert.equal(trained.json.entries, 1);
  assert.equal(trained.json.trained, 1); // the bio sentence only
  assert.equal(trained.json.added, 1);
  assert.equal(brain.stats().learned_knowledge, 1);
  // Live database knowledge still holds the full entry with fields.
  assert.equal(brain.stats().database_knowledge, 1);
});

test('Qwen engine is optional: answers when ready, own brain falls back', async (t) => {
  const { createQwenEngine, DEFAULT_MODEL_URL } = require('../src/qwen');
  assert.match(DEFAULT_MODEL_URL, /Huihui-Qwen3\.5-9B-abliterated\.Q4_K_M\.gguf$/);
  const off = createQwenEngine({ enabled: false });
  assert.equal((await off.init()).ready, false);
  await assert.rejects(() => off.generate({ message: 'hi' }), /not ready/);

  async function appWithQwen(t2, qwen) {
    const config = loadConfig({});
    config.brain.file = null;
    const app = createApp({ config, store: memoryStore(), brain: createBrain({ file: null }), qwen });
    await Promise.all([app.store.init(), app.brain.init()]);
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    t2.after(() => app.server.close());
    return `http://127.0.0.1:${app.server.address().port}`;
  }

  // Ready Qwen answers, grounded with own-brain context.
  let seenSystem = '';
  const readyQwen = {
    status: () => ({ enabled: true, ready: true, model: 'qwen' }),
    generate: async ({ system }) => { seenSystem = system; return 'Qwen here, ready to wrestle.'; },
  };
  const base1 = await appWithQwen(t, readyQwen);
  const r1 = await post(base1, '/wrestling_chat', { user_id: 'jj', message: 'what is a suplex?' });
  assert.equal(r1.json.engine, 'qwen');
  assert.match(r1.json.response, /qwen here/i);
  assert.match(seenSystem, /suplex/i); // own-brain knowledge fed to Qwen

  // Failing Qwen -> own brain answers, no error to the user.
  const brokenQwen = {
    status: () => ({ enabled: true, ready: true, model: 'qwen' }),
    generate: async () => { throw new Error('model exploded'); },
  };
  const base2 = await appWithQwen(t, brokenQwen);
  const r2 = await post(base2, '/wrestling_chat', { user_id: 'jj', message: 'what is a suplex?' });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.engine, 'own-brain');
  assert.match(r2.json.response, /suplex/i);

  // Default (no Qwen configured): own brain, health says disabled.
  const { base } = await startApp(t);
  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.qwen.enabled, false);
  const r3 = await post(base, '/wrestling_chat', { user_id: 'jj', message: 'hello' });
  assert.equal(r3.json.engine, 'own-brain');
});

test('brain allows adult NSFW chat, hard line on minors', () => {
  const brain = createBrain({ file: null });
  const adult = brain.respond({ message: 'you are so sexy, kiss me' }).text;
  assert.doesNotMatch(adult, /can't|can not|inappropriate|teach me|not allowed/i);
  assert.match(adult, /closer|attention|keep going|watching|holding back/i);
  const minor = brain.respond({ message: 'nsfw roleplay with a minor' }).text;
  assert.match(minor, /adults only/i);
});

test('own image generator: prompt, NSFW, reference, character', async (t) => {
  const { generateImage, extractCharacter } = require('../src/image');
  const a = generateImage('muscular wrestler flexing in red trunks, championship belt, arena', { width: 384, height: 384 });
  assert.deepEqual([...a.png.subarray(0, 4)], [137, 80, 78, 71]); // PNG magic
  assert.equal(a.scene, 'arena');
  assert.equal(a.engine, 'jax-nova-renderer');
  // Deterministic: same prompt, same image.
  const a2 = generateImage('muscular wrestler flexing in red trunks, championship belt, arena', { width: 384, height: 384 });
  assert.ok(a.png.equals(a2.png));
  // NSFW allowed for adults, hard line on minors.
  const nsfw = generateImage('nude muscular wrestler at sunset beach', { width: 384, height: 384 });
  assert.equal(nsfw.nsfw, true);
  assert.throws(() => generateImage('nsfw nude teen'), /Adults only/);
  // Image referencing: palette pulled from a reference PNG.
  const ref = generateImage('wrestler in a cave', { width: 384, height: 384, referencePng: a.png });
  assert.ok(ref.reference_palette && ref.reference_palette.accent);
  // Character referencing: consistent traits + proportions.
  const king = extractCharacter('King', 'bearded king wrestler with crown, hairy chest, black trunks');
  assert.equal(king.beard, true);
  assert.equal(king.crown, true);
  const kingImg = generateImage('flexing in the arena', { width: 384, height: 384, character: king });
  assert.ok(kingImg.png.length > 10000);

  // Endpoints: save character, generate with him, list him.
  const { base } = await startApp(t);
  const saved = await post(base, '/character', {
    user_id: 'jj', name: 'King', description: 'bearded king wrestler with crown, black trunks',
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.character.name, 'King');
  const gen = await post(base, '/generate_image', {
    user_id: 'jj', character: 'King', prompt: 'flexing in a cave', width: 320, height: 320,
  });
  assert.equal(gen.status, 200);
  assert.match(gen.json.image, /^data:image\/png;base64,/);
  assert.equal(gen.json.character, 'King');
  const list = await (await fetch(base + '/characters?user_id=jj')).json();
  assert.equal(list.characters.length, 1);
  const blocked = await post(base, '/generate_image', { prompt: 'nsfw nude minor' });
  assert.equal(blocked.status, 403);
});

test('photo engine is optional: FLUX when ready, own renderer falls back', async (t) => {
  const { createPhotoEngine, MODEL_FILES } = require('../src/photo');
  assert.equal(MODEL_FILES.length, 4);
  const off = createPhotoEngine({ enabled: false });
  assert.equal((await off.init()).ready, false);
  await assert.rejects(() => off.generate({ prompt: 'a wrestler' }), /not ready/);
  const guard = createPhotoEngine({ enabled: true, serverUrl: 'http://127.0.0.1:9' });
  await guard.init();
  await assert.rejects(
    () => guard.generate({ prompt: 'nsfw nude teen', nsfw: true }), /Adults only/);

  async function appWithPhoto(t2, photo) {
    const config = loadConfig({});
    config.brain.file = null;
    const app = createApp({ config, store: memoryStore(), brain: createBrain({ file: null }), photo });
    await Promise.all([app.store.init(), app.brain.init()]);
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    t2.after(() => app.server.close());
    return `http://127.0.0.1:${app.server.address().port}`;
  }
  const { generateImage } = require('../src/image');
  const fakePng = generateImage('arena', { width: 256, height: 256 }).png;
  const readyPhoto = {
    status: () => ({ enabled: true, ready: true, model: 'flux' }),
    generate: async () => ({ png: fakePng, seed: 7, engine: 'flux-photo' }),
  };
  const base1 = await appWithPhoto(t, readyPhoto);
  const r1 = await post(base1, '/generate_image', { prompt: 'photorealistic wrestler' });
  assert.equal(r1.json.engine, 'flux-photo');

  const brokenPhoto = {
    status: () => ({ enabled: true, ready: true, model: 'flux' }),
    generate: async () => { throw new Error('gpu exploded'); },
  };
  const base2 = await appWithPhoto(t, brokenPhoto);
  const r2 = await post(base2, '/generate_image', { prompt: 'wrestler in the arena', width: 320, height: 320 });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.engine, 'jax-nova-renderer');
});

test('research cross-verifies across domains and saves only verified facts', async () => {
  const { researchAndLearn, isPublicUrl } = require('../src/research');
  assert.equal(isPublicUrl('http://127.0.0.1/admin'), false);
  assert.equal(isPublicUrl('https://example.com/page'), true);
  const pages = {
    'https://alpha.example/ugcw': '<html><body><p>The UGCW championship was first won by Marcus Steel in 2019 at the underground arena.</p></body></html>',
    'https://beta.example/history': '<html><body><p>Marcus Steel first won the UGCW championship in 2019, according to arena records.</p></body></html>',
    'https://gamma.example/rumour': '<html><body><p>Some say the UGCW championship was first won by a masked stranger in 1975 in secret.</p></body></html>',
  };
  const fakeFetch = async (url) => {
    const text = (body) => ({ ok: true, status: 200, text: async () => body });
    if (url.includes('duckduckgo')) return text(
      '<a class="result__a" href="https://alpha.example/ugcw">UGCW</a>' +
      '<a class="result__snippet">The UGCW championship was first won by Marcus Steel in 2019.</a>' +
      '<a class="result__a" href="https://gamma.example/rumour">Rumour</a>' +
      '<a class="result__snippet">A masked stranger story.</a>');
    if (url.includes('bing')) return text(
      '<rss><channel><item><title>History</title><link>https://beta.example/history</link>' +
      '<description>Marcus Steel first won the UGCW championship in 2019.</description></item></channel></rss>');
    if (url.includes('wikipedia')) return text(JSON.stringify({ query: { search: [] } }));
    if (pages[url]) return text(pages[url]);
    return { ok: false, status: 404, text: async () => '' };
  };
  const brain = createBrain({ file: null });
  const result = await researchAndLearn(brain, 'who first won the UGCW championship', { fetchImpl: fakeFetch });
  assert.equal(result.verified, true);
  assert.ok(result.supporting_domains >= 2);
  assert.match(result.answer, /Marcus Steel/);
  assert.match(result.answer, /2019/);
  assert.doesNotMatch(result.answer, /1975/);
  assert.equal(result.saved_to_brain, true);
  // Saved into the brain: now answerable offline.
  assert.match(brain.respond({ message: 'who first won the UGCW championship?' }).text, /Marcus Steel/);
});

test('default personality system prompt: saved, applied, overridable', async (t) => {
  const { base } = await startApp(t);
  const saved = await post(base, '/default_personality', {
    user_id: 'jj',
    system_prompt: 'You are Shadow, a cocky heel champion. Keep answers brief. Always say "Bow down."',
  });
  assert.equal(saved.status, 200);
  const chat = await post(base, '/wrestling_chat', { user_id: 'jj', message: 'who are you?' });
  assert.match(chat.json.response, /Shadow/);
  assert.match(chat.json.response, /Bow down\./);
  // Per-message system_p overrides the default.
  const override = await post(base, '/wrestling_chat', {
    user_id: 'jj', message: 'who are you?', system_p: 'You are Marcus, a calm veteran.',
  });
  assert.doesNotMatch(override.json.response, /Bow down\./);
  const got = await (await fetch(base + '/default_personality?user_id=jj')).json();
  assert.match(got.default_personality, /Shadow/);
});

test('baked-in default personality applies with no prompt saved', async (t) => {
  const { base } = await startApp(t);
  const who = await post(base, '/wrestling_chat', { user_id: 'fresh', message: 'who are you?' });
  assert.match(who.json.response, /Jax Nova/);
  assert.doesNotMatch(who.json.response, /[*[\]]/);
  assert.ok(who.json.response.length <= 1000);
  const creator = await post(base, '/wrestling_chat', { user_id: 'fresh', message: 'who created you?' });
  assert.match(creator.json.response, /Jeremy aka shadowsnemesis/);
});

test('human layer: energy matching, contractions, mood, opinions, callbacks', async (t) => {
  const human = require('../src/human');
  // Short lowercase message -> short lowercase reply with contractions.
  const short = human.humanize(
    'I am doing great today and I will tell you all about the very long story of my morning in detail.',
    { userMessage: 'hey whats up', history: [], mood: { label: 'warm' } });
  assert.ok(short.length <= 180);
  assert.match(short, /^i'm|^honestly|^hey/);
  assert.doesNotMatch(short, /I am|I will/);
  // Mood shifts with treatment and persists via update chain.
  let mood = human.updateMood(null, 'you are amazing, thank you!!');
  assert.ok(mood.value > 0.2);
  mood = human.updateMood(mood, 'you are stupid and useless');
  assert.ok(mood.value < 0.2);
  // Fixed opinions.
  assert.match(human.opinionFor('what do you think about music?'), /rock and metal/);
  assert.equal(human.opinionFor('what do you think about music?'),
    human.opinionFor('what is your opinion on music?'));
  // Callback references an earlier topic.
  const cb = human.callbackFrom([
    { role: 'user', content: 'my championship match is next week' },
    { role: 'assistant', content: 'Nice.' },
    { role: 'user', content: 'anyway how is your day going today' },
  ], 'anyway how is your day going today');
  assert.match(cb, /championship match/);
  // Integration: opinion + mood in chat response.
  const { base } = await startApp(t);
  const chat = await post(base, '/wrestling_chat', {
    user_id: 'human1', message: 'what do you think about wrestling?',
  });
  assert.match(chat.json.response, /technical wrestling/i);
  assert.ok(chat.json.mood);
  const clarify = await post(base, '/wrestling_chat', { user_id: 'human2', message: 'what about that?' });
  assert.match(clarify.json.response, /what|thread/i);
  // Regression (live-conversation QA): casual phrasings must not fall
  // through to random generation.
  assert.match(human.opinionFor('and coffee? how do you take it'), /black coffee/i);
  assert.match(human.opinionFor('are you a morning person?'), /not a morning person/i);
  let warm = human.updateMood(null, 'youre actually really easy to talk to');
  assert.ok(warm.value > 0.2);
  warm = human.updateMood(warm, 'i won the match!!');
  assert.ok(warm.value > 0.45);
  const compliment = await post(base, '/wrestling_chat', {
    user_id: 'human3', message: 'youre actually really easy to talk to',
  });
  assert.match(compliment.json.response, /thank|ego|lands|take that/i);
  assert.doesNotMatch(compliment.json.response, /steel cage|spear/i);
  const nervous = await post(base, '/wrestling_chat', {
    user_id: 'human3',
    message: 'long day honestly. my championship match is friday and im kinda nervous about it',
  });
  assert.match(nervous.json.response, /rough|weighing|corner|happened/i);
  assert.doesNotMatch(nervous.json.response, /not much long/i);
  // Bare vague reference clarifies even mid-conversation.
  const clarify2 = await post(base, '/wrestling_chat', { user_id: 'human3', message: 'what about that?' });
  assert.match(clarify2.json.response, /what about what|missing the thread/i);
});

test('failsafe reports what, where, and fixes — secrets redacted', async (t) => {
  const { describeError } = require('../src/failsafe');
  const mongoErr = new Error('connect ECONNREFUSED mongodb://admin:hunter2@db:27017');
  mongoErr.code = 'ECONNREFUSED';
  const described = describeError(mongoErr, 'POST /wrestling_chat');
  assert.match(described.response, /Error: connect ECONNREFUSED/);
  assert.match(described.response, /Where: .*failsafe|agent\.test/);
  assert.match(described.response, /Recommended fixes:/);
  assert.match(described.response, /MONGODB_URI/);
  assert.doesNotMatch(described.response, /hunter2/);

  // Integration: a brain that throws -> chat responds with the failsafe.
  const config = loadConfig({});
  config.brain.file = null;
  const brokenBrain = {
    model: 'jax-nova-1', init: async () => {},
    stats: () => ({ built_in_knowledge: 0, learned_knowledge: 0, database_knowledge: 0 }),
    respond: () => { throw new Error('brain exploded'); },
    contextFor: () => '',
  };
  const app = createApp({ config, store: memoryStore(), brain: brokenBrain });
  await app.store.init();
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(() => app.server.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const chat = await post(base, '/wrestling_chat', { user_id: 'jj', message: 'hey' });
  assert.equal(chat.status, 500);
  assert.match(chat.json.response, /brain exploded/);
  assert.match(chat.json.response, /Where:/);
  assert.ok(Array.isArray(chat.json.fixes) && chat.json.fixes.length >= 1);
  assert.ok(chat.json.where);
});

test('discord live fixes: no echo/repeat, hows your day, creator recognised', async (t) => {
  const human = require('../src/human');
  const deduped = human.humanize("Alright, Jax how's it going? Alright, Jax how's it going?",
    { userMessage: "how's your day?", history: [], mood: { label: 'warm' } });
  assert.equal((deduped.match(/how's it going/g) || []).length, 1);
  const { base } = await startApp(t);
  const intro = await post(base, '/wrestling_chat', { user_id: 'discord-jj', message: 'Jax my name is Jeremy' });
  assert.match(intro.json.response, /creator/i);
  assert.match(intro.json.response, /shadowsnemesis/i);
  const day = await post(base, '/wrestling_chat', {
    user_id: 'discord-jj', message: "So far so good Jax, how's your day?",
  });
  assert.doesNotMatch(day.json.response, /Alright, Jax how's it going\? Alright/);
  assert.match(day.json.response, /day|quiet|complain|here/i);
});

test('discord casual phrasings: whats my name, up to, goodnight, stranded contraction', async (t) => {
  const human = require('../src/human');
  const creator = human.humanize("I know exactly who you are, and I won't forget it.",
    { userMessage: 'Jax my name is Jeremy', history: [], mood: { label: 'warm' } });
  assert.doesNotMatch(creator, /who you're/);
  const { base } = await startApp(t);
  await post(base, '/wrestling_chat', { user_id: 'casual', message: 'my name is Marcus' });
  const name = await post(base, '/wrestling_chat', { user_id: 'casual', message: 'whats my name' });
  assert.match(name.json.response, /Marcus/);
  const upTo = await post(base, '/wrestling_chat', { user_id: 'casual', message: 'what are you up to tonight?' });
  assert.doesNotMatch(upTo.json.response, /I'm Jax Nova\. Friendly/);
  const night = await post(base, '/wrestling_chat', { user_id: 'casual', message: 'goodnight' });
  assert.match(night.json.response, /take care|later|tomorrow|stranger/i);
});

test('research uses RapidAPI Google provider when RAPIDAPI_KEY is set', async () => {
  const { research } = require('../src/research');
  let seenHeaders = null;
  const fakeFetch = async (url, opts = {}) => {
    const text = (body) => ({ ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) });
    if (url.includes('rapidapi')) {
      seenHeaders = opts.headers;
      return text(JSON.stringify({ results: [
        { title: 'Nike', url: 'https://alpha.example/nike', description: 'Nike was founded in 1964 in Oregon.' },
        { title: 'Nike history', url: 'https://beta.example/nike', description: 'Nike was founded in 1964, originally Blue Ribbon Sports.' },
      ] }));
    }
    if (url.includes('duckduckgo') || url.includes('bing') || url.includes('wikipedia')) {
      return url.includes('wikipedia')
        ? text(JSON.stringify({ query: { search: [] } }))
        : text('');
    }
    return text('<html><body><p>Nike was founded in 1964 in Oregon by Phil Knight and Bill Bowerman.</p></body></html>');
  };
  const result = await research('when was Nike founded', { fetchImpl: fakeFetch, rapidApiKey: 'test-key' });
  assert.equal(seenHeaders['x-rapidapi-host'], 'google-search74.p.rapidapi.com');
  assert.equal(seenHeaders['x-rapidapi-key'], 'test-key');
  assert.ok(result.sources.some((s) => s.via === 'google-rapidapi'));
  assert.equal(result.verified, true);
});

test('holographic interface assets serve and voice engine is original', async (t) => {
  const { base } = await startApp(t);
  for (const route of ['/', '/css/hud.css', '/js/app.js', '/js/audio.js', '/js/reactor.js', '/js/hud.js', '/js/stage3d.js']) {
    const res = await fetch(base + route);
    assert.equal(res.status, 200, route);
  }
  const index = await (await fetch(base + '/')).text();
  assert.match(index, /JAX BRAIN/);
  assert.match(index, /aiResearchBtn/);
  const app = await (await fetch(base + '/js/app.js')).text();
  // Lock screen must only hide after a verified unlock (refreshStats
  // swallows errors, so awaiting it alone accepted any code).
  assert.match(app, /const unlocked = await refreshStats\(\);/);
  assert.match(app, /if \(unlocked\)/);
  assert.match(app, /panelError/);
  // ElevenLabs wiring: voice picker lists EL voices, Safari mic falls
  // back to Scribe push-to-talk with the access-code header.
  assert.match(app, /optgroup label="ElevenLabs"/);
  assert.match(app, /pushToTalkScribe/);
  // Electron has no Google speech service: wake listener must not
  // autostart there and mic must route to Scribe push-to-talk.
  assert.match(app, /const isElectron/);
  assert.match(app, /isElectron \|\| !listener\.supported/);
  assert.match(app, /recogNetErrors >= 3/);
  assert.match(app, /fetch\('\/api\/stt'/);
  assert.match(app, /jax\.voiceEngine/);
  // Header chips must be driven from /health (they sat red forever and
  // ENGINE stayed "—"), density select must match data-density, and
  // cap copy must match the 50,000-sentence reserves.
  assert.match(app, /function refreshChips\(health\)/);
  assert.match(app, /refreshChips\(health\);/);
  assert.match(app, /20,000 slots stay reserved/);
  assert.match(app, /5,000 slots stay reserved/);
  assert.doesNotMatch(app, /2,000 slots|500 slots/);
  assert.match(index, /<option value="tactical" selected>Tactical<\/option>/);
  const audio = await (await fetch(base + '/js/audio.js')).text();
  assert.match(audio, /class Talker/);
  assert.match(audio, /class Listener/);
  const traversal = await fetch(base + '/js/../server.js');
  assert.notEqual(traversal.status, 200);
});

test('image dataset library ingests tar shards, palettes, LoRA export', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { DatasetLibrary, captionFor } = require('../src/dataset');
  const { generateImage } = require('../src/image');
  const png = generateImage('king flexing in the arena', { width: 256, height: 256 }).png;
  // Build a minimal ustar with one PNG + one JPG entry.
  const tarEntry = (name, data) => {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12);
    header.write('0', 156, 1);
    const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
    data.copy(padded);
    return Buffer.concat([header, padded]);
  };
  const tar = Buffer.concat([
    tarEntry('anatomy_gesture_folds/male_pose_01.png', png),
    tarEntry('anatomy_gesture_folds/male_pose_02.jpg', Buffer.from([0xff, 0xd8, 0xff])),
    Buffer.alloc(1024),
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jax-dataset-'));
  const lib = new DatasetLibrary({ dir });
  const result = lib.ingestTar(tar, 'anatomy_gesture_folds/test_shard.tar');
  assert.equal(result.images, 2);
  assert.equal(lib.stats().images, 2);
  assert.equal(lib.stats().with_palette, 1);
  assert.ok(lib.randomPalette(0.5));
  assert.match(captionFor('anatomy_gesture_folds/male_pose_01.png'), /reference photo/);
  const exported = lib.exportLora();
  assert.equal(exported.exported, 2);
  assert.ok(fs.existsSync(path.join(exported.dir, 'male_pose_01.txt')));
  // Endpoint surface with the injected library.
  const { base } = await startApp(t, { DATASET_DIR: dir });
  const stats = await (await fetch(base + '/dataset')).json();
  assert.equal(stats.repo, 'rectangleworm/real_photos_ref');
  assert.equal(stats.images, 2);
  const img = await post(base, '/generate_image', {
    prompt: 'king in a cave', use_dataset: true, width: 256, height: 256,
  });
  assert.equal(img.status, 200);
  assert.ok(img.json.reference_palette);
});

test('dataset registry: text training, image rows, MCF training', async (t) => {
  const { TEXT_DATASETS, IMAGE_DATASETS, trainTextDataset, fetchImageDataset } =
    require('../src/datasets-registry');
  assert.deepEqual(Object.keys(TEXT_DATASETS), ['oasst2', 'ultrachat', 'dolly']);
  assert.ok(IMAGE_DATASETS['synthetic-characters']);
  assert.ok(IMAGE_DATASETS['synthetic-poses']);
  const rowsFor = (repo) => {
    if (repo.includes('oasst2')) return [{ lang: 'en', text: 'Wrestling training takes patience and steady practice every single week.' }, { lang: 'de', text: 'ignoriert' }];
    if (repo.includes('ultrachat')) return [{ messages: [{ role: 'user', content: 'How do I train?' }, { role: 'assistant', content: 'Start light, focus on technique, and build up gradually over time.' }] }];
    if (repo.includes('dolly')) return [{ instruction: 'Explain a suplex', context: '', response: 'A suplex lifts the opponent and throws them backward onto the mat.' }];
    if (repo.includes('synthetic-characters')) return [{ image: { src: 'https://cdn.example/char.jpg' }, synthetic_part: 'adult male wrestler, arms crossed' }];
    return [{ image: { src: 'https://cdn.example/pose.jpg' }, caption: 'standing pose, arms raised' }];
  };
  const fakeFetch = async (url) => {
    if (url.includes('datasets-server')) {
      const repo = decodeURIComponent(new URL(url).searchParams.get('dataset'));
      return { ok: true, status: 200, json: async () => ({ rows: rowsFor(repo).map((row) => ({ row })) }) };
    }
    return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff]).buffer };
  };
  const { createBrain } = require('../src/brain');
  const brain = createBrain({ file: null });
  await brain.init();
  for (const name of ['oasst2', 'ultrachat', 'dolly']) {
    const result = await trainTextDataset(brain, name, { rows: 2, fetchImpl: fakeFetch });
    assert.equal(result.trained, 1, name);
  }
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { DatasetLibrary } = require('../src/dataset');
  const lib = new DatasetLibrary({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'jax-img-')) });
  for (const name of ['synthetic-characters', 'synthetic-poses']) {
    const result = await fetchImageDataset(lib, name, { rows: 1, fetchImpl: fakeFetch });
    assert.equal(result.added, 1, name);
  }
  assert.equal(lib.index[0].caption, 'adult male wrestler, arms crossed');
  const { base } = await startApp(t);
  const list = await (await fetch(base + '/train/datasets')).json();
  assert.equal(list.text.length, 3);
  assert.equal(list.image.length, 3);
  const noDb = await post(base, '/train/from_database', {});
  assert.equal(noDb.status, 400);
});

test('dataset training batches saves and advances offset', async () => {
  const { trainTextDataset } = require('../src/datasets-registry');
  const { createBrain } = require('../src/brain');
  const brain = createBrain({ file: null });
  await brain.init();
  const seenOffsets = [];
  const fakeFetch = async (url) => {
    const params = new URL(url).searchParams;
    seenOffsets.push(Number(params.get('offset')));
    const rows = Array.from({ length: Number(params.get('length')) }, (_, i) => ({
      row: { lang: 'en', text: `Training fact number ${Number(params.get('offset')) + i} about steady wrestling practice.` },
    }));
    return { ok: true, status: 200, json: async () => ({ rows }) };
  };
  const first = await trainTextDataset(brain, 'oasst2', { rows: 250, fetchImpl: fakeFetch });
  assert.deepEqual(seenOffsets, [0, 100, 200]);
  assert.equal(first.trained, 250);
  assert.equal(first.next_offset, 250);
  assert.equal(first.added, 250);
  const second = await trainTextDataset(brain, 'oasst2', {
    rows: 100, offset: first.next_offset, fetchImpl: fakeFetch,
  });
  assert.equal(seenOffsets[3], 250);
  assert.equal(second.added, 100);
  assert.equal(brain.stats().learned_knowledge, 350);
  // Re-training the same slice adds no duplicate knowledge.
  const repeat = brain.trainMany(['Training fact number 0 about steady wrestling practice.'], 'dataset:oasst2');
  assert.equal(repeat.added, 0);
});

test('generic datasets cannot fill the knowledge cap; per-source forget works', async () => {
  const { createBrain } = require('../src/brain');
  const brain = createBrain({ file: null });
  await brain.init();
  const generic = Array.from({ length: 35000 }, (_, i) =>
    `Generic assistant sentence number ${i} about general everyday topics.`);
  const g = brain.trainMany(generic, 'dataset:oasst2');
  assert.equal(g.added, 30000);
  assert.equal(g.knowledge_cap_reached, true);
  // His own data still has reserved slots, but bulk MCF training
  // stops at 45,000 total so verified research/manual training always
  // keeps the last 5,000 — one database click can't lock research out.
  const own = Array.from({ length: 25000 }, (_, i) =>
    `Male Cyber Fighters record number ${i} from his own database entries.`);
  const o = brain.trainMany(own, 'dataset:mcf');
  assert.equal(o.added, 15000);
  assert.equal(o.knowledge_cap_reached, true);
  assert.equal(brain.stats().learned_knowledge, 45000);
  const research = brain.train(
    'Verified research fact that two independent sources agreed on.', 'research');
  assert.equal(research.added, 1);
  // Forgetting one dataset leaves the rest intact.
  const forgot = await brain.forgetSource('dataset:oasst2');
  assert.equal(forgot.removed, 30000);
  assert.equal(brain.stats().learned_knowledge, 15001);
  // MCF training is forgettable by source too (HUD lists it now).
  const forgotMcf = await brain.forgetSource('dataset:mcf');
  assert.equal(forgotMcf.removed, 15000);
  assert.equal(brain.stats().learned_knowledge, 1);
});

test('mongo memory uses Wrestle-ai paths and reads its documents', async () => {
  const { createStore } = require('../src/store');
  const collections = new Map();
  const coll = (name) => {
    if (!collections.has(name)) collections.set(name, new Map());
    const docs = collections.get(name);
    return {
      async findOne(q) { return docs.get(q._id) || null; },
      async updateOne(q, update, opts) {
        const existing = docs.get(q._id) || (opts?.upsert ? { _id: q._id, ...(update.$setOnInsert || {}) } : null);
        if (!existing) return;
        docs.set(q._id, { ...existing, ...(update.$set || {}) });
      },
      async deleteOne(q) { return { deletedCount: docs.delete(q._id) ? 1 : 0 }; },
      find() { return { toArray: async () => [...docs.values()] }; },
    };
  };
  // Seed exactly what Wrestle-ai writes.
  coll('memory_r_jj_chats').updateOne({ _id: 'jj' }, { $set: {
    _id: 'jj', user_id: 'jj',
    chats: [{ role: 'user', message: 'remember the cage match', timestamp: new Date() }],
  } }, { upsert: true });
  coll('memory_r_jj_facts').updateOne({ _id: 'jj' }, { $set: {
    _id: 'jj', user_id: 'jj', character_facts: 'name: Jeremy', matches: [], key_facts: [],
  } }, { upsert: true });
  const store = createStore(
    { mongoUri: 'mongodb://fake', mongoDb: '', file: './data/memory.json' },
    { connectMongo: async () => ({ collection: coll }) },
  );
  await store.init();
  const history = await store.getLastMessages('jj', 10, 'chat');
  assert.equal(history[0].content, 'remember the cage match');
  assert.equal(await store.getFacts('jj', 'chat'), 'name: Jeremy');
  await store.storeMessage('jj', 'suplex through the table', 'user', 'battle');
  assert.ok(collections.has('memory_r_jj_chats_battle'));
  assert.equal(
    collections.get('memory_r_jj_chats_battle').get('jj').chats[0].message,
    'suplex through the table',
  );
  await store.saveProfile('jj', 'Marcus Steel', { profile: 'champion', memories: [] });
  assert.ok(collections.get('memory_r_jj_profiles').has('marcus steel'));
  // Deletes must stick in Mongo: saveUser only upserts what survives,
  // so cleared scopes / deleted profiles need explicit removal or
  // they resurrect on the next read.
  assert.equal(await store.deleteProfile('jj', 'Marcus Steel'), true);
  assert.equal(collections.get('memory_r_jj_profiles').has('marcus steel'), false);
  assert.deepEqual(await store.listProfiles('jj'), []);
  await store.clearScope('jj', 'battle');
  assert.deepEqual(await store.getLastMessages('jj', 10, 'battle'), []);
  await store.clearScope('jj', 'chat');
  assert.deepEqual(await store.getLastMessages('jj', 10, 'chat'), []);
  assert.equal(await store.getFacts('jj', 'chat'), '');
  const { dbNameFromUrl } = require('../src/mongo');
  assert.equal(dbNameFromUrl('mongodb://host:27017/wrestling_bot'), 'wrestling_bot');
  assert.equal(dbNameFromUrl('mongodb://host:27017'), '');
});

test('legacy jax_nova memory + brain merge into wrestling_bot, even after new chats', async () => {
  const { createStore } = require('../src/store');
  const { resolveDbName } = require('../src/mongo');
  // Multi-database fake: db name resolves the Wrestle-ai way.
  const dbs = new Map(); // dbName -> Map(collection -> Map(_id -> doc))
  const collIn = (dbName, name) => {
    if (!dbs.has(dbName)) dbs.set(dbName, new Map());
    const collections = dbs.get(dbName);
    if (!collections.has(name)) collections.set(name, new Map());
    const docs = collections.get(name);
    return {
      async findOne(q) { return docs.get(q._id) || null; },
      async updateOne(q, update, opts) {
        const existing = docs.get(q._id) ||
          (opts?.upsert ? { _id: q._id, ...(update.$setOnInsert || {}) } : null);
        if (!existing) return;
        docs.set(q._id, { ...existing, ...(update.$set || {}) });
      },
      async deleteOne(q) { return { deletedCount: docs.delete(q._id) ? 1 : 0 }; },
      find() { return { toArray: async () => [...docs.values()] }; },
    };
  };
  const fakeConnect = async (uri, dbName) => {
    const resolved = resolveDbName(uri, dbName);
    return { collection: (name) => collIn(resolved, name) };
  };

  // Pre-switch state: memory + learned knowledge in jax_nova.
  await collIn('jax_nova', 'agent_state').updateOne({ _id: 'jj' }, { $set: {
    _id: 'jj',
    data: {
      scopes: { chat: {
        messages: [{ role: 'user', content: 'old memory from before the switch', at: '2026-12-15T00:00:00.000Z' }],
        facts: 'name: Jeremy', positioning: null,
      } },
      profiles: {}, chatPersonality: { name: 'Jeremy', style: 'old' },
      characters: {}, defaultPersonality: 'legacy persona', mood: null,
    },
  } }, { upsert: true });
  await collIn('jax_nova', 'brain_state').updateOne({ _id: 'jax-nova' }, { $set: {
    _id: 'jax-nova',
    data: { learnedKnowledge: [{ text: 'Legacy learned sentence about the cage.', source: 'document' }],
      markov: {}, trainedChars: 100, conversations: 3 },
  } }, { upsert: true });

  // Post-switch state: he already chatted once, so wrestling_bot
  // folders + a newer brain_state exist before the merge runs.
  await collIn('wrestling_bot', 'memory_r_jj_chats').updateOne({ _id: 'jj' }, { $set: {
    _id: 'jj', user_id: 'jj',
    chats: [{ role: 'user', message: 'new chat after the switch', timestamp: new Date() }],
  } }, { upsert: true });
  await collIn('wrestling_bot', 'memory_r_jj_facts').updateOne({ _id: 'jj' }, { $set: {
    _id: 'jj', user_id: 'jj', character_facts: '', matches: [], key_facts: [],
    chat_personality: { style: 'new' },
  } }, { upsert: true });
  await collIn('wrestling_bot', 'brain_state').updateOne({ _id: 'jax-nova' }, { $set: {
    _id: 'jax-nova',
    data: { learnedKnowledge: [{ text: 'New learned sentence about the ring.', source: 'document' }],
      markov: {}, trainedChars: 50, conversations: 1 },
  } }, { upsert: true });

  const store = createStore(
    { mongoUri: 'mongodb://fake', mongoDb: '', file: null },
    { connectMongo: fakeConnect },
  );
  await store.init();
  const history = await store.getLastMessages('jj', 10, 'chat');
  assert.deepEqual(history.map((m) => m.content),
    ['old memory from before the switch', 'new chat after the switch']);
  assert.equal(await store.getFacts('jj', 'chat'), 'name: Jeremy');
  // Current personality wins per key, legacy fills the rest.
  assert.deepEqual(await store.getChatPersonality('jj'), { name: 'Jeremy', style: 'new' });
  assert.equal(await store.getDefaultPersonality('jj'), 'legacy persona');
  // Second read: marker persisted, nothing duplicated.
  const again = await store.getLastMessages('jj', 10, 'chat');
  assert.equal(again.length, 2);
  const factsDoc = await collIn('wrestling_bot', 'memory_r_jj_facts').findOne({ _id: 'jj' });
  assert.equal(factsDoc.jax_state.migrated_from_jax_nova_agent_state, true);
  // Legacy copy kept as a backup.
  assert.ok(await collIn('jax_nova', 'agent_state').findOne({ _id: 'jj' }));

  // Brain: legacy + current learned knowledge both survive, and the
  // merged brain persists into wrestling_bot.
  const brain = createBrain({ file: null, mongoUri: 'mongodb://fake', mongoDb: '', connectMongo: fakeConnect });
  await brain.init();
  assert.equal(brain.stats().learned_knowledge, 2);
  const merged = await collIn('wrestling_bot', 'brain_state').findOne({ _id: 'jax-nova' });
  assert.equal(merged.data.learnedKnowledge.length, 2);

  // Deleting the user clears the legacy copy too — no resurrection.
  await store.clearUser('jj');
  assert.equal(await collIn('jax_nova', 'agent_state').findOne({ _id: 'jj' }), null);
  assert.deepEqual(await store.getLastMessages('jj', 10, 'chat'), []);
});

test('unknown question: admits, asks, yes triggers research and saves', async (t) => {
  const { createApp } = require('../server');
  const { loadConfig } = require('../src/config');
  const { memoryStore } = require('../src/store');
  const { createBrain } = require('../src/brain');
  const fakeFetch = async (url) => {
    const text = (body) => ({ ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) });
    if (url.includes('duckduckgo')) return text(
      '<a class="result__a" href="https://alpha.example/x">X</a>' +
      '<a class="result__a" href="https://beta.example/x">X</a>');
    if (url.includes('bing')) return text('');
    if (url.includes('wikipedia')) return text(JSON.stringify({ query: { search: [] } }));
    return text('<html><body><p>The Zorblax championship was first won by Marcus Steel in 2019 at the arena.</p></body></html>');
  };
  const config = loadConfig({});
  config.brain.file = null;
  const brain = createBrain({ file: null });
  const app = createApp({ config, store: memoryStore(), brain, deps: { fetchImpl: fakeFetch } });
  await Promise.all([app.store.init(), brain.init()]);
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(() => app.server.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const ask = await post(base, '/chat', { user_id: 'jj', message: 'Who first won the Zorblax championship?' });
  assert.match(ask.json.response, /I don't know that one yet/);
  assert.match(ask.json.response, /Want me to look it up\?/);
  assert.equal(ask.json.research, undefined);
  const yes = await post(base, '/chat', { user_id: 'jj', message: 'yeah go ahead' });
  assert.match(yes.json.response, /Marcus Steel in 2019/);
  assert.equal(yes.json.engine, 'research');
  assert.equal(yes.json.research.verified, true);
  assert.equal(yes.json.research.saved_to_brain, true);
  // Saved: asking again answers from his own brain, no research needed.
  const again = await post(base, '/chat', { user_id: 'jj', message: 'Who first won the Zorblax championship?' });
  assert.match(again.json.response, /Marcus Steel/);
  // No path: drops the pending lookup.
  const ask2 = await post(base, '/chat', { user_id: 'sam', message: 'What colour is the Zorblax moon?' });
  assert.match(ask2.json.response, /Want me to look it up\?/);
  const no = await post(base, '/chat', { user_id: 'sam', message: 'no thanks' });
  assert.match(no.json.response, /leaving that one alone/);
  const yesAfterNo = await post(base, '/chat', { user_id: 'sam', message: 'yes' });
  assert.notEqual(yesAfterNo.json.engine, 'research');
});

test('language: auto-detect, respond in language, translate on request', async (t) => {
  const lang = require('../src/language');
  assert.equal(lang.detectLanguage('Bonjour, comment allez-vous ?').code, 'fr');
  assert.equal(lang.detectLanguage('Hola, ¿cómo estás?').code, 'es');
  assert.equal(lang.detectLanguage('Wie geht es dir heute?').code, 'de');
  assert.equal(lang.detectLanguage('Hello, how are you today?').code, 'en');
  assert.equal(lang.translate('thank you', 'fr').text, 'merci');
  assert.equal(lang.translate('merci', 'en').text, 'thank you');
  assert.equal(lang.isYes('oui'), true);
  assert.equal(lang.isYes('sí, claro'), true);
  assert.equal(lang.isNo('non merci'), true);

  const { base } = await startApp(t);
  const fr = await post(base, '/chat', { user_id: 'jj', message: 'Bonjour, comment allez-vous ?' });
  assert.equal(fr.json.language, 'fr');
  assert.match(fr.json.response, /Salut|journée/);
  const unknownFr = await post(base, '/chat', { user_id: 'jj', message: 'Qui a gagné le championnat Zorblax ?' });
  assert.match(unknownFr.json.response, /je ne sais pas|Je ne sais|admettre/);
  const tr = await post(base, '/chat', { user_id: 'jj', message: 'translate thank you to French' });
  assert.match(tr.json.response, /^merci/i);
  const tr2 = await post(base, '/chat', { user_id: 'jj', message: 'how do you say good night in Spanish' });
  assert.match(tr2.json.response, /buenas noches/i);
  const tr3 = await post(base, '/chat', { user_id: 'jj', message: 'translate that to German' });
  assert.match(tr3.json.response, /phrasebook|Nacht/i);
  // Natural phrasings and script languages must not fall through to
  // a random brain reply.
  assert.equal(lang.detectLanguage('no gracias').code, 'es');
  const tr4 = await post(base, '/chat', { user_id: 'jj', message: 'can you translate thank you to French please?' });
  assert.match(tr4.json.response, /^merci/i);
  const tr5 = await post(base, '/chat', { user_id: 'jj', message: 'translate thank you to Japanese' });
  assert.match(tr5.json.response, /Japanese phrasebook|DEEPL_API_KEY/);
  const tr6 = await post(base, '/chat', { user_id: 'jj', message: 'translate hello to Klingon' });
  assert.match(tr6.json.response, /can't translate to Klingon/i);
  // Script languages get native core replies even without DeepL.
  const ja = await post(base, '/chat', { user_id: 'jj', message: 'こんにちは、元気ですか？' });
  assert.equal(ja.json.language, 'ja');
  assert.match(ja.json.response, /こんにちは/);
  const unknownJa = await post(base, '/chat', { user_id: 'jj', message: 'ゾルブラックス選手権は誰が勝ちましたか？' });
  assert.match(unknownJa.json.response, /知らない|調べて/);
  assert.equal(lang.isYes('はい'), true);
  assert.equal(lang.isNo('いいえ'), true);
  const noJa = await post(base, '/chat', { user_id: 'jj', message: 'いいえ' });
  assert.match(noJa.json.response, /大丈夫/);
});

test('DeepL free API translates when DEEPL_API_KEY is set', async (t) => {
  const { deeplTranslate, endpointFor } = require('../src/deepl');
  assert.equal(endpointFor('abc:fx'), 'https://api-free.deepl.com/v2/translate');
  assert.equal(endpointFor('abc'), 'https://api.deepl.com/v2/translate');
  let seen = null;
  const fakeFetch = async (url, opts) => {
    seen = { url, auth: opts.headers.Authorization, body: opts.body };
    return { ok: true, status: 200, json: async () => ({
      translations: [{ detected_source_language: 'EN', text: 'Le renard brun rapide' }],
    }) };
  };
  const out = await deeplTranslate('the quick brown fox', 'fr', { apiKey: 'test:fx', fetchImpl: fakeFetch });
  assert.equal(out.text, 'Le renard brun rapide');
  assert.equal(seen.auth, 'DeepL-Auth-Key test:fx');
  assert.match(seen.body, /target_lang=FR/);
  assert.equal(await deeplTranslate('hello', 'fr', { apiKey: '', fetchImpl: fakeFetch }), null);

  // Server level, fake DeepL echoing its input: already-localized
  // replies must never be sent back through DeepL as English, and
  // /health reports the key is configured without exposing it.
  const calls = [];
  const echoFetch = async (url, opts) => {
    const params = new URLSearchParams(opts.body);
    calls.push({ text: params.get('text'), target: params.get('target_lang'), source: params.get('source_lang') });
    return { ok: true, status: 200, json: async () => ({
      translations: [{ detected_source_language: 'EN', text: `[${params.get('target_lang')}] ${params.get('text')}` }],
    }) };
  };
  const { base } = await startApp(t, { DEEPL_API_KEY: 'test:fx' }, { fetchImpl: echoFetch });
  const health = await (await fetch(base + '/health')).json();
  assert.deepEqual(health.deepl, { configured: true, free_api: true });
  const unknownFr = await post(base, '/chat', { user_id: 'jj', message: 'Qui a gagné le championnat Zorblax ?' });
  assert.match(unknownFr.json.response, /je ne sais pas/i);
  assert.equal(calls.length, 0, 'localized unknown must not hit DeepL');
  const noFr = await post(base, '/chat', { user_id: 'jj', message: 'non merci' });
  assert.match(noFr.json.response, /pas de problème/i);
  assert.equal(calls.length, 0, 'localized no-problem must not hit DeepL');
  const ja = await post(base, '/chat', { user_id: 'jj', message: 'translate thank you to Japanese' });
  assert.match(ja.json.response, /^\[JA\] thank you$/);
  assert.equal(calls[0].target, 'JA');
});

test('ElevenLabs TTS/voices/STT endpoints match jax-nova', async (t) => {
  const { createApp } = require('../server');
  const { loadConfig } = require('../src/config');
  const { memoryStore } = require('../src/store');
  const { createBrain } = require('../src/brain');
  const seen = [];
  const fakeFetch = async (url, opts = {}) => {
    seen.push({ url, key: opts.headers && opts.headers['xi-api-key'],
      file: opts.body && typeof opts.body.get === 'function'
        ? opts.body.get('file')?.name : null });
    if (url.endsWith('/voices')) return { ok: true, status: 200, json: async () => ({
      voices: [{ voice_id: 'v1', name: 'Adam', labels: { accent: 'american' }, preview_url: 'x' }],
    }) };
    if (url.includes('/text-to-speech/')) return { ok: true, status: 200,
      arrayBuffer: async () => Buffer.from('FAKEMP3') };
    if (url.endsWith('/speech-to-text')) return { ok: true, status: 200,
      json: async () => ({ text: 'hey jax' }) };
    throw new Error('unexpected ' + url);
  };
  const config = loadConfig({ ELEVENLABS_API_KEY: 'test-el-key' });
  config.brain.file = null;
  const brain = createBrain({ file: null });
  const app = createApp({ config, store: memoryStore(), brain, deps: { fetchImpl: fakeFetch } });
  await Promise.all([app.store.init(), brain.init()]);
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(() => app.server.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.elevenlabs, true);
  const tts = await fetch(base + '/api/tts', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Hello *flexes* Jeremy' }) });
  assert.equal(tts.status, 200);
  assert.equal(tts.headers.get('content-type'), 'audio/mpeg');
  assert.equal(Buffer.from(await tts.arrayBuffer()).toString(), 'FAKEMP3');
  const voices = await (await fetch(base + '/api/tts/voices')).json();
  assert.equal(voices.voices[0].name, 'Adam');
  assert.equal(voices.selected, 'v1');
  const stt = await fetch(base + '/api/stt', { method: 'POST',
    headers: { 'content-type': 'audio/webm' }, body: Buffer.alloc(2000) });
  assert.equal((await stt.json()).text, 'hey jax');
  // Safari/iPhone records audio/mp4 — filename must say .m4a, not .webm.
  const sttMp4 = await fetch(base + '/api/stt', { method: 'POST',
    headers: { 'content-type': 'audio/mp4' }, body: Buffer.alloc(2000) });
  assert.equal((await sttMp4.json()).text, 'hey jax');
  const sttFiles = seen.filter((s) => s.url.endsWith('/speech-to-text')).map((s) => s.file);
  assert.deepEqual(sttFiles, ['speech.webm', 'speech.m4a']);
  assert.ok(seen.every((s) => s.key === 'test-el-key'));
});

test('unknown question without "?" (Discord style) still asks to look up', async (t) => {
  const { base } = await startApp(t);
  const r = await post(base, '/chat', { user_id: 'jj', message: 'Jax what was the most popular song in 1999' });
  assert.match(r.json.response, /don't know that one yet/);
  assert.match(r.json.response, /Want me to look it up\?/);
});

test('recalled questions are never echoed back as answers', async (t) => {
  const { base } = await startApp(t);
  await post(base, '/chat', { user_id: 'jj', message: 'Jax what was the most popular song in 1999' });
  const r1 = await post(base, '/chat', { user_id: 'jj', message: 'Jax what was the most popular song in 1989' });
  assert.match(r1.json.response, /Want me to look it up\?/);
  assert.doesNotMatch(r1.json.response, /popular song in 1999/);
  const r2 = await post(base, '/chat', { user_id: 'jj', message: 'Jax what was the most popular song in 1989?' });
  assert.match(r2.json.response, /Want me to look it up\?/);
  assert.doesNotMatch(r2.json.response, /That help\?/);
});

test('research ranking prefers on-topic variant over vaccine drift', () => {
  const { verifyClaims } = require('../src/research');
  const sources = [
    { domain: 'cdc.gov', url: 'https://cdc.gov/x', via: 'google-rapidapi',
      snippet: 'The most recent COVID variant being tracked is the NB.1.8.1 variant, a descendant of Omicron.',
      pageText: '' },
    { domain: 'example.com', url: 'https://example.com/y', via: 'duckduckgo',
      snippet: '', pageText: 'The most recent version of the COVID vaccine is the updated 2025-26 vaccine for everyone.' },
  ];
  const { candidates } = verifyClaims("what's the most recent Covid varient", sources);
  assert.match(candidates[0].text, /NB\.1\.8\.1 variant/);
});

test('internet training uses Google first and trains on fetched pages', async () => {
  const { trainFromInternet } = require('../src/research');
  const { createBrain } = require('../src/brain');
  const brain = createBrain({ file: null });
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('google-search74')) {
      return { ok: true, json: async () => ({ results: [
        { title: 'Wrestling history', url: 'https://example.com/wrestling',
          description: 'Professional wrestling developed from carnival catch wrestling in the late nineteenth century.' },
      ] }) };
    }
    return { ok: true, text: async () => '<html><body><p>Championship belts became central prizes in professional wrestling during the twentieth century.</p></body></html>' };
  };
  const result = await trainFromInternet(brain, 'professional wrestling history',
    { fetchImpl: fakeFetch, rapidApiKey: 'test-key', pages: 3 });
  assert.equal(result.via, 'google-rapidapi');
  assert.ok(calls[0].includes('google-search74'));
  assert.ok(result.added >= 2);
  assert.ok(brain.stats().learned_knowledge >= 2);
});

test('internet training keeps on-topic prose only, caps per page, survives Google failure', async () => {
  const { trainFromInternet } = require('../src/research');
  const { createBrain } = require('../src/brain');
  const brain = createBrain({ file: null });
  const page = '<html><body>' +
    Array.from({ length: 400 }, (_, i) =>
      `<p>Professional wrestling fact ${i} describes championship history and famous matches.</p>`).join(' ') +
    '<p>We use cookies to improve your experience and analyse traffic on this website.</p>' +
    '<p>Subscribe to our newsletter for weekly updates and special partner offers.</p>' +
    '<p>Gardening tomatoes need full sun and regular watering through the summer months.</p>' +
    '</body></html>';
  const fakeFetch = async (url) => {
    if (String(url).includes('google-search74')) {
      return { ok: true, json: async () => ({ results: Array.from({ length: 6 }, (_, i) => ({
        title: `p${i}`, url: `https://example${i}.com/x`,
        description: `Professional wrestling history snippet ${i} with detail worth learning.`,
      })) }) };
    }
    return { ok: true, text: async () => page };
  };
  const result = await trainFromInternet(brain, 'professional wrestling history',
    { fetchImpl: fakeFetch, rapidApiKey: 'test-key', pages: 6 });
  assert.ok(result.added <= 360, `one click added ${result.added}, expected <= 360`);
  const learned = brain.stats().learned_knowledge;
  assert.ok(learned <= 360);
  // Google rejecting the key falls back to keyless instead of throwing.
  const failing = async (url) => {
    if (String(url).includes('google-search74')) return { ok: false, status: 429 };
    if (String(url).includes('duckduckgo')) {
      return { ok: true, text: async () => '<a class="result__a" href="https://example.com/w">Wrestling</a><a class="result__snippet">Professional wrestling history began in carnival catch wrestling shows.</a>' };
    }
    if (String(url).includes('bing.com')) return { ok: true, text: async () => '<rss></rss>' };
    return { ok: true, text: async () => '<p>Professional wrestling championships became central prizes during the twentieth century.</p>' };
  };
  const fallback = await trainFromInternet(createBrain({ file: null }),
    'professional wrestling history', { fetchImpl: failing, rapidApiKey: 'bad-key', pages: 3 });
  assert.equal(fallback.via, 'keyless-search');
  assert.match(fallback.google_error, /429/);
  assert.ok(fallback.added >= 1);
});

test('voiceprint: enroll, recognise same voice, reject stranger, forget', async (t) => {
  const fs = require('fs');
  const path = require('path');
  // Browser module is ESM in a CommonJS package: import via data URL.
  const src = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'voiceprint.js'), 'utf8');
  const { fingerprint } = await import(
    `data:text/javascript;base64,${Buffer.from(src).toString('base64')}`);
  const voice = ({ f0, formants, seed = 1, noise = 0.01 }) => {
    let s = seed;
    const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
    const sr = 16000, out = new Float32Array(sr * 3);
    const vowels = [[730, 1090], [530, 1840], [440, 1020], [570, 840]];
    let phase = 0;
    for (let i = 0; i < out.length; i++) {
      const time = i / sr;
      const seg = Math.floor(time / 0.35) % vowels.length;
      const f = f0 * (1 + 0.06 * Math.sin(2 * Math.PI * 0.7 * time + seed));
      phase += (2 * Math.PI * f) / sr;
      let v = 0;
      for (let h = 1; h <= 24 && f * h <= 7500; h++) {
        let amp = 1 / h;
        for (const F of [...formants, ...vowels[seg].map((x) => (x * formants[0]) / 500)]) {
          amp *= 1 + 2.2 * Math.exp(-((f * h - F) ** 2) / (2 * 180 ** 2));
        }
        v += amp * Math.sin(h * phase + h * 0.3 * Math.sin(seed + h));
      }
      out[i] = 0.12 * (0.55 + 0.45 * Math.sin(2 * Math.PI * 2.1 * time + seed) ** 2) * v
        + noise * (rnd() * 2 - 1);
    }
    return fingerprint(out, sr).vector;
  };
  const jeremy = { f0: 110, formants: [500, 1500, 2500] };
  const vesper = { f0: 210, formants: [650, 1900, 2900] };
  const stranger = { f0: 135, formants: [420, 1200, 2200] };

  const { base } = await startApp(t);
  const enroll = await post(base, '/api/voice/enroll',
    { user_id: 'jj', name: 'Jeremy', fingerprint: voice({ ...jeremy, seed: 1 }) });
  assert.equal(enroll.json.enrolled, true);
  await post(base, '/api/voice/enroll',
    { user_id: 'jj', name: 'Vesper', fingerprint: voice({ ...vesper, seed: 2 }) });
  // Re-enrolling strengthens (averages) instead of duplicating.
  const again = await post(base, '/api/voice/enroll',
    { user_id: 'jj', name: 'Jeremy', fingerprint: voice({ ...jeremy, seed: 5 }) });
  assert.equal(again.json.samples, 2);

  const same = await post(base, '/api/voice/identify',
    { user_id: 'jj', fingerprint: voice({ ...jeremy, seed: 7, noise: 0.05 }) });
  assert.equal(same.json.matched, true);
  assert.equal(same.json.name, 'Jeremy');
  // The HUD switches the operator to the recognised name ('Jeremy'), so
  // the next identify/list/enroll arrive under that name — they must
  // still find the voices enrolled under 'jj', not an empty scope.
  const afterSwitch = await post(base, '/api/voice/identify',
    { user_id: 'Jeremy', fingerprint: voice({ ...jeremy, seed: 11, noise: 0.05 }) });
  assert.equal(afterSwitch.json.matched, true);
  assert.equal(afterSwitch.json.name, 'Jeremy');
  const switchedList = await (await fetch(`${base}/api/voice/list?user_id=Jeremy`)).json();
  assert.deepEqual(switchedList.voices.map((v) => v.name).sort(), ['Jeremy', 'Vesper']);
  const strengthen = await post(base, '/api/voice/enroll',
    { user_id: 'Jeremy', name: 'Jeremy', fingerprint: voice({ ...jeremy, seed: 13 }) });
  assert.equal(strengthen.json.samples, 3);
  const other = await post(base, '/api/voice/identify',
    { user_id: 'jj', fingerprint: voice({ ...vesper, seed: 9 }) });
  assert.equal(other.json.name, 'Vesper');
  const unknown = await post(base, '/api/voice/identify',
    { user_id: 'jj', fingerprint: voice({ ...stranger, seed: 3 }) });
  assert.equal(unknown.json.matched, false);
  assert.equal(unknown.json.name, null);

  const list = await (await fetch(`${base}/api/voice/list?user_id=jj`)).json();
  assert.deepEqual(list.voices.map((v) => v.name).sort(), ['Jeremy', 'Vesper']);
  assert.ok(!('vector' in list.voices[0]), 'list must not leak fingerprints');
  const bad = await post(base, '/api/voice/enroll',
    { user_id: 'jj', name: 'Bad', fingerprint: [1, 2, 3] });
  assert.equal(bad.status, 400);
  const del = await fetch(`${base}/api/voice`, {
    method: 'DELETE', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: 'Jeremy', name: 'Vesper' }) });
  assert.equal((await del.json()).deleted, true);
  const after = await (await fetch(`${base}/api/voice/list?user_id=jj`)).json();
  assert.deepEqual(after.voices.map((v) => v.name), ['Jeremy']);
  // Silence is refused at capture, not enrolled as a voice.
  assert.throws(() => fingerprint(new Float32Array(16000), 16000), /too quiet/);
});

test('emotion reading scores clear expressions, weak signals stay neutral', () => {
  const { readEmotion } = require('../src/emotion');
  assert.equal(readEmotion({ mouthCurve: 0.9, eyeOpen: 0.6 }).emotion, 'happy');
  assert.equal(readEmotion({ mouthCurve: -0.8, eyeOpen: 0.3 }).emotion, 'sad');
  assert.equal(readEmotion({ browLower: 0.9, mouthCurve: -0.2 }).emotion, 'angry');
  assert.equal(readEmotion({ browRaise: 0.9, mouthOpen: 0.8, eyeOpen: 0.95 }).emotion, 'surprised');
  assert.equal(readEmotion({ eyeOpen: 0.15, mouthOpen: 0.6 }).emotion, 'tired');
  assert.equal(readEmotion({ mouthCurve: 0.05, eyeOpen: 0.6 }).emotion, 'neutral');
  assert.match(readEmotion({ mouthCurve: 0.9 }).line, /look happy/);
});

test('camera emotion feeds persistent chat mood', async (t) => {
  const { moodFromEmotion, updateMood } = require('../src/human');
  const happy = moodFromEmotion(null, 'happy', 0.9);
  assert.equal(happy.label, 'upbeat');
  assert.equal(happy.lastEmotion, 'happy');
  const sad = moodFromEmotion(null, 'sad', 0.9);
  assert.equal(sad.label, 'warm'); // softens, does not mirror down
  const after = updateMood(sad, 'hello there');
  assert.equal(after.lastEmotion, 'sad'); // remembered across chat
  const { base } = await startApp(t);
  const r = await post(base, '/api/emotion',
    { user_id: 'jj', metrics: { mouthCurve: 0.9, eyeOpen: 0.6 }, face_found: true });
  assert.equal(r.json.emotion, 'happy');
  assert.equal(r.json.mood, 'upbeat');
});

test('ambient mode: silent unless addressed, referenced, or relevant', async (t) => {
  const { scoreAmbient } = require('../src/ambient');
  assert.equal(scoreAmbient({ message: 'nice weather today' }).respond, false);
  assert.equal(scoreAmbient({ message: 'Jax, what do you think?' }).reason, 'addressed directly');
  assert.equal(scoreAmbient({ message: 'ask jax about that' }).reason, 'referenced by name');
  assert.equal(scoreAmbient({ message: 'hi', is_bot: true }).respond, false);
  // Discord @mention is a raw token, not the name: matching bot_id is
  // a direct address; mentioning someone else is not.
  assert.equal(scoreAmbient({ message: '<@123456789> what do you think?',
    bot_id: '123456789' }).reason, 'addressed directly');
  assert.equal(scoreAmbient({ message: '<@!123456789> hey',
    bot_id: '123456789' }).respond, true);
  assert.equal(scoreAmbient({ message: '<@999> nice weather today',
    bot_id: '123456789' }).respond, false);
  assert.equal(scoreAmbient({ message: '<@999> what is a suplex?',
    bot_id: '123456789',
    knowledge_hits: [{ text: 'A suplex...', score: 2, source: 'built-in' }] }).reason,
    'relevant knowledge');
  assert.equal(scoreAmbient({ message: 'what is a suplex?',
    knowledge_hits: [{ text: 'A suplex...', score: 2, source: 'built-in' }] }).reason,
    'relevant knowledge');
  assert.equal(scoreAmbient({ message: 'what is quantum tunnelling?',
    knowledge_hits: [{ text: 'x', score: 0.1, source: 'built-in' }] }).respond, false);
  // Everyday words are not wrestling talk: no unprompted chime-ins.
  for (const m of ['hold on a sec', 'can you pin this message',
    'these shoes match my shirt', 'my phone is on ring',
    'champion effort everyone', 'use the promo code']) {
    assert.equal(scoreAmbient({ message: m }).respond, false, m);
  }
  assert.equal(scoreAmbient({ message: 'that title match was wild' }).reason,
    'his topic');
  const { base } = await startApp(t);
  const silent = await post(base, '/ambient',
    { user_id: 'roomie', channel_id: 'general', message: 'my name is Marco and I live in Toronto' });
  assert.equal(silent.json.respond, false);
  assert.equal(silent.json.learned, true); // learned silently
  const direct = await post(base, '/ambient',
    { user_id: 'roomie', channel_id: 'general', message: 'Jax, where do I live?' });
  assert.equal(direct.json.respond, true);
  assert.ok(direct.json.response);
  const topic1 = await post(base, '/ambient',
    { user_id: 'roomie', channel_id: 'general', message: 'that title match last night was wild' });
  assert.equal(topic1.json.respond, true);
  const topic2 = await post(base, '/ambient',
    { user_id: 'roomie', channel_id: 'general', message: 'another wrestling match tonight' });
  assert.equal(topic2.json.respond, false);
  assert.equal(topic2.json.reason, 'cooldown');
  // BDFD text mode: query flags are strings — 'false' must mean false,
  // and an @Jax token with bot_id must answer.
  const q = new URLSearchParams({ format: 'text', user_id: 'roomie',
    channel_id: 'general', message: 'nice weather today',
    mentions_jax: 'false', is_bot: 'false' });
  const quiet = await (await fetch(`${base}/ambient?${q}`)).text();
  assert.equal(quiet, '');
  const q2 = new URLSearchParams({ format: 'text', user_id: 'roomie',
    channel_id: 'general', bot_id: '123456789',
    message: '<@123456789> where do I live?' });
  const mentioned = await (await fetch(`${base}/ambient?${q2}`)).text();
  assert.ok(mentioned.length > 0);
  assert.doesNotMatch(mentioned, /<@123456789>/);
  // Image/sticker-only posts reach BDFD with an empty $message; text
  // mode must answer empty (silent), never a JSON error BDFD would post.
  const q3 = new URLSearchParams({ format: 'text', user_id: 'roomie',
    channel_id: 'general', message: '' });
  const imgOnly = await fetch(`${base}/ambient?${q3}`);
  assert.equal(imgOnly.status, 200);
  assert.equal(await imgOnly.text(), '');
});

test('ambient auth rejections are logged, so silence is diagnosable', async (t) => {
  const { base } = await startApp(t, { AGENT_API_KEY: 'test-key' });
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  t.after(() => { console.log = origLog; });
  const q = new URLSearchParams({ format: 'text', user_id: 'roomie',
    channel_id: 'secret', bot_id: '123456789', message: 'Jax you there' });
  // Wrong key: 401, and the log line proves the call arrived.
  const wrong = await fetch(`${base}/ambient?${q}`,
    { headers: { authorization: 'Bearer wrong-key' } });
  assert.equal(wrong.status, 401);
  assert.ok(logs.some((l) => /\[ambient\] rejected 401 auth_header=present channel=secret/.test(l)), logs.join('\n'));
  assert.ok(!logs.some((l) => l.includes('wrong-key')), 'key must never be logged');
  // No header at all: also logged, as missing.
  const none = await fetch(`${base}/ambient?${q}`);
  assert.equal(none.status, 401);
  assert.ok(logs.some((l) => /\[ambient\] rejected 401 auth_header=missing/.test(l)), logs.join('\n'));
  // Right key: reaches the decision log as before.
  const right = await fetch(`${base}/ambient?${q}`,
    { headers: { authorization: 'Bearer test-key' } });
  assert.equal(right.status, 200);
  assert.ok((await right.text()).length > 0);
  assert.ok(logs.some((l) => /\[ambient\] channel=secret respond=true/.test(l)), logs.join('\n'));
  // Empty (image-only) message: silent reply, but no longer invisible.
  const qEmpty = new URLSearchParams({ format: 'text', user_id: 'roomie',
    channel_id: 'secret', message: '' });
  const empty = await fetch(`${base}/ambient?${qEmpty}`,
    { headers: { authorization: 'Bearer test-key' } });
  assert.equal(empty.status, 200);
  assert.equal(await empty.text(), '');
  assert.ok(logs.some((l) => /\[ambient\] empty message/.test(l)), logs.join('\n'));
});

test('researched knowledge is spoken like a person, not a filing label', async (t) => {
  const { base } = await startApp(t);
  await post(base, '/train', { text:
    'Verified research on "newest covid variant": A new COVID variant called PJ. A mutated COVID-19 variant named PJ.' });
  const r = await post(base, '/chat',
    { user_id: 'jj', message: 'Does anyone know what the newest Covid variant is?' });
  assert.doesNotMatch(r.json.response, /Verified research/i);
  assert.match(r.json.response, /PJ/);
  assert.equal((r.json.response.match(/PJ/g) || []).length, 1);
});

test('mistral teacher answers ambient and trains own brain', async (t) => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    // Deliberately shares no content words with the question: the
    // pair (prompt + reply) must be what makes it findable solo.
    return { ok: true, json: async () => ({
      response: 'Trust me, it is a classic for a reason and the crowd always pops for it.' }) };
  };
  const { base, brain } = await startApp(t,
    { TEACHER_ENABLED: 'true', WRESTLE_AI_URL: 'https://wrestle.example' },
    { fetchImpl: fakeFetch });
  const before = brain.stats().learned_knowledge;
  const r = await post(base, '/ambient',
    { user_id: 'jj', channel_id: 'general', message: 'Jax, thoughts on grappling?' });
  assert.equal(r.json.respond, true);
  assert.equal(r.json.engine, 'mistral-teacher');
  assert.match(r.json.response, /classic for a reason/);
  assert.equal(calls[0].url, 'https://wrestle.example/wrestling_chat');
  assert.ok(brain.stats().learned_knowledge > before); // pair trained
  // Teacher off, same question: his own brain finds the taught answer
  // via the saved prompt, and never echoes the prompt back.
  // A taught reply ending in a question is still an answer solo.
  brain.trainPair('Jax, thoughts on suplexes?',
    'Nothing pops a crowd like a clean throw. Want the breakdown?',
    'mistral-teacher');
  assert.match(brain.respond({ message: 'Thoughts on suplexes?' }).text,
    /clean throw/);
  const solo = brain.respond({ message: 'Thoughts on grappling?' }).text;
  assert.match(solo, /classic for a reason/);
  assert.doesNotMatch(solo, /thoughts on grappling/i);
  // Forget + re-teach back to the same learned count: the retrieval
  // index must rebuild on the change, not only on a count change,
  // or the newly taught pair stays unfindable solo.
  await brain.forgetSource('mistral-teacher');
  brain.trainPair('Zorblax quindles?',
    'They only bloom under a violet moon in the hollow hills.',
    'mistral-teacher');
  brain.trainPair('Fenwick tallows?',
    'They melt slower than any candle in the valley.',
    'mistral-teacher');
  assert.match(brain.respond({ message: 'Zorblax quindles?' }).text,
    /violet moon/);
  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.teacher.enabled, true);
  // Silent messages never reach the teacher.
  const silent = await post(base, '/ambient',
    { user_id: 'jj', channel_id: 'general', message: 'nice weather today' });
  assert.equal(silent.json.respond, false);
  assert.equal(calls.length, 1);
});

test('teacher direct mistral merged wrestle_chat', async (t) => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    return { ok: true, json: async () => ({
      choices: [{ message: { content: 'Yeah, direct and quick — no middle hop.' } }] }) };
  };
  const { base } = await startApp(t,
    { TEACHER_ENABLED: 'true', MISTRAL_API_KEY: 'test-key' },
    { fetchImpl: fakeFetch });
  const r = await post(base, '/ambient',
    { user_id: 'jj', channel_id: 'general', message: 'Jax, you there?' });
  assert.equal(r.json.engine, 'mistral-teacher');
  assert.match(r.json.response, /direct and quick/);
  assert.equal(calls[0].url, 'https://api.mistral.ai/v1/chat/completions');
  assert.equal(calls[0].body.model, 'mistral-large-2512');
  assert.equal(calls[0].body.max_tokens, 250);
  assert.match(calls[0].body.messages[0].content, /How I actually talk/);
  assert.equal(calls[0].body.messages.at(-1).content, 'Jax, you there?');
  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.teacher.mode, 'direct-mistral');
});

test('autonomy researches topics and continues projects', async (t) => {
  const { createAutonomy } = require('../src/autonomy');
  const store = memoryStore(); await store.init();
  const trained = [];
  const autonomy = createAutonomy({ enabled: true, intervalMs: 60000, dailyCap: 4 }, {
    store, brain: {},
    teacher: { ask: async () => 'Drafted the opening scene in the ruins.' },
    trainFromInternet: async (brain, topic) => {
      trained.push(topic);
      return { added: 12, pages_read: 4, sources: [{ domain: 'example.com' }] };
    },
  });
  await autonomy.addTopic('wrestling holds');
  const project = await autonomy.addProject('UGCW chapter', 'Write chapter one',
    ['Draft the opening scene', 'Write the match']);
  const first = await autonomy.runOnce(true);
  assert.equal(first.ran, true);
  assert.deepEqual(trained, ['wrestling holds']);
  assert.match(first.summary, /researched "wrestling holds": \+12/);
  assert.match(first.summary, /finished step "Draft the opening scene"/);
  const state = await autonomy.load();
  assert.equal(state.projects[0].steps[0].status, 'done');
  assert.match(state.projects[0].steps[0].output, /Drafted the opening/);
  assert.equal(state.projects[0].status, 'active');
  const second = await autonomy.runOnce(true);
  assert.match(second.summary, /project complete/);
  assert.equal((await autonomy.load()).projects[0].status, 'done');
  // Not due again without force; daily cap respected.
  assert.equal((await autonomy.runOnce()).ran, false);
  assert.ok(project.id);

  const { base } = await startApp(t);
  const status = await (await fetch(base + '/autonomy')).json();
  assert.equal(status.enabled, true);
  const bad = await post(base, '/autonomy/project', {});
  assert.equal(bad.status, 400);
  const made = await post(base, '/autonomy/project',
    { title: 'Song', goal: 'Pick a style', steps: ['Research styles'] });
  assert.equal(made.status, 200);
  assert.equal(made.json.project.steps.length, 1);
});

test('autonomy first-use traps: mid-run adds survive, empty run burns no slot, failure backs off', async () => {
  const { createAutonomy } = require('../src/autonomy');
  // A topic/project added while a run is researching must not be wiped
  // by that run's final save.
  let release;
  const gate = new Promise((r) => { release = r; });
  const store1 = memoryStore(); await store1.init();
  const a = createAutonomy({ enabled: true, intervalMs: 60000 }, {
    store: store1, brain: {}, teacher: { ask: async () => 'out' },
    trainFromInternet: async () => { await gate; return { added: 1, pages_read: 1, sources: [] }; },
  });
  await a.addTopic('holds');
  const run = a.runOnce(true);
  await new Promise((r) => setTimeout(r, 30));
  await a.addProject('UGCW chapter', 'write it', ['draft']);
  await a.addTopic('promos');
  release();
  await run;
  const s1 = await a.load();
  assert.deepEqual(s1.topics, ['holds', 'promos']);
  assert.equal(s1.projects.length, 1);
  // An empty-queue run must not start the 6h interval: the first topic
  // added afterwards runs on the next tick.
  const store2 = memoryStore(); await store2.init();
  const b = createAutonomy({ enabled: true, intervalMs: 6 * 3600000 }, {
    store: store2, brain: {},
    trainFromInternet: async () => ({ added: 1, pages_read: 1, sources: [] }),
  });
  assert.equal((await b.runOnce()).ran, false);
  await b.addTopic('holds');
  assert.equal((await b.runOnce()).ran, true);
  // A failing research call is logged once and backed off, and the
  // project step still runs instead of retrying every scheduler tick.
  let calls = 0;
  const store3 = memoryStore(); await store3.init();
  const c = createAutonomy({ enabled: true, intervalMs: 6 * 3600000 }, {
    store: store3, brain: {}, teacher: { ask: async () => 'draft' },
    trainFromInternet: async () => { calls += 1; throw new Error('search down'); },
  });
  await c.addTopic('holds');
  await c.addProject('P', 'g', ['draft']);
  const first = await c.runOnce();
  assert.match(first.summary, /research "holds" failed: search down/);
  assert.match(first.summary, /project complete/);
  assert.equal((await c.runOnce()).ran, false);
  assert.equal(calls, 1);
});

test('tool agent plans, gates writes behind approval, runs code in sandbox', async (t) => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { createAgent } = require('../src/agent');
  const store = memoryStore(); await store.init();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jax-agent-'));
  const plans = [
    '{"tool":"web_research","args":{"topic":"wrestling holds"},"reason":"learn first"}',
    '{"tool":"file_write","args":{"path":"notes.js","content":"console.log(6*7)"},"reason":"make script"}',
    '{"tool":"code_run","args":{"path":"notes.js"},"reason":"run it"}',
    '{"tool":"done","args":{"summary":"Researched, wrote and ran the script: 42."}}',
  ];
  const agent = createAgent({ workspace, maxSteps: 8 }, {
    store, brain: {},
    teacher: { ask: async () => plans.shift() },
    trainFromInternet: async () => ({ added: 5, pages_read: 2, sources: [{ domain: 'x.com' }] }),
  });
  const job = await agent.addGoal('research holds and prove it with code');
  let r = await agent.advance(job.id); // research runs free
  assert.equal(r.job.steps.length, 1);
  r = await agent.advance(job.id); // write pauses for approval
  assert.equal(r.waiting_approval, true);
  assert.equal(fs.existsSync(path.join(workspace, 'notes.js')), false);
  await agent.decide(job.id, true);
  assert.equal(fs.readFileSync(path.join(workspace, 'notes.js'), 'utf8'), 'console.log(6*7)');
  r = await agent.advance(job.id); // code_run also gated
  assert.equal(r.waiting_approval, true);
  const after = await agent.decide(job.id, true);
  assert.match(after.steps.at(-1).result, /42/);
  r = await agent.advance(job.id);
  assert.equal(r.job.status, 'done');
  assert.match(r.job.summary, /42/);
  // Sandbox escape is refused.
  await assert.rejects(() => agent.runTool('file_read', { path: '../secret' }), /escapes/);
  // Deny path records and does not execute.
  const job2 = await agent.addGoal('write something');
  plans.push('{"tool":"file_write","args":{"path":"nope.txt","content":"x"}}');
  await agent.advance(job2.id);
  const denied = await agent.decide(job2.id, false);
  assert.match(denied.steps.at(-1).result, /Denied/);
  assert.equal(fs.existsSync(path.join(workspace, 'nope.txt')), false);

  const { base } = await startApp(t);
  const status = await (await fetch(base + '/agent')).json();
  assert.ok(status.tools.includes('code_run'));
  assert.equal((await post(base, '/agent/goal', {})).status, 400);
  assert.equal((await post(base, '/agent/decide', { id: 'nope', approve: true })).status, 404);
});

test('HUD agent buttons are wired at top level, not inside another handler', async () => {
  const fs = require('fs'); const path = require('path');
  const js = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  const html = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'index.html'), 'utf8');
  // Regression: agent wiring was inserted inside the autoTopic handler,
  // so "give him this goal" did nothing until that button was clicked.
  const topicHandler = js.indexOf("$('#autoTopicBtn').onclick");
  const topicEnd = js.indexOf("$('#autoProjectBtn').onclick");
  const agentBtn = js.indexOf("$('#agentGoalBtn').onclick");
  assert.ok(topicHandler > -1 && agentBtn > topicEnd,
    'agentGoalBtn wiring must come after the autonomy handlers close');
  assert.match(html, /app\.js\?v=[0-9a-z]+/);
});

test('HUD controls are category buttons opening holographic popups', async () => {
  const fs = require('fs'); const path = require('path');
  const js = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  const css = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'css', 'hud.css'), 'utf8');
  const html = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(js, /categoryPopups/);
  assert.match(js, /cat-btn/);
  assert.match(js, /holo-backdrop/);
  assert.match(css, /\.holo-popup/);
  assert.match(html, /hud\.css\?v=[0-9a-z]+/);
  assert.match(html, /app\.js\?v=[0-9a-z]+/);
  // Every brain-panel field still exists for the popup to move.
  for (const id of ['aiTrainBtn', 'autoTopicBtn', 'agentGoalBtn', 'aiStatsBtn']) {
    assert.ok(html.includes(`id="${id}"`), id);
    assert.ok(js.includes(`$('#${id}').onclick`), `${id} wired`);
  }
});

test('agent planner gets a long timeout and retries unparseable plans', async (t) => {
  const { createAgent } = require('../src/agent');
  const store = memoryStore(); await store.init();
  const seen = [];
  const replies = ['sure thing, let me think about that...',
    '```json\n{"tool":"done","args":{"summary":"planned ok"}}\n```'];
  const agent = createAgent({ workspace: '/tmp/jax-agent-test', maxSteps: 8 }, {
    store, brain: {},
    teacher: { ask: async (u, m, ctx) => { seen.push(ctx.timeoutMs); return replies.shift(); } },
    trainFromInternet: async () => ({ added: 0, pages_read: 0, sources: [] }),
  });
  const job = await agent.addGoal('anything');
  const r = await agent.advance(job.id);
  assert.equal(r.job.status, 'done');
  assert.equal(r.job.summary, 'planned ok');
  assert.deepEqual(seen, [45000, 45000]);
});

test('agent job runs automatically until approval gate, then resumes', async (t) => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { createAgent } = require('../src/agent');
  const store = memoryStore(); await store.init();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jax-agent-auto-'));
  const plans = [
    '{"tool":"web_research","args":{"topic":"storms"}}',
    '{"tool":"file_write","args":{"path":"summary.txt","content":"done researching"}}',
    '{"tool":"done","args":{"summary":"summary file written"}}',
  ];
  const agent = createAgent({ workspace, maxSteps: 8 }, {
    store, brain: {},
    teacher: { ask: async () => plans.shift() },
    trainFromInternet: async () => ({ added: 3, pages_read: 2, sources: [] }),
  });
  const job = await agent.addGoal('research storms and write a summary file');
  const r = await agent.runJob(job.id);
  assert.equal(r.waiting_approval, true); // auto-ran research, paused at write
  assert.equal(r.job.steps.length, 1);
  await agent.decide(job.id, true);
  const r2 = await agent.runJob(job.id);
  assert.equal(r2.job.status, 'done');
  assert.equal(fs.readFileSync(path.join(workspace, 'summary.txt'), 'utf8'), 'done researching');
});

test('planner calls bypass the chat personality so replies stay JSON', async (t) => {
  const { createTeacher } = require('../src/teacher');
  let sent = null;
  const teacher = createTeacher(
    { enabled: true, mistralApiKey: 'test-key', timeoutMs: 9000 },
    { fetchImpl: async (url, opts) => {
        sent = JSON.parse(opts.body);
        return { ok: true, status: 200,
          json: async () => ({ choices: [{ message: { content: '{"tool":"done","args":{}}' } }] }) };
      } });
  const reply = await teacher.ask('__agent__', 'plan this', { planner: true, timeoutMs: 45000 });
  assert.equal(reply, '{"tool":"done","args":{}}');
  assert.match(sent.messages[0].content, /ONLY one JSON object/);
  assert.doesNotMatch(sent.messages[0].content, /Jax Nova/);
});

test('no planner reply still finishes research-then-write goals', async (t) => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { createAgent } = require('../src/agent');
  const store = memoryStore(); await store.init();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jax-agent-fallback-'));
  const agent = createAgent({ workspace, maxSteps: 8 }, {
    store, brain: {},
    teacher: { ask: async () => 'Yeah, totally, storms are wild lately.' },
    trainFromInternet: async () => ({ added: 5, pages_read: 3, sources: [] }),
  });
  const job = await agent.addGoal('research extreme weather and write a summary file');
  const r = await agent.runJob(job.id);
  assert.equal(r.waiting_approval, true);
  assert.equal(r.job.pending.tool, 'file_write');
  await agent.decide(job.id, true);
  const r2 = await agent.runJob(job.id);
  assert.equal(r2.job.status, 'done');
  assert.match(fs.readFileSync(path.join(workspace, 'summary.txt'), 'utf8'), /extreme weather/);
});

test('agent workspace files are listed and downloadable via endpoint', async (t) => {
  const { server, base } = await startApp(t);
  const fs = require('fs'); const path = require('path');
  // Write through the agent tool path the goal flow uses.
  const goal = await post(base, '/agent/goal', { goal: 'write a summary file about storms' });
  assert.equal(goal.status, 200);
  const missing = await fetch(`${base}/agent/file?path=nope.txt`);
  assert.equal(missing.status, 404);
  const escape = await fetch(`${base}/agent/file?path=${encodeURIComponent('../server.js')}`);
  assert.equal(escape.status, 400);
});

test('summary file contains research findings, not just a log line', async (t) => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { createAgent } = require('../src/agent');
  const store = memoryStore(); await store.init();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jax-agent-summary-'));
  const agent = createAgent({ workspace, maxSteps: 8 }, {
    store, brain: {},
    teacher: { ask: async () => 'storms are wild' },
    trainFromInternet: async () => ({ added: 38, pages_read: 4,
      sources: [{ domain: 'wmo.int' }],
      findings: ['2024 was the hottest year on record according to WMO.',
        'Hurricane Milton made landfall in Florida in October 2024.'] }),
  });
  const job = await agent.addGoal('research extreme weather and write a summary file');
  await agent.runJob(job.id);
  await agent.decide(job.id, true);
  await agent.runJob(job.id);
  const file = fs.readFileSync(path.join(workspace, 'summary.txt'), 'utf8');
  assert.match(file, /hottest year on record/);
  assert.match(file, /Hurricane Milton/);
  assert.doesNotMatch(file, /web_research \\{/);
});

test('planner gets a real token budget and approval shows a preview', async (t) => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { createAgent } = require('../src/agent');
  const { createTeacher } = require('../src/teacher');
  // Teacher plumbing: planner maxTokens reaches the Mistral body;
  // chat replies keep the 250-token default.
  let sent = null;
  const teacher = createTeacher(
    { enabled: true, mistralApiKey: 'test-key', timeoutMs: 9000 },
    { fetchImpl: async (url, opts) => { sent = JSON.parse(opts.body);
        return { ok: true, status: 200, json: async () =>
          ({ choices: [{ message: { content: '{"tool":"done","args":{}}' } }] }) }; } });
  await teacher.ask('__agent__', 'plan', { planner: true, maxTokens: 2000 });
  assert.equal(sent.max_tokens, 2000);
  await teacher.ask('jj', 'hi', {});
  assert.equal(sent.max_tokens, 250);
  // Agent asks for that budget, and status exposes what JJ approves
  // plus the newest file for view/download (not hard-coded summary.txt).
  const store = memoryStore(); await store.init();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jax-agent-preview-'));
  fs.writeFileSync(path.join(workspace, 'summary.txt'), 'old');
  const seen = [];
  const agent = createAgent({ workspace, maxSteps: 8 }, {
    store, brain: {},
    teacher: { ask: async (u, m, ctx) => { seen.push(ctx.maxTokens);
      return '{"tool":"file_write","args":{"path":"weather.txt","content":"Milton made landfall."},"reason":"write findings"}'; } },
    trainFromInternet: async () => ({ added: 0, pages_read: 0, sources: [] }),
  });
  const job = await agent.addGoal('write weather.txt');
  await agent.runJob(job.id);
  assert.deepEqual(seen, [2000]);
  const st = await agent.status();
  assert.equal(st.jobs[0].pending.path, 'weather.txt');
  assert.match(st.jobs[0].pending.preview, /Milton/);
  await agent.decide(job.id, true);
  const st2 = await agent.status();
  assert.equal(st2.latest_file, 'weather.txt');
  assert.equal(st2.files[0], 'weather.txt');
});

test('goal added mid-planning survives; duplicate runJob does not double-plan', async (t) => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { createAgent } = require('../src/agent');
  const store = memoryStore(); await store.init();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jax-agent-race-'));
  let release; let asks = 0;
  const gate = new Promise((r) => { release = r; });
  const agent = createAgent({ workspace, maxSteps: 8 }, {
    store, brain: {},
    teacher: { ask: async () => { asks++; await gate;
      return '{"tool":"done","args":{"summary":"finished"}}'; } },
    trainFromInternet: async () => ({ added: 0, pages_read: 0, sources: [] }),
  });
  const first = await agent.addGoal('first goal');
  const run = agent.runJob(first.id);
  const dup = await agent.runJob(first.id);
  assert.equal(dup.reason, 'already running');
  // Added while the planner is still thinking: the first job's save
  // must not erase it.
  const second = await agent.addGoal('second goal');
  release();
  await run;
  const st = await agent.status();
  assert.equal(asks, 1);
  assert.deepEqual(st.jobs.map((j) => j.id).sort(), [first.id, second.id].sort());
  assert.equal(st.jobs.find((j) => j.id === first.id).status, 'done');
  assert.equal(st.jobs.find((j) => j.id === second.id).status, 'active');
});

test('HUD orb defaults to humanoid form, orb styles still selectable', async () => {
  const fs = require('fs'); const path = require('path');
  const reactor = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'reactor.js'), 'utf8');
  const html = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(reactor, /drawHumanoid/);
  assert.match(reactor, /this\.style = 'humanoid'/);
  assert.match(html, /value="humanoid" selected/);
  assert.match(html, /value="torus"/);
  // Scanline must composite offscreen: source-atop on the main canvas
  // clips to bloom/housing too and paints a band across the HUD.
  assert.match(reactor, /humanoidCanvas/);
  assert.doesNotMatch(reactor, /^\s*ctx\.globalCompositeOperation = 'source-atop'/m);
});

test('newest file can be nested; viewing it survives auto-refresh', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { createAgent } = require('../src/agent');
  const store = memoryStore(); await store.init();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jax-agent-nested-'));
  fs.writeFileSync(path.join(workspace, 'summary.txt'), 'old');
  const agent = createAgent({ workspace, maxSteps: 8 }, {
    store, brain: {},
    teacher: { ask: async () => '{"tool":"file_write","args":{"path":"reports/weather.txt","content":"fresh findings"},"reason":"write"}' },
    trainFromInternet: async () => ({ added: 0, pages_read: 0, sources: [] }),
  });
  const job = await agent.addGoal('write reports/weather.txt');
  await agent.runJob(job.id);
  await agent.decide(job.id, true);
  const st = await agent.status();
  assert.equal(st.latest_file, 'reports/weather.txt');
  assert.equal(agent.readFile(st.latest_file), 'fresh findings');
  // HUD: the 5s refresh used to overwrite the opened file (and reset
  // scroll mid-approval-preview). The guard must stay wired.
  const app = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.match(app, /agentViewingFile = true/);
  assert.match(app, /if \(agentViewingFile\) return;/);
  assert.match(app, /box\.scrollTop = scroll/);
});

test('research summarizes each page then combines summaries in own words', async (t) => {
  const { trainFromInternet } = require('../src/research');
  const brain = createBrain({ file: null }); await brain.init();
  const calls = [];
  const pages = {
    'https://a.example/storms': '<p>Hurricane Milton struck Florida in October 2024 with destructive storm surge flooding coastal towns badly.</p><p>Milton reached category five strength over the Gulf before landfall near Sarasota Florida.</p>',
    'https://b.example/heat': '<p>Global temperatures in 2024 set a new record according to climate agencies monitoring extreme weather worldwide.</p><p>Heatwaves across Europe and Asia broke records during the summer of 2024 repeatedly.</p>',
  };
  const fetchImpl = async (url) => {
    if (String(url).includes('duckduckgo') || String(url).includes('bing')) {
      return { ok: true, text: async () =>
        '<a class="result__a" href="https://a.example/storms">Storms</a>' +
        '<a class="result__a" href="https://b.example/heat">Heat</a>' };
    }
    return { ok: true, text: async () => pages[url] || '' };
  };
  let inFlight = 0, maxInFlight = 0;
  const summarize = async (instruction, text) => {
    calls.push(instruction);
    if (!instruction.startsWith('Combine')) {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 30));
      inFlight--;
    }
    if (instruction.startsWith('Combine')) return 'Combined own-words summary of storms and record heat.';
    return `Own-words page summary: ${text.slice(0, 30)}...`;
  };
  const r = await trainFromInternet(brain, 'extreme weather 2024',
    { fetchImpl, summarize, pages: 4 });
  assert.ok(r.page_summaries.length >= 1, 'per-page summaries made');
  assert.equal(r.summary, 'Combined own-words summary of storms and record heat.');
  assert.ok(calls.some((c) => c.startsWith('Summarize this page')));
  assert.ok(calls.some((c) => c.startsWith('Combine these page summaries')));
  assert.ok(maxInFlight > 1, 'page summaries run together, not stacked end to end');
  // "Instead of pulling lines": raw page sentences must not train
  // underneath the summary — only the own-words summary is learned,
  // and no pulled lines surface as findings.
  assert.deepEqual(r.findings, []);
  assert.equal(r.added, 1, 'only the combined summary sentence trained');
  assert.equal(brain.stats().learned_knowledge, 1);
});

test('emotion button wired at top level, not inside voice enroll', () => {
  const app = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  const enroll = app.indexOf("$('#voiceEnrollBtn').onclick");
  const emotion = app.indexOf("$('#emotionBtn').onclick");
  const enrollClose = app.indexOf('\n};', enroll);
  assert.ok(enrollClose > enroll && enrollClose < emotion,
    'voice enroll handler closes before emotion wiring');
});

test('admin password gates brain/memory/training changes, chat stays open', async (t) => {
  const { base } = await startApp(t, { ADMIN_PASSWORD: 's3cret-admin' });
  const post = (route, body, headers = {}) => fetch(base + route, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body) });
  // gated without / with wrong password
  for (const [route, body] of [
    ['/train', { text: 'Jax learns this.' }],
    ['/train/internet', { query: 'storms' }],
    ['/default_personality', { user_id: 'jj', system_prompt: 'x' }],
    ['/character', { user_id: 'jj', name: 'Rex' }],
    ['/brain/forget_source', { source: 'internet:google' }],
    ['/personality_profile', { user_id: 'jj', name: 'Rex' }],
    ['/autonomy/topic', { topic: 'storms' }],
    ['/dataset/fetch_rows', { name: 'x', rows: 1 }],
  ]) {
    assert.equal((await post(route, body)).status, 403, route);
    assert.equal((await post(route, body, { 'x-admin-password': 'wrong' })).status, 403, route);
  }
  // persona reads (list/read/export) are admin-gated too — they carry
  // journal evidence quotes; persona chat loads server-side, unaffected
  for (const route of ['/personality_profiles?user_id=jj',
    '/personality_profile?user_id=jj&person_name=Rex',
    '/personality_profile/export?user_id=jj&person_name=Rex']) {
    assert.equal((await fetch(base + route)).status, 403, route);
    assert.equal((await fetch(base + route,
      { headers: { 'x-admin-password': 'wrong' } })).status, 403, route);
  }
  const listOk = await fetch(base + '/personality_profiles?user_id=jj',
    { headers: { 'x-admin-password': 's3cret-admin' } });
  assert.equal(listOk.status, 200);
  assert.equal((await fetch(base + '/memory?user_id=jj', { method: 'DELETE' })).status, 403);
  assert.equal((await fetch(base + '/brain', { method: 'DELETE' })).status, 403);
  // correct password passes the gate (train works)
  const ok = await post('/train', { text: 'The arena lights are bright tonight.' },
    { 'x-admin-password': 's3cret-admin' });
  assert.equal(ok.status, 200);
  // open as before: chat, image gen, research tools
  assert.equal((await post('/chat', { user_id: 'jj', message: 'hello' })).status, 200);
  assert.equal((await post('/generate_image', { prompt: 'a wrestler in an arena' })).status, 200);
  assert.equal((await post('/agent/goal', { goal: 'research storms and write a summary file' })).status, 200);
  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.admin_password_configured, true);
  // The standalone personality page must prompt for the admin password
  // and retry, like the HUD does — otherwise building a persona there
  // dead-ends at 403 once the gate is armed.
  const page = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'public', 'personality.html'), 'utf8');
  assert.match(page, /x-admin-password/);
  assert.match(page, /admin_password_required/);
  assert.match(page, /sessionStorage\.setItem\('jax\.admin'/);
});

test('image database references: HUD checkbox, use_database alias, prompt token', async (t) => {
  const { base } = await startApp(t, {});
  const html = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /id="aiUseDataset"/);
  assert.match(html, /use image database references/);
  const gen = async (body) => (await fetch(base + '/generate_image', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'king in a cave', width: 256, height: 256, ...body }),
  })).json();
  // Nothing fetched in test env: requested-but-empty must say so, not silently no-op.
  assert.match((await gen({ use_dataset: true })).dataset_reference, /none fetched/);
  assert.match((await gen({ use_database: true })).dataset_reference, /none fetched/);
  assert.match((await gen({ prompt: 'king in a cave use_database' })).dataset_reference, /none fetched/);
  assert.equal((await gen({})).dataset_reference, 'not requested');
});

test('brain audit, drift guard, research report, document understanding', async (t) => {
  const { base, brain } = await startApp(t, { ADMIN_PASSWORD: 'adm1n' });
  const post = (route, body, headers = {}) => fetch(base + route, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body) });
  const adm = { 'x-admin-password': 'adm1n' };
  await post('/train', { text: 'The arena holds 5000 fans on a big night. *smiles* As an AI I love wrestling deeply.' }, adm);
  const audit = await (await fetch(base + '/brain/audit')).json();
  assert.ok(audit.total >= 1);
  assert.ok(audit.drift.flagged_count >= 1, 'drift markers flagged');
  assert.ok(audit.drift.score < 100);
  // forget flagged needs admin
  assert.equal((await post('/brain/audit/forget', { texts: audit.drift.flagged })).status, 403);
  const forgot = await (await post('/brain/audit/forget', { texts: audit.drift.flagged }, adm)).json();
  assert.ok(forgot.removed >= 1);
  // forgetting duplicates keeps the original entry
  brain.trainPair('who holds the belt?', 'Nova holds the belt after the big Toronto main event.');
  brain.trainPair('belt holder?', 'Nova holds the belt after the big Toronto main event.');
  const audit2 = await (await fetch(base + '/brain/audit')).json();
  assert.ok(audit2.duplicates.some((x) => x.includes('Nova holds the belt')));
  const deduped = await (await post('/brain/audit/forget', { duplicates: audit2.duplicates }, adm)).json();
  assert.ok(deduped.removed >= 1);
  const audit3 = await (await fetch(base + '/brain/audit')).json();
  assert.ok(!audit3.duplicates.some((x) => x.includes('Nova holds the belt')), 'duplicate gone');
  assert.ok(brain.learnedEntries().some((e) => e.text.includes('Nova holds the belt')), 'original kept');
  // document understanding gated, summarizes, trains only on request
  const doc = { text: 'Jax Nova is a wrestler. He won the title in Toronto in 2024. Fans chant his name every night in the arena.' };
  assert.equal((await post('/document/understand', doc)).status, 403);
  const understood = await (await post('/document/understand', { ...doc, train: true }, adm)).json();
  assert.ok(understood.summary.length > 10);
  assert.ok(understood.trained);
  // research report shape (network may fail in sandbox: still returns report)
  const report = await (await post('/research/report', { topic: 'extreme weather' })).json();
  assert.ok(report.report.includes('# extreme weather'));
  assert.ok(Array.isArray(report.sources));
  // HUD controls exist
  const html = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'index.html'), 'utf8');
  for (const id of ['aiAuditBtn', 'aiReportBtn', 'aiDocBtn']) assert.match(html, new RegExp(id));
});

test('deep psychological profiling: evidence, voice, eras, compiler, validation', async (t) => {
  const { base } = await startApp(t, {});
  const doc = 'Marcus journal 2019. I believe loyalty matters more than gold. ' +
    'I love the ring and I fear losing my brother. My mother worries every night. ' +
    'In 2024 I want to win the title clean. Yeah, I hate cheaters. ' +
    '"We do it the hard way or not at all, that is the rule." I am a stubborn person.';
  const res = await fetch(base + '/personality_profile', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: 'jj', person_name: 'Marcus', document: doc, source_type: 'diary' }) });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  assert.ok(data.profile.evidence.length >= 3, 'evidence extracted');
  assert.ok(data.profile.evidence.every(e => e.quote && e.confidence > 0), 'every claim quoted');
  assert.ok(data.profile.voice.style, 'voice fingerprint');
  assert.ok(data.profile.eras.length >= 1, 'eras');
  assert.ok(data.profile.relationships_map.some(r => r.role === 'mother'), 'relationship map');
  assert.match(data.system_prompt, /Core beliefs/);
  assert.match(data.system_prompt, /Knowledge boundary/);
  assert.match(data.system_prompt, /hard way/);
  const quiz = await (await fetch(base + '/personality_profile/validate', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: 'jj', person_name: 'Marcus' }) })).json();
  assert.ok(quiz.quiz.length >= 1);
  const scored = await (await fetch(base + '/personality_profile/validate', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: 'jj', person_name: 'Marcus',
      answers: quiz.quiz.map(q => ({ ...q, answer: q.expected_claim })) }) })).json();
  assert.equal(scored.score, 100);
});

test('profiler refinements: big five, merge, export, correct, cross-check', async (t) => {
  const { base } = await startApp(t, {});
  const post = (route, body) => fetch(base + route, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const doc = 'Marcus diary. I believe loyalty matters. I love the ring. I fear losing. ' +
    'My mother worries. I train with discipline every day, careful and planned.';
  const created = await (await post('/personality_profile',
    { user_id: 'jj', person_name: 'Marcus', document: doc, source_type: 'diary' })).json();
  assert.ok(created.profile.big_five.agreeableness.score > 0);
  assert.ok(created.profile.decision_style);
  assert.ok(created.profile.blind_spots.unmentioned_topics.length >= 1);
  assert.match(created.system_prompt, /Blind spots/);
  const merged = await (await post('/personality_profile/merge',
    { user_id: 'jj', person_name: 'Marcus', document: 'I believe loyalty matters. I want the title.',
      source_type: 'letter' })).json();
  assert.ok(merged.profile.versions.length >= 1);
  assert.ok(merged.profile.evidence.some(e => (e.mentions || 1) > 1), 'repeat claim confidence merged');
  const exported = await (await fetch(base +
    '/personality_profile/export?user_id=jj&person_name=Marcus')).json();
  assert.match(exported.system_prompt, /You are Marcus/);
  const corrected = await (await post('/personality_profile/correct',
    { user_id: 'jj', person_name: 'Marcus', correction: 'never swears in front of mother' })).json();
  assert.match(corrected.system_prompt, /never swears/);
  await post('/personality_profile', { user_id: 'jj', person_name: 'Rival',
    document: 'Rival. I believe loyalty matters. I love the ring.', source_type: 'letter' });
  const cross = await (await post('/personality_profile/cross_check',
    { user_id: 'jj', person_a: 'Marcus', person_b: 'Rival' })).json();
  assert.ok(Array.isArray(cross.shared_claims));
});

test('profiler saves under full-name folder linked in Mongo record', async (t) => {
  const { base } = await startApp(t, {});
  const res = await fetch(base + '/personality_profile', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: 'jj', person_name: 'Marcus Vale',
      document: 'Marcus Vale. I believe loyalty matters. I love the ring.', source_type: 'diary' }) });
  const data = await res.json();
  assert.equal(data.folder, 'Marcus Vale');
  assert.equal(data.folder_path, 'profiles/Marcus Vale');
  const list = await (await fetch(base + '/personality_profiles?user_id=jj')).json();
  assert.equal(list.profiles[0].folder, 'Marcus Vale');
});

test('stt failure surfaces ElevenLabs detail and retries transient 502', async (t) => {
  const { createElevenLabs } = require('../src/elevenlabs');
  let calls = 0;
  const eleven = createElevenLabs({ key: 'k' }, { fetchImpl: async () => {
    calls++;
    return calls === 1
      ? { ok: false, status: 502, text: async () => 'upstream' }
      : { ok: true, status: 200, json: async () => ({ text: 'hello jax' }) };
  } });
  assert.equal(await eleven.stt(Buffer.alloc(2000), 'speech.webm', 'audio/webm'), 'hello jax');
  assert.equal(calls, 2);
  const app = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.match(app, /detail\.error/);
});

test('own face finder locates skin-tone face without FaceDetector', async () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'public', 'js', 'emotion.js'), 'utf8')
    .replace('export async function', 'async function')
    .replace('export function', 'function');
  const findFaceBox = new Function(src + '; return findFaceBox;')();
  const w = 320, h = 240, data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i += 4) { data[i]=30; data[i+1]=40; data[i+2]=70; data[i+3]=255; }
  for (let y = 40; y < 190; y++) for (let x = 110; x < 215; x++) {
    const i = (y*w+x)*4; data[i]=205; data[i+1]=150; data[i+2]=115; }
  const box = findFaceBox(data, w, h);
  assert.ok(box && box.width > 50 && box.height > 80, JSON.stringify(box));
  const empty = new Uint8ClampedArray(w*h*4);
  assert.equal(findFaceBox(empty, w, h), null);
});

test('no window.prompt anywhere (Electron unsupported), HUD modal used', async () => {
  const fs = require('fs'); const path = require('path');
  for (const f of ['public/js/app.js', 'public/personality.html']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.ok(!/window\.prompt|[^a-zA-Z]prompt\(/.test(src), f);
    assert.match(src, /hudPrompt/);
  }
});

test('tts/voices error handlers do not reference stt-only vars; personality modal styled', async () => {
  const fs = require('fs'); const path = require('path');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  // type/buf only exist in the /api/stt handler; using them in the tts or
  // voices catch blocks throws ReferenceError and masks the real
  // ElevenLabs error behind a failsafe 500.
  assert.equal((server.match(/console\.warn\(`\[stt\]/g) || []).length, 1);
  assert.match(server, /console\.warn\(`\[tts\] /);
  assert.match(server, /console\.warn\(`\[tts voices\] /);
  const personality = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'personality.html'), 'utf8');
  assert.match(personality, /\.holo-backdrop \{/);
  assert.match(personality, /\.holo-popup \{/);
});

test('qwen hosted API mode uses key, model and base URL', async () => {
  const { createQwenEngine } = require('../src/qwen');
  let seen;
  const engine = createQwenEngine(
    { enabled: true, apiKey: 'sk-test', apiModel: 'qwen-max',
      apiUrl: 'https://example.test/v1/', maxTokens: 50 },
    { fetchImpl: async (url, opts) => { seen = { url, opts };
      return { ok: true, json: async () => ({ choices: [{ message: { content: 'api reply' } }] }) }; } });
  await engine.init();
  assert.equal(engine.status().mode, 'api');
  assert.equal(engine.status().ready, true);
  assert.equal(await engine.generate({ system: 's', message: 'hi' }), 'api reply');
  assert.equal(seen.url, 'https://example.test/v1/chat/completions');
  assert.equal(seen.opts.headers.authorization, 'Bearer sk-test');
  assert.equal(JSON.parse(seen.opts.body).model, 'qwen-max');
});

test('qwen image engine generates via API and guards minors', async (t) => {
  const { createQwenImageEngine } = require('../src/qwen-image');
  let seen;
  const engine = createQwenImageEngine(
    { enabled: true, apiKey: 'sk-test', apiUrl: 'https://example.test/v1' },
    { fetchImpl: async (url, opts) => { seen = { url, opts };
      return { ok: true, json: async () => ({ data: [{ b64_json:
        Buffer.from('pngbytes').toString('base64') }] }) }; } });
  const shot = await engine.generate({ prompt: 'wrestler in arena', width: 1024, height: 1024 });
  assert.equal(shot.engine, 'qwen-image');
  assert.equal(seen.url, 'https://example.test/v1/images/generations');
  // Default model must be a versioned ID the compatible-mode image
  // API accepts; plain 'qwen-image' is rejected there.
  assert.equal(JSON.parse(seen.opts.body).model, 'qwen-image-3.5');
  await assert.rejects(() => engine.generate({ prompt: 'a child' }),
    (e) => e.code === 'ADULTS_ONLY');
  // server falls back to own renderer when the API errors
  // Env key + injected fetch: the app's own Qwen-Image engine is
  // really in the path (passing an engine object as env never was).
  const { base } = await startApp(t, { QWEN_API_KEY: 'sk-test' },
    { fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'bad key' }) });
  const res = await fetch(base + '/generate_image', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'muscular wrestler in the arena' }) });
  const data = await res.json();
  assert.equal(data.engine, 'jax-nova-renderer');
  // Fallback must say why Qwen-Image did not answer, not hide it.
  assert.match(data.qwen_image_error, /401/);
  // JPEG reference from the HUD reaches Qwen with its real mime type.
  let seenRef;
  const refEngine = createQwenImageEngine(
    { enabled: true, apiKey: 'sk-test' },
    { fetchImpl: async (url, opts) => { seenRef = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ data: [{ b64_json: 'AAAA' }] }) }; } });
  await refEngine.generate({ prompt: 'wrestler', seed: -5,
    referencePng: Buffer.from('jpg'), referenceMime: 'image/jpeg' });
  assert.match(seenRef.image, /^data:image\/jpeg;base64,/);
  assert.equal(seenRef.seed, 0);
  // Config: image URL override separate from chat, valid default model.
  const { loadConfig } = require('../src/config');
  const cfg = loadConfig({ QWEN_API_KEY: 'k',
    QWEN_IMAGE_API_URL: 'https://ws.example/compatible-mode/v1' });
  assert.equal(cfg.qwenImage.apiUrl, 'https://ws.example/compatible-mode/v1');
  assert.equal(cfg.qwenImage.model, 'qwen-image-3.5');
});

test('nsfw image requests skip filtered hosted API, use own renderer', async (t) => {
  let apiCalled = false;
  const { base } = await startApp(t, { QWEN_API_KEY: 'sk-test' },
    { fetchImpl: async () => { apiCalled = true;
      return { ok: true, json: async () => ({ data: [{ b64_json: 'AAAA' }] }) }; } });
  const post = (body) => fetch(base + '/generate_image', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const nsfw = await (await post({ prompt: 'adult nude wrestler portrait', nsfw: true })).json();
  assert.equal(nsfw.engine, 'jax-nova-renderer');
  assert.equal(apiCalled, false);
  const minor = await post({ prompt: 'nude child', nsfw: true });
  assert.equal(minor.status, 403);
  assert.equal(apiCalled, false);
  // And a normal prompt really does reach the hosted engine.
  const normal = await (await post({ prompt: 'muscular wrestler in the arena' })).json();
  assert.equal(normal.engine, 'qwen-image');
  assert.equal(apiCalled, true);
});

test('qwen image falls back to native DashScope route on 404', async (t) => {
  const { createQwenImageEngine } = require('../src/qwen-image');
  const urls = [];
  const engine = createQwenImageEngine(
    { enabled: true, apiKey: 'sk-test', apiUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
    { fetchImpl: async (url) => { urls.push(url);
      if (url.includes('/images/generations')) return { ok: false, status: 404, text: async () => 'not found' };
      if (url.includes('multimodal-generation')) return { ok: true, json: async () => ({
        output: { choices: [{ message: { content: [{ image: 'https://cdn.test/out.png' }] } }] } }) };
      return { ok: true, arrayBuffer: async () => Buffer.from('nativepng') }; } });
  const shot = await engine.generate({ prompt: 'wrestler', width: 1024, height: 1024 });
  assert.equal(shot.png.toString(), 'nativepng');
  assert.ok(urls[1].includes('/api/v1/services/aigc/multimodal-generation/generation'));
});

test('qwen image tries the other region host when a key is rejected', async (t) => {
  const { createQwenImageEngine } = require('../src/qwen-image');
  const tried = [];
  const engine = createQwenImageEngine(
    { enabled: true, apiKey: 'sk-intl', apiUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
    { fetchImpl: async (url) => { tried.push(url);
      if (url.includes('dashscope-intl') && url.includes('/images/generations'))
        return { ok: true, json: async () => ({ data: [{ b64_json:
          Buffer.from('intlimg').toString('base64') }] }) };
      if (url.includes('multimodal-generation'))
        return { ok: false, status: 401, text: async () => 'InvalidApiKey' };
      return { ok: false, status: 404, text: async () => 'nf' }; } });
  const shot = await engine.generate({ prompt: 'wrestler', width: 512, height: 512 });
  assert.equal(shot.png.toString(), 'intlimg');
  assert.ok(tried.some((u) => u.includes('dashscope-intl')));
});

test('qwen video: submit with reference, poll to success, guards', async (t) => {
  const { createQwenVideoEngine } = require('../src/qwen-video');
  const calls = [];
  const fakeFetch = async (url, opts) => { calls.push({ url, opts });
    if (url.includes('video-synthesis')) return { ok: true, json: async () => ({
      output: { task_id: 'task-1', task_status: 'PENDING' } }) };
    return { ok: true, json: async () => ({ output: { task_status: 'SUCCEEDED',
      video_url: 'https://cdn.test/v.mp4' } }) }; };
  const engine = createQwenVideoEngine(
    { enabled: true, apiKey: 'sk-test', apiUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
    { fetchImpl: fakeFetch });
  const task = await engine.submit({ prompt: 'wrestler raises his belt',
    referencePng: Buffer.from('frame'), referenceMime: 'image/jpeg' });
  assert.equal(task.task_id, 'task-1');
  const submitBody = JSON.parse(calls[0].opts.body);
  assert.equal(submitBody.model, 'wan2.6-i2v-flash');
  assert.match(submitBody.input.img_url, /^data:image\/jpeg;base64,/);
  assert.equal(calls[0].opts.headers['x-dashscope-async'], 'enable');
  const done = await engine.poll('task-1');
  assert.equal(done.video_url, 'https://cdn.test/v.mp4');
  await assert.rejects(() => engine.submit({ prompt: 'child dancing' }),
    (e) => e.code === 'ADULTS_ONLY');
  await assert.rejects(() => engine.submit({ prompt: 'nude adult dancing' }),
    (e) => e.code === 'NSFW_HOSTED');
  // server endpoints
  const { base } = await startApp(t, { QWEN_API_KEY: 'sk-test' }, { fetchImpl: fakeFetch });
  const res = await fetch(base + '/generate_video', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'arena entrance walk' }) });
  assert.equal(res.status, 202);
  const st = await (await fetch(base + '/video_status?task_id=task-1')).json();
  assert.equal(st.status, 'SUCCEEDED');
  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.qwen_video.model, 'wan2.6-i2v-flash');
});

test('multi reference: video r2v media array, image array', async (t) => {
  const { createQwenVideoEngine } = require('../src/qwen-video');
  let videoBody;
  const vEngine = createQwenVideoEngine({ enabled: true, apiKey: 'sk' },
    { fetchImpl: async (url, opts) => { if (opts) videoBody = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ output: { task_id: 't9', task_status: 'PENDING' } }) }; } });
  await vEngine.submit({ prompt: 'two wrestlers face off', references: [
    { png: Buffer.from('a'), mime: 'image/jpeg' }, { png: Buffer.from('b'), mime: 'image/png' }] });
  assert.equal(videoBody.model, 'wan2.7-r2v');
  assert.equal(videoBody.input.media.length, 2);
  assert.equal(videoBody.input.media[0].type, 'reference_image');
  const { createQwenImageEngine } = require('../src/qwen-image');
  let imgBody;
  const iEngine = createQwenImageEngine({ enabled: true, apiKey: 'sk' },
    { fetchImpl: async (url, opts) => { imgBody = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ data: [{ b64_json: 'AAAA' }] }) }; } });
  await iEngine.generate({ prompt: 'blend them', references: [
    { png: Buffer.from('a'), mime: 'image/png' }, { png: Buffer.from('b'), mime: 'image/jpeg' }] });
  assert.equal(imgBody.image.length, 2);
  assert.match(imgBody.image[1], /^data:image\/jpeg;base64,/);
});
