'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Memory store. Same scopes as Wrestle-ai — chat, battle and UGCW histories
 * are kept apart per user, plus character facts, ring positioning, saved
 * personas (personality profiles) and learned chat personality.
 *
 * Default: one JSON file with atomic writes. With MONGODB_URI set
 * (e.g. a Railway MongoDB database), users are stored in MongoDB
 * instead — one document per user in `agent_state` — so memory
 * survives redeploys with no volume needed.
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

function mongoBackend(uri, dbName, connectMongo) {
  let collection = null;
  return {
    name: 'mongodb',
    async init() {
      const db = await connectMongo(uri, dbName);
      collection = db.collection('agent_state');
    },
    async getUser(userId) {
      const doc = await collection.findOne({ _id: userId });
      return doc ? doc.data : null;
    },
    async saveUser(userId, user) {
      await collection.updateOne(
        { _id: userId },
        { $set: { data: user, updated_at: new Date() } },
        { upsert: true },
      );
    },
    async deleteUser(userId) {
      const result = await collection.deleteOne({ _id: userId });
      return result.deletedCount > 0;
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
