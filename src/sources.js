'use strict';

/**
 * Pull knowledge from an EXISTING MongoDB database — e.g. the Male
 * Cyber Fighters database — so Jax Nova can answer from real site data:
 * members, federations, forums, rooms, challenges, match records.
 *
 * Set KNOWLEDGE_MONGODB_URI to that database's connection string.
 * On Railway, if both services share a project, reference the same
 * MongoDB service: KNOWLEDGE_MONGODB_URI=${{MongoDB.MONGO_URL}} and set
 * KNOWLEDGE_MONGODB_DB to the existing database name (e.g. cyberfights).
 *
 * Read-only: this module never writes to the source database.
 * Sensitive fields are hard-excluded and never enter the brain:
 * passwords/hashes, emails, tokens, sessions, IPs, reset codes, keys.
 */

// Collections pulled by default (the Male Cyber Fighters schema).
// Deliberately NOT included: sessions, passwordresets, iplogs,
// pushsubscriptions, reports, bookmarks — private or sensitive.
const DEFAULT_COLLECTIONS = [
  'users',
  'federations',
  'federationtournaments',
  'forums',
  'forumreplies',
  'rooms',
  'challenges',
  'matchrecords',
];

const SENSITIVE_KEY = /pass|hash|salt|token|secret|email|phone|session|reset|cookie|auth|credential|api[_-]?key|private|ip(address|log)?$|push|subscription|endpoint|p256dh/i;
const SKIP_KEY = /^(_id|__v|createdAt|updatedAt|imageUrl|extraPhotos|avatar|photo|image|color)$/i;
const MAX_TEXT_PER_DOC = 1200;

function flattenValue(value, depth = 0) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (Array.isArray(value)) {
    return value
      .map((item) => flattenValue(item, depth + 1))
      .filter(Boolean)
      .join(', ');
  }
  if (typeof value === 'object' && depth < 2) {
    // Nested object (e.g. stats): "wins: 4, losses: 1"
    return Object.entries(value)
      .filter(([key]) => !SENSITIVE_KEY.test(key) && !SKIP_KEY.test(key))
      .map(([key, val]) => {
        const text = flattenValue(val, depth + 1);
        return text ? `${key}: ${text}` : '';
      })
      .filter(Boolean)
      .join(', ');
  }
  return '';
}

/** One database document -> one knowledge entry the brain can retrieve. */
function docToEntry(collection, doc) {
  const parts = [];
  for (const [key, value] of Object.entries(doc)) {
    if (SENSITIVE_KEY.test(key) || SKIP_KEY.test(key)) continue;
    const text = flattenValue(value);
    if (!text || text.length < 2) continue;
    // Long free text (bios, posts) stands on its own; short fields get a label.
    parts.push(text.length > 80 ? text : `${key}: ${text}`);
  }
  if (!parts.length) return null;
  let text = parts.join('. ');
  if (text.length > MAX_TEXT_PER_DOC) text = `${text.slice(0, MAX_TEXT_PER_DOC)}…`;
  return { text, source: `db:${collection}` };
}

async function pullFromDb(db, collections, maxDocs) {
  const entries = [];
  const counts = {};
  for (const name of collections) {
    try {
      const cursor = db.collection(name).find({});
      const docs = typeof cursor.limit === 'function'
        ? await cursor.limit(maxDocs).toArray()
        : await cursor.toArray();
      let kept = 0;
      for (const doc of docs.slice(0, maxDocs)) {
        const entry = docToEntry(name, doc);
        if (entry) { entries.push(entry); kept += 1; }
      }
      counts[name] = kept;
    } catch (err) {
      counts[name] = `error: ${err.message}`;
    }
  }
  return { entries, counts };
}

/**
 * Find the database on this cluster that actually holds the wanted
 * collections. JJ's live pull returned 0 entries: with no
 * KNOWLEDGE_MONGODB_DB set and no database in the URI path, the
 * Wrestle-ai default (wrestling_bot) was searched for MCF collections
 * that live in another database (cyberfights) on the same cluster.
 * Read-only, allowlisted collections only, same sensitive-field rules.
 */
async function discoverDatabase(config, collections, deps) {
  const connectClient = deps.connectMongoClient ||
    (deps.connectMongo ? null : require('./mongo').connectMongoClient);
  if (!connectClient) return null;
  const client = await connectClient(config.uri);
  const listed = await client.db().admin().listDatabases();
  const names = (listed.databases || []).map((d) => d.name)
    .filter((n) => !['admin', 'local', 'config'].includes(n));
  let best = null;
  for (const name of names) {
    try {
      const db = client.db(name);
      const present = new Set(
        (await db.listCollections().toArray()).map((c) => c.name));
      const score = collections.filter((c) => present.has(c)).length;
      if (!score) continue;
      const rank = score * 10 + (name === 'cyberfights' ? 1 : 0);
      if (!best || rank > best.rank) best = { name, db, rank };
    } catch { /* no access to that database; skip it */ }
  }
  return best;
}

async function loadKnowledgeSources(config, deps = {}) {
  const collections = config.collections && config.collections.length
    ? config.collections
    : DEFAULT_COLLECTIONS;
  const connectMongo = deps.connectMongo || require('./mongo').connectMongo;
  const { resolveDbName } = require('./mongo');
  const configuredDb = resolveDbName(config.uri, config.db);
  const db = await connectMongo(config.uri, config.db);
  const first = await pullFromDb(db, collections, config.maxDocs);
  if (first.entries.length) {
    return { ...first, collections, database: configuredDb, discovered: false };
  }
  // Nothing where we were pointed: look across the same cluster for
  // the database holding these collections instead of silently
  // staying at 0. An explicitly correct pull never reaches here.
  try {
    const found = await discoverDatabase(config, collections, deps);
    if (found && found.name !== configuredDb) {
      const pulled = await pullFromDb(found.db, collections, config.maxDocs);
      if (pulled.entries.length) {
        return { ...pulled, collections, database: found.name, discovered: true };
      }
    }
  } catch { /* discovery is best-effort; report the empty pull */ }
  return { ...first, collections, database: configuredDb, discovered: false };
}

/**
 * Prose worth training on from a pulled entry. docToEntry joins short
 * fields as labelled fragments ("username: Shadow. height: 180. …")
 * and lets long free text (bios, posts, descriptions) stand alone.
 * The fragments already answer questions through live external
 * knowledge; copying them into learned knowledge would fill the cap
 * with field labels and shape his voice from them. Keep only real
 * sentences: long enough, and not starting with a field label.
 */
function proseFromEntry(text) {
  return String(text || '')
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 40 && !/^[A-Za-z][\w ]{0,28}:\s/.test(s));
}

module.exports = { loadKnowledgeSources, docToEntry, proseFromEntry, DEFAULT_COLLECTIONS };
