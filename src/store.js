'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Memory store. Same scopes as Wrestle-ai — chat, battle and UGCW histories
 * are kept apart per user, plus character facts, ring positioning, saved
 * personas (personality profiles) and learned chat personality.
 *
 * Default: one JSON file with atomic writes. With MONGODB_URI /
 * MONGO_URL set, memory lives in MongoDB at the same paths Wrestle-ai
 * uses (db wrestling_bot, per-user memory_r_<id>_chats/_facts folders)
 * so both AIs read and write the same memory.
 */

const SCOPES = { CHAT: 'chat', BATTLE: 'battle', UGCW: 'ugcw' };
const personaScope = (name) => `persona:${String(name).trim().toLowerCase()}`;
const personKey = (name) => String(name || '').trim().toLowerCase();

function emptyUser() {
  return {
    scopes: {},        // scope -> { messages: [{role, content, at}], facts: '', positioning: null }
    profiles: {},      // personKey -> { person_name, profile, memories, system_prompt, consent, revisions: [] }
    chatPersonality: {}, // learned key_info for /wrestling_chat
    characters: {},    // personKey -> saved character reference (image gen)
    defaultPersonality: '', // saved system prompt used when a chat sends none
    mood: null,         // {value,label,updated} persistent mood
  };
}
function scopeOf(user, scope) {
  if (!user.scopes[scope]) user.scopes[scope] = { messages: [], facts: '', positioning: null };
  return user.scopes[scope];
}

/** Shared behaviour on top of getUser/saveUser, so both backends match. */
function withBehaviour(backend) {
  async function mutate(userId, fn) {
    const user = (await backend.getUser(userId)) || emptyUser();
    const result = fn(user);
    await backend.saveUser(userId, user);
    return result;
  }
  async function read(userId, fn, fallback) {
    const user = await backend.getUser(userId);
    return user ? fn(user) : fallback;
  }

  return {
    backend: backend.name,
    init: () => backend.init(),

    async storeMessage(userId, content, role, scope = SCOPES.CHAT) {
      return mutate(userId, (user) => {
        const s = scopeOf(user, scope);
        s.messages.push({ role, content: String(content), at: new Date().toISOString() });
        // Keep the file/document bounded; the model only ever sees the tail.
        if (s.messages.length > 500) s.messages = s.messages.slice(-500);
      });
    },
    async getLastMessages(userId, limit = 10, scope = SCOPES.CHAT) {
      return read(userId, (user) => {
        const msgs = scopeOf(user, scope).messages;
        return msgs.slice(-Math.max(1, Math.min(100, limit)))
          .map(({ role, content }) => ({ role, content }));
      }, []);
    },
    async getMemoryEntries(userId, scope = SCOPES.CHAT) {
      return read(userId, (user) =>
        scopeOf(user, scope).messages.map((m) => `[${m.role}] ${m.content}`), []);
    },
    async getFacts(userId, scope = SCOPES.CHAT) {
      return read(userId, (user) => scopeOf(user, scope).facts || '', '');
    },
    async updateFacts(userId, facts, scope = SCOPES.CHAT) {
      return mutate(userId, (user) => { scopeOf(user, scope).facts = String(facts).slice(-20000); });
    },
    async getPositioning(userId, scope) {
      return read(userId, (user) => scopeOf(user, scope).positioning, null);
    },
    async setPositioning(userId, positioning, scope) {
      return mutate(userId, (user) => { scopeOf(user, scope).positioning = positioning; });
    },
    async clearScope(userId, scope) {
      return mutate(userId, (user) => { delete user.scopes[scope]; return true; });
    },
    async clearUser(userId) {
      return backend.deleteUser(userId);
    },
    async getUserSummary(userId) {
      return read(userId, (user) => ({
        user_id: userId,
        scopes: Object.fromEntries(Object.entries(user.scopes).map(([name, s]) => [name, {
          messages: s.messages.length,
          facts: s.facts || '',
          positioning: s.positioning,
          recent: s.messages.slice(-10),
        }])),
        profiles: Object.values(user.profiles).map((p) => p.person_name),
        chat_personality: user.chatPersonality || {},
      }), null);
    },

    // ---- default personality (saved system prompt) ----
    async saveDefaultPersonality(userId, systemPrompt) {
      return mutate(userId, (user) => {
        user.defaultPersonality = String(systemPrompt || '').slice(0, 8000);
        return user.defaultPersonality;
      });
    },
    async getDefaultPersonality(userId) {
      return read(userId, (user) => user.defaultPersonality || '', '');
    },

    async saveMood(userId, mood) {
      return mutate(userId, (user) => { user.mood = mood; return mood; });
    },
    async getMood(userId) {
      return read(userId, (user) => user.mood || null, null);
    },

    // ---- character references (consistent image generation) ----
    async saveCharacter(userId, name, character) {
      return mutate(userId, (user) => {
        if (!user.characters) user.characters = {};
        const saved = { ...character, name, updated_at: new Date().toISOString() };
        user.characters[personKey(name)] = saved;
        return saved;
      });
    },
    async getCharacter(userId, name) {
      return read(userId, (user) => (user.characters || {})[personKey(name)] || null, null);
    },
    async listCharacters(userId) {
      return read(userId, (user) => Object.values(user.characters || {}), []);
    },
    async deleteCharacter(userId, name) {
      return mutate(userId, (user) => {
        if (!user.characters) return false;
        const existed = Boolean(user.characters[personKey(name)]);
        delete user.characters[personKey(name)];
        return existed;
      });
    },

    // ---- personality profiles (saved personas) ----
    async getProfile(userId, personName) {
      return read(userId, (user) => user.profiles[personKey(personName)] || null, null);
    },
    async listProfiles(userId) {
      return read(userId, (user) => Object.values(user.profiles).map((p) => ({
        person_name: p.person_name,
        memories: (p.memories || []).length,
        updated_at: p.updated_at || null,
      })), []);
    },
    async saveProfile(userId, personName, record) {
      return mutate(userId, (user) => {
        const key = personKey(personName);
        const existing = user.profiles[key];
        const revisions = existing
          ? [...(existing.revisions || []), snapshot(existing)].slice(-10)
          : [];
        const saved = {
          ...record,
          person_name: personName,
          person_key: key,
          revisions,
          updated_at: new Date().toISOString(),
        };
        user.profiles[key] = saved;
        return saved;
      });
    },
    async patchProfile(userId, personName, patch) {
      return mutate(userId, (user) => {
        const existing = user.profiles[personKey(personName)];
        if (!existing) return null;
        existing.revisions = [...(existing.revisions || []), snapshot(existing)].slice(-10);
        Object.assign(existing, patch, { updated_at: new Date().toISOString() });
        return existing;
      });
    },
    async deleteProfile(userId, personName) {
      return mutate(userId, (user) => {
        const key = personKey(personName);
        if (!user.profiles[key]) return false;
        delete user.profiles[key];
        delete user.scopes[personaScope(personName)];
        return true;
      });
    },
    async restoreProfile(userId, personName) {
      return mutate(userId, (user) => {
        const existing = user.profiles[personKey(personName)];
        if (!existing || !(existing.revisions || []).length) return null;
        const previous = existing.revisions[existing.revisions.length - 1];
        const restored = {
          ...previous,
          revisions: [...existing.revisions.slice(0, -1), snapshot(existing)].slice(-10),
          updated_at: new Date().toISOString(),
        };
        user.profiles[personKey(personName)] = restored;
        return restored;
      });
    },
    async patchMemory(userId, personName, memoryId, patch) {
      return mutate(userId, (user) => {
        const profile = user.profiles[personKey(personName)];
        const memory = profile && (profile.memories || []).find((m) => m.id === memoryId);
        if (!memory) return null;
        Object.assign(memory, patch);
        return memory;
      });
    },
    async deleteMemory(userId, personName, memoryId) {
      return mutate(userId, (user) => {
        const profile = user.profiles[personKey(personName)];
        if (!profile) return false;
        const before = (profile.memories || []).length;
        profile.memories = (profile.memories || []).filter((m) => m.id !== memoryId);
        return profile.memories.length !== before;
      });
    },

    // ---- learned chat personality ----
    async getChatPersonality(userId) {
      return read(userId, (user) => user.chatPersonality || {}, {});
    },
    async saveChatPersonality(userId, keyInfo) {
      return mutate(userId, (user) => { user.chatPersonality = keyInfo; return keyInfo; });
    },
    async deleteChatPersonality(userId) {
      return mutate(userId, (user) => { user.chatPersonality = {}; return true; });
    },
  };
}

function snapshot(profile) {
  const { revisions, ...rest } = profile;
  return { ...rest, saved_at: new Date().toISOString() };
}

/* ---------------- file backend ---------------- */

function fileBackend(file) {
  let data = { users: {} };
  let queue = Promise.resolve();

  function persist() {
    const run = queue.then(async () => {
      const dir = path.dirname(path.resolve(file));
      await fs.promises.mkdir(dir, { recursive: true });
      const tmp = `${path.resolve(file)}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(data));
      await fs.promises.rename(tmp, path.resolve(file));
    });
    queue = run.catch(() => {});
    return run;
  }

  return {
    name: 'file',
    async init() {
      try {
        const raw = await fs.promises.readFile(path.resolve(file), 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && parsed.users) data = parsed;
      } catch (err) {
        if (err.code !== 'ENOENT') console.warn(`Memory file unreadable, starting fresh: ${err.message}`);
      }
    },
    async getUser(userId) {
      const user = data.users[userId];
      return user ? JSON.parse(JSON.stringify(user)) : null;
    },
    async saveUser(userId, user) {
      data.users[userId] = user;
      await persist();
    },
    async deleteUser(userId) {
      const existed = Boolean(data.users[userId]);
      delete data.users[userId];
      await persist();
      return existed;
    },
  };
}

/**
 * Mongo backend with Wrestle-ai memory paths, so both AIs share the
 * same database layout (default db wrestling_bot):
 *   memory_r_<user>_chats / _facts            casual chat
 *   memory_r_<user>_chats_battle / _facts_battle
 *   memory_r_<user>_chats_ugcw / _facts_ugcw
 *   memory_r_<user>_chats_p_<hash> / _facts_p_<hash>  personas
 *   memory_r_<user>_profiles                  one doc per profile
 * Chats docs: { _id, user_id, chats: [{role, message, timestamp}] }
 * Facts docs: { _id, user_id, character_facts, matches, key_facts }
 * Jax-only extras (characters, default personality, mood) ride in the
 * chat facts doc under jax_state; learned chat personality uses
 * Wrestle-ai's chat_personality field. Old agent_state docs migrate
 * on first read.
 */
const {
  chatFolderNameForUser, factsFolderNameForUser, profilesFolderNameForUser,
} = require('./memory-folders');

function mongoBackend(uri, dbName, connectMongo) {
  let db = null;
  const knownScopes = (user) => Object.keys(user.scopes || {});
  return {
    name: 'mongodb',
    async init() {
      db = await connectMongo(uri, dbName);
    },
    async getUser(userId) {
      const id = String(userId);
      const user = emptyUser();
      let found = false;
      for (const scope of ['chat', 'battle', 'ugcw']) {
        const [chatDoc, factsDoc] = await Promise.all([
          db.collection(chatFolderNameForUser(id, scope)).findOne({ _id: id }),
          db.collection(factsFolderNameForUser(id, scope)).findOne({ _id: id }),
        ]);
        if (!chatDoc && !factsDoc) continue;
        found = true;
        user.scopes[scope] = {
          messages: (chatDoc?.chats || []).map((c) => ({
            role: c.role, content: c.message,
            at: c.timestamp ? new Date(c.timestamp).toISOString() : null,
          })),
          facts: factsDoc?.character_facts || '',
          positioning: factsDoc?.ring_positioning || null,
        };
        if (scope === 'chat' && factsDoc) {
          user.chatPersonality = factsDoc.chat_personality || {};
          if (factsDoc.jax_state) {
            user.characters = factsDoc.jax_state.characters || {};
            user.defaultPersonality = factsDoc.jax_state.defaultPersonality || '';
            user.mood = factsDoc.jax_state.mood || null;
            for (const [scopeName, scopeData] of Object.entries(factsDoc.jax_state.personaScopes || {})) {
              user.scopes[scopeName] = scopeData;
            }
          }
        }
      }
      let profileDocs = [];
      try {
        profileDocs = await db.collection(profilesFolderNameForUser(id)).find({}).toArray();
      } catch { profileDocs = []; }
      for (const doc of profileDocs) {
        if (doc && doc.person_key) { user.profiles[doc.person_key] = doc; found = true; }
      }
      if (found) return user;
      // Migrate the old agent_state layout on first read.
      const legacy = await db.collection('agent_state').findOne({ _id: id }).catch(() => null);
      if (legacy?.data) {
        await this.saveUser(id, legacy.data);
        return legacy.data;
      }
      return null;
    },
    async saveUser(userId, user) {
      const id = String(userId);
      const now = new Date();
      const personaScopes = {};
      for (const scope of knownScopes(user)) {
        const data = user.scopes[scope];
        if (scope.startsWith('persona:')) { personaScopes[scope] = data; continue; }
        await db.collection(chatFolderNameForUser(id, scope)).updateOne(
          { _id: id },
          { $setOnInsert: { user_id: id, created_at: now },
            $set: { updated_at: now, chats: (data.messages || []).map((m) => ({
              role: m.role, message: m.content,
              timestamp: m.at ? new Date(m.at) : now,
            })) } },
          { upsert: true },
        );
        const factsSet = {
          updated_at: now,
          character_facts: data.facts || '',
          ring_positioning: data.positioning || null,
        };
        if (scope === 'chat') {
          factsSet.chat_personality = user.chatPersonality || {};
          factsSet.jax_state = {
            characters: user.characters || {},
            defaultPersonality: user.defaultPersonality || '',
            mood: user.mood || null,
            personaScopes,
          };
        }
        await db.collection(factsFolderNameForUser(id, scope)).updateOne(
          { _id: id },
          { $setOnInsert: { user_id: id, created_at: now, matches: [], key_facts: [] },
            $set: factsSet },
          { upsert: true },
        );
      }
      // Ensure chat folders exist even for a brand-new user record.
      if (!knownScopes(user).length) {
        await db.collection(chatFolderNameForUser(id, 'chat')).updateOne(
          { _id: id },
          { $setOnInsert: { user_id: id, created_at: now, chats: [] }, $set: { updated_at: now } },
          { upsert: true },
        );
      }
      const profiles = db.collection(profilesFolderNameForUser(id));
      for (const profile of Object.values(user.profiles || {})) {
        await profiles.updateOne(
          { _id: profile.person_key },
          { $set: { ...profile, user_id: id, updated_at: now } },
          { upsert: true },
        );
      }
    },
    async deleteUser(userId) {
      const id = String(userId);
      let deleted = false;
      for (const scope of ['chat', 'battle', 'ugcw']) {
        for (const name of [chatFolderNameForUser(id, scope), factsFolderNameForUser(id, scope)]) {
          const result = await db.collection(name).deleteOne({ _id: id });
          if (result.deletedCount) deleted = true;
        }
      }
      const profiles = db.collection(profilesFolderNameForUser(id));
      let docs = [];
      try { docs = await profiles.find({}).toArray(); } catch { docs = []; }
      for (const doc of docs) await profiles.deleteOne({ _id: doc._id });
      if (docs.length) deleted = true;
      const legacy = await db.collection('agent_state').deleteOne({ _id: id }).catch(() => null);
      return deleted || Boolean(legacy?.deletedCount);
    },
  };
}

function createStore(memoryConfig, deps = {}) {
  if (memoryConfig.mongoUri) {
    const connectMongo = deps.connectMongo || require('./mongo').connectMongo;
    return withBehaviour(mongoBackend(memoryConfig.mongoUri, memoryConfig.mongoDb, connectMongo));
  }
  return withBehaviour(fileBackend(memoryConfig.file));
}

/** In-memory store for tests. */
function memoryStore() {
  const users = new Map();
  return withBehaviour({
    name: 'memory',
    async init() {},
    async getUser(id) { const u = users.get(id); return u ? JSON.parse(JSON.stringify(u)) : null; },
    async saveUser(id, user) { users.set(id, JSON.parse(JSON.stringify(user))); },
    async deleteUser(id) { return users.delete(id); },
  });
}

module.exports = { createStore, memoryStore, SCOPES, personaScope, personKey };
