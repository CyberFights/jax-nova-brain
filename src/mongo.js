'use strict';

/**
 * Optional MongoDB storage. The AI itself never depends on this — it is
 * only where memory and learned knowledge are kept. Without MONGODB_URI
 * everything lives in local JSON files and the driver is never loaded.
 *
 * On Railway: add a MongoDB database to the project, then reference its
 * connection string in the AI service variables:
 *   MONGODB_URI=${{MongoDB.MONGO_URL}}
 * (Railway's Mongo plugin also exposes MONGO_URL directly, which is
 * picked up automatically.)
 */

const clients = new Map();

function dbNameFromUrl(url) {
  try {
    const name = new URL(url).pathname.replace(/^\//, '');
    return name ? decodeURIComponent(name) : '';
  } catch { return ''; }
}

// Before the Wrestle-ai memory paths (2026-12-16), Jax Nova kept
// per-user memory (agent_state) and learned knowledge (brain_state)
// in a database named jax_nova. Anything still there is merged into
// the resolved database on first read, never overwritten or deleted.
const LEGACY_DB = 'jax_nova';

// Wrestle-ai rule: MONGO_DB_NAME wins, then the database in the URL
// path, otherwise wrestling_bot. Brain and memory MUST resolve
// through this one function — when the brain defaulted to jax_nova
// on its own, memory and learned knowledge ended up in two
// different databases.
function resolveDbName(uri, dbName) {
  return dbName || dbNameFromUrl(uri) || 'wrestling_bot';
}

async function connectMongoClient(uri) {
  if (!clients.has(uri)) {
    clients.set(uri, (async () => {
      let MongoClient;
      try {
        ({ MongoClient } = require('mongodb'));
      } catch {
        throw new Error(
          'MONGODB_URI is set but the mongodb driver is not installed. Run: npm install mongodb',
        );
      }
      const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
      await client.connect();
      return client;
    })());
  }
  return clients.get(uri);
}

async function connectMongo(uri, dbName) {
  const client = await connectMongoClient(uri);
  return client.db(resolveDbName(uri, dbName));
}

module.exports = { connectMongo, connectMongoClient, dbNameFromUrl, resolveDbName, LEGACY_DB };
