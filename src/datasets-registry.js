'use strict';
/**
 * Training-dataset registry (JJ's picks 1,2,3,4,6,7).
 * Text sets train his own brain (knowledge + Markov voice) today and
 * export as JSONL for Qwen LoRA later. Image sets index into the
 * dataset library for palettes + FLUX LoRA export.
 * Rows come from the Hugging Face datasets-server, capped per fetch —
 * never a blind full download (synthetic-characters alone is ~57 GB).
 */
const TEXT_DATASETS = {
  oasst2: {
    repo: 'OpenAssistant/oasst2', config: 'default', split: 'train',
    license: 'Apache-2.0',
    text: (row) => (row.lang && row.lang !== 'en' ? '' : row.text || ''),
  },
  ultrachat: {
    repo: 'HuggingFaceH4/ultrachat_200k', config: 'default', split: 'train_sft',
    license: 'MIT',
    text: (row) => (row.messages || [])
      .map((m) => m.content).filter(Boolean).join('\n'),
  },
  dolly: {
    repo: 'databricks/databricks-dolly-15k', config: 'default', split: 'train',
    license: 'CC BY-SA 3.0',
    text: (row) => [row.instruction, row.context, row.response]
      .filter(Boolean).join('\n'),
  },
};

const IMAGE_DATASETS = {
  'synthetic-characters': {
    repo: 'AbstractPhil/synthetic-characters',
    config: 'schnell_simple_1_512', split: 'train', license: 'MIT',
    caption: (row) => row.synthetic_part || row.caption || row.text || 'synthetic character',
  },
  'synthetic-poses': {
    repo: 'nadizik/synthetic-human-expressions-poses-3d',
    config: 'default', split: 'train', license: 'CC BY 4.0',
    caption: (row) => row.caption || row.text || row.description || 'human pose reference',
  },
  'real-photos-ref': {
    repo: 'rectangleworm/real_photos_ref', license: 'unstated',
    tarShards: true,
  },
};

async function fetchRows(fetchImpl, dataset, { offset = 0, length = 100 } = {}) {
  const params = new URLSearchParams({
    dataset: dataset.repo,
    config: dataset.config || 'default',
    split: dataset.split || 'train',
    offset: String(offset),
    length: String(Math.min(length, 100)),
  });
  const res = await fetchImpl(`https://datasets-server.huggingface.co/rows?${params}`);
  if (!res.ok) throw new Error(`datasets-server HTTP ${res.status} for ${dataset.repo}`);
  const json = await res.json();
  return (json.rows || []).map((r) => r.row);
}

/**
 * Train the brain from a text dataset, capped. Returns counts.
 * `offset` starts deeper in the dataset so repeat runs fetch NEW rows
 * instead of re-training the same first slice; `next_offset` in the
 * result is where the next run should start.
 */
async function trainTextDataset(brain, name, { rows = 500, offset = 0, fetchImpl = fetch } = {}) {
  const dataset = TEXT_DATASETS[name];
  if (!dataset) throw new Error(`Unknown text dataset: ${name}`);
  const start = Math.max(0, Math.floor(offset) || 0);
  const texts = [];
  let fetched = 0;
  for (let done = 0; done < rows; done += 100) {
    const batch = await fetchRows(fetchImpl, dataset, {
      offset: start + done, length: Math.min(100, rows - done),
    });
    if (!batch.length) break;
    fetched += batch.length;
    for (const row of batch) {
      const text = dataset.text(row).trim();
      if (text.length >= 20) texts.push(text.slice(0, 4000));
    }
    if (batch.length < Math.min(100, rows - done)) break;
  }
  // One batch = one brain save, not one save per row.
  const result = brain.trainMany
    ? brain.trainMany(texts, `dataset:${name}`)
    : texts.reduce((acc, text) => { brain.train(text, `dataset:${name}`); return acc; }, {});
  return {
    dataset: name, repo: dataset.repo, license: dataset.license,
    fetched, trained: texts.length, offset: start,
    next_offset: start + fetched,
    added: result.added ?? null,
    knowledge_cap_reached: result.knowledge_cap_reached ?? false,
  };
}

/** Index image rows (download image + caption) into the dataset library. */
async function fetchImageDataset(library, name, { rows = 100, offset = 0, fetchImpl = fetch } = {}) {
  const dataset = IMAGE_DATASETS[name];
  if (!dataset) throw new Error(`Unknown image dataset: ${name}`);
  if (dataset.tarShards) throw new Error(`${name} uses tar shards: POST /dataset/fetch`);
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = path.join(library.dir, name);
  fs.mkdirSync(dir, { recursive: true });
  const start = Math.max(0, Math.floor(offset) || 0);
  let added = 0;
  let fetched = 0;
  for (let done = 0; done < rows; done += 100) {
    const offset = start + done;
    const batch = await fetchRows(fetchImpl, dataset, {
      offset, length: Math.min(100, rows - done),
    });
    if (!batch.length) break;
    fetched += batch.length;
    for (const [i, row] of batch.entries()) {
      const src = row.image?.src || row.image?.url || row.url;
      if (!src) continue;
      const res = await fetchImpl(src);
      if (!res.ok) continue;
      const buffer = Buffer.from(await res.arrayBuffer());
      const ext = /\.png($|\?)/i.test(src) ? 'png' : 'jpg';
      const file = path.join(dir, `${name}-${offset + i}.${ext}`);
      fs.writeFileSync(file, buffer);
      let palette = null;
      if (ext === 'png') {
        try {
          const { decodePng, extractPalette } = require('./image');
          palette = extractPalette(decodePng(buffer).pixels);
        } catch { palette = null; }
      }
      const record = {
        file: path.relative(library.dir, file),
        shard: name,
        caption: dataset.caption(row),
        palette,
      };
      if (!library.index.some((r) => r.file === record.file)) {
        library.index.push(record);
        added += 1;
      }
    }
  }
  library.saveIndex();
  return {
    dataset: name, repo: dataset.repo, license: dataset.license,
    added, total: library.index.length,
    offset: start, next_offset: start + fetched,
  };
}

module.exports = { TEXT_DATASETS, IMAGE_DATASETS, fetchRows, trainTextDataset, fetchImageDataset };
