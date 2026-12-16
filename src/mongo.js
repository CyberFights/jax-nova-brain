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

async function connectMongo(uri, dbName) {
  const cacheKey = `${uri}|${dbName || ''}`;
  if (!clients.has(cacheKey)) {
    clients.set(cacheKey, (async () => {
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
      return client.db(dbName || 'jax_nova');
    })());
  }
  return clients.get(cacheKey);
}

module.exports = { connectMongo };
