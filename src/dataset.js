'use strict';
/**
 * Image training-dataset library (default: rectangleworm/real_photos_ref
 * on Hugging Face — anatomy/pose reference photo packs in .tar shards).
 *
 * What this does:
 *  - lists + downloads selected shards (never the whole dataset blindly)
 *  - extracts images, indexes them with captions derived from pack names
 *  - extracts colour palettes from PNGs to use as renderer references
 *  - exports a captioned folder ready for FLUX LoRA training on a GPU
 * What it does not do: fine-tune FLUX here. LoRA training needs a GPU;
 * this prepares the data so that step is one command elsewhere.
 */
const fs = require('node:fs');
const path = require('node:path');
const { extractPalette, decodePng } = require('./image');

const DEFAULT_REPO = 'rectangleworm/real_photos_ref';

function captionFor(filePath) {
  const parts = filePath.split('/').filter(Boolean);
  const pack = (parts[0] || 'reference').replace(/[_-]+/g, ' ');
  const name = (parts[parts.length - 1] || '')
    .replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ');
  return `reference photo, ${pack}, ${name}`.replace(/\s+/g, ' ').trim();
}

/** Minimal ustar reader: returns [{name, data}] for regular files. */
function readTar(buffer) {
  const entries = [];
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const size = parseInt(header.subarray(124, 136).toString('utf8').trim() || '0', 8) || 0;
    const type = String.fromCharCode(header[156] || 48);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const dataStart = offset + 512;
    if ((type === '0' || type === '\0') && size > 0) {
      entries.push({ name: fullName, data: buffer.subarray(dataStart, dataStart + size) });
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

class DatasetLibrary {
  constructor(config = {}) {
    this.repo = config.repo || DEFAULT_REPO;
    this.dir = config.dir || './data/dataset';
    this.fetchImpl = config.fetchImpl || fetch;
    this.index = [];
    this.loadIndex();
  }

  indexPath() { return path.join(this.dir, 'index.json'); }

  loadIndex() {
    try {
      this.index = JSON.parse(fs.readFileSync(this.indexPath(), 'utf8'));
    } catch { this.index = []; }
  }

  saveIndex() {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.indexPath(), JSON.stringify(this.index, null, 1));
  }

  async listShards() {
    const res = await this.fetchImpl(`https://huggingface.co/api/datasets/${this.repo}`);
    if (!res.ok) throw new Error(`Hugging Face API HTTP ${res.status}`);
    const json = await res.json();
    return (json.siblings || [])
      .map((s) => s.rfilename)
      .filter((name) => name.endsWith('.tar'));
  }

  /** Download one shard (by name or first matching filter) and index it. */
  async fetchShard(shardName, { maxImages = 500 } = {}) {
    const url = `https://huggingface.co/datasets/${this.repo}/resolve/main/${shardName}`;
    const res = await this.fetchImpl(url);
    if (!res.ok) throw new Error(`Shard download HTTP ${res.status}: ${shardName}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    return this.ingestTar(buffer, shardName, maxImages);
  }

  ingestTar(buffer, shardName, maxImages = 500) {
    const entries = readTar(buffer)
      .filter((e) => /\.(png|jpe?g|webp)$/i.test(e.name))
      .slice(0, maxImages);
    const shardDir = path.join(this.dir, shardName.replace(/[^a-z0-9]+/gi, '_'));
    fs.mkdirSync(shardDir, { recursive: true });
    let added = 0;
    for (const entry of entries) {
      const base = path.basename(entry.name).replace(/[^a-z0-9._-]+/gi, '_');
      const file = path.join(shardDir, base);
      if (!fs.existsSync(file)) fs.writeFileSync(file, entry.data);
      let palette = null;
      if (/\.png$/i.test(base)) {
        try {
          const { pixels } = decodePng(entry.data);
          palette = extractPalette(pixels);
        } catch { palette = null; }
      }
      const record = {
        file: path.relative(this.dir, file),
        shard: shardName,
        caption: captionFor(entry.name),
        palette,
      };
      if (!this.index.some((r) => r.file === record.file)) {
        this.index.push(record);
        added += 1;
      }
    }
    this.saveIndex();
    return { shard: shardName, images: entries.length, added, total: this.index.length };
  }

  /** A real-photo palette to restyle a render, or null if none indexed. */
  randomPalette(seed = Math.random()) {
    const withPalette = this.index.filter((r) => r.palette);
    if (!withPalette.length) return null;
    return withPalette[Math.floor(seed * withPalette.length) % withPalette.length].palette;
  }

  /** Write image+caption pairs for FLUX LoRA training (GPU step). */
  exportLora(outDir) {
    const target = outDir || path.join(this.dir, 'lora');
    fs.mkdirSync(target, { recursive: true });
    let count = 0;
    for (const record of this.index) {
      const src = path.join(this.dir, record.file);
      if (!fs.existsSync(src)) continue;
      const base = path.basename(record.file).replace(/\.[a-z0-9]+$/i, '');
      fs.copyFileSync(src, path.join(target, path.basename(record.file)));
      fs.writeFileSync(path.join(target, `${base}.txt`), record.caption);
      count += 1;
    }
    return { exported: count, dir: target };
  }

  stats() {
    return {
      repo: this.repo,
      images: this.index.length,
      with_palette: this.index.filter((r) => r.palette).length,
      shards: [...new Set(this.index.map((r) => r.shard))],
    };
  }
}

module.exports = { DatasetLibrary, readTar, captionFor, DEFAULT_REPO };
