import { sha256 } from './vendor/sha256.js';
import { BlobReader, BlobWriter, ZipReader } from './vendor/zip.js';

const manifestName = 'archive.json';
const archiveVersion = 1;
const previewSize = 440;
const safeDownloadExtensions = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'heic', 'heif', 'mp4', 'webm', 'mov', 'pdf', 'zip', 'docx', 'xlsx', 'pptx', 'txt']);
const mimeByExtension = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  zip: 'application/zip',
};
const extensionByMime = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'application/pdf': 'pdf',
};

function splitPath(path) {
  const parts = typeof path === 'string' ? path.split('/') : [];
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..' || /[\\:\u0000-\u001f]/.test(part))) {
    throw new Error('Invalid archive path');
  }
  return parts;
}

async function pathParent(root, path, create = false) {
  const parts = splitPath(path);
  const name = parts.pop();
  let directory = root;
  for (const part of parts) {
    directory = await directory.getDirectoryHandle(part, { create });
  }
  return { directory, name };
}

export async function openPath(root, path) {
  const { directory, name } = await pathParent(root, path);
  const handle = await directory.getFileHandle(name);
  return handle.getFile();
}

async function getIfPresent(root, path) {
  try {
    return await openPath(root, path);
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
    return null;
  }
}

async function writePath(root, path, data) {
  const { directory, name } = await pathParent(root, path, true);
  const handle = await directory.getFileHandle(name, { create: true });
  const destination = await handle.createWritable();
  try {
    await destination.write(data);
    await destination.close();
  } catch (error) {
    await destination.abort().catch(() => {});
    throw error;
  }
}

function safeFilename(value, limit) {
  let name = String(value ?? '').normalize('NFC')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '-')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '');
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)) name = '_' + name;
  const encoder = new TextEncoder();
  while (name.length && encoder.encode(name).length > limit) name = Array.from(name).slice(0, -1).join('');
  return name || 'Untitled';
}

function extensionFor(name) {
  return /\.([A-Za-z0-9]{1,12})$/.exec(name)?.[1].toLowerCase() ?? '';
}

function archiveFilename(item, name, mime, hash) {
  const originalExtension = extensionFor(name);
  let extension = originalExtension;
  const expectedExtension = extensionByMime[mime];
  if (expectedExtension && mimeByExtension[extension] !== mime) extension = expectedExtension;
  if (!expectedExtension && !safeDownloadExtensions.has(extension) && /^(bin|sample|unknown_file)$/.test(extension)) extension = '';
  const base = originalExtension ? name.slice(0, -(originalExtension.length + 1)) : name;
  const time = /^\d{2}[:-]\d{2}(?:[:-]\d{2})?$/.test(item.time ?? '') ? '__' + item.time.replaceAll(':', '-') : '';
  const stem = [safeFilename(item.chat, 46), item.date + time, safeFilename(base, 92), hash.slice(0, 10)].join('__');
  return extension ? stem + '.' + extension : stem;
}

async function identifyMime(blob, name) {
  const bytes = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  const starts = (...prefix) => prefix.every((byte, index) => bytes[index] === byte);
  const ascii = (start, end) => String.fromCharCode(...bytes.subarray(start, end));
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (['avif', 'avis'].includes(brand)) return 'image/avif';
    if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return 'image/heic';
    if (['mif1', 'msf1'].includes(brand)) return 'image/heif';
    if (brand === 'qt  ') return 'video/quicktime';
    return 'video/mp4';
  }
  if (starts(0x1a, 0x45, 0xdf, 0xa3) && ascii(0, 64).includes('webm')) return 'video/webm';
  if (ascii(0, 5) === '%PDF-') return 'application/pdf';
  return mimeByExtension[extensionFor(name)] ?? 'application/octet-stream';
}

async function fingerprint(blob) {
  const digest = sha256.create();
  const reader = blob.stream().getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      digest.update(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Array.from(digest.digest(), byte => byte.toString(16).padStart(2, '0')).join('');
}

function waitForVideo(video, name, ready, timeout = 7000) {
  if (ready()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => complete(new Error('Preview decoding timed out')), timeout);
    const error = () => complete(new Error('Chrome could not decode this video'));
    const success = () => complete();
    function complete(problem) {
      clearTimeout(timer);
      video.removeEventListener(name, success);
      video.removeEventListener('error', error);
      if (problem) reject(problem);
      else resolve();
    }
    video.addEventListener(name, success, { once: true });
    video.addEventListener('error', error, { once: true });
  });
}

async function makePreviewBytes(source, width, height) {
  if (!width || !height) return null;
  const scale = Math.min(1, previewSize / width, previewSize / height);
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  canvas.getContext('2d', { alpha: false }).drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
}

async function makePreview(blob, mime) {
  const empty = { preview: null, width: null, height: null, duration: null };
  if (mime.startsWith('image/')) {
    let image;
    try {
      image = await createImageBitmap(blob.slice(0, blob.size, mime));
      return { preview: await makePreviewBytes(image, image.width, image.height), width: image.width, height: image.height, duration: null };
    } catch {
      return empty;
    } finally {
      image?.close();
    }
  }
  if (!mime.startsWith('video/') || document.hidden) return empty;

  const video = document.createElement('video');
  const url = URL.createObjectURL(blob.slice(0, blob.size, mime));
  try {
    video.preload = 'auto';
    video.muted = true;
    video.playsInline = true;
    video.src = url;
    await waitForVideo(video, 'loadedmetadata', () => video.readyState >= 1);
    const width = video.videoWidth;
    const height = video.videoHeight;
    const duration = Number.isFinite(video.duration) ? video.duration : null;
    let preview = null;
    try {
      await waitForVideo(video, 'loadeddata', () => video.readyState >= 2);
      if (duration > 1) {
        video.currentTime = Math.min(1, duration / 5);
        await waitForVideo(video, 'seeked', () => !video.seeking).catch(() => {});
      }
      preview = await makePreviewBytes(video, width, height);
    } catch {
      // Preserve metadata and let the gallery render a file card if decoding fails.
    }
    return { preview, width, height, duration };
  } catch {
    return empty;
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

function emptyInventory() {
  return { version: archiveVersion, assets: [], items: [], updatedAt: null };
}

function validDay(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(date + 'T00:00:00Z');
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === date;
}

function validateInventory(inventory) {
  if (inventory?.version !== archiveVersion || !Array.isArray(inventory.assets) || !Array.isArray(inventory.items)) {
    throw new Error('This folder contains an unsupported archive.json');
  }
  const hashes = new Set();
  for (const asset of inventory.assets) {
    if (!/^[a-f0-9]{64}$/.test(asset?.hash) || !Number.isSafeInteger(asset.size) || asset.size < 0 || hashes.has(asset.hash)) {
      throw new Error('An asset record in archive.json is invalid');
    }
    const parts = splitPath(asset.path);
    if (parts.length !== 4 || parts[0] !== 'chats') throw new Error('An asset path in archive.json is invalid');
    if (asset.thumbnail && !/^previews\/[a-f0-9]{64}\.jpg$/.test(asset.thumbnail)) {
      throw new Error('A preview path in archive.json is invalid');
    }
    hashes.add(asset.hash);
  }

  const ids = new Set();
  for (const item of inventory.items) {
    if (typeof item?.id !== 'string' || !item.id || ids.has(item.id) || !validDay(item.date) || !hashes.has(item.hash)) {
      throw new Error('An attachment record in archive.json is invalid');
    }
    ids.add(item.id);
  }
  return inventory;
}

function archiveCategory(item, mime) {
  if (item.source === 'media') return 'Sent as media';
  if (mime.startsWith('image/') || mime.startsWith('video/') || item.kind === 'photo' || item.kind === 'video') return 'Media sent as file';
  return 'Other documents';
}

export class Archive {
  constructor(root) {
    this.root = root;
    this.inventory = emptyInventory();
    this.lastManifest = null;
    this.assets = new Map();
    this.occurrences = new Map();
    this.available = new Set();
    this.pending = Promise.resolve();
  }

  async init() {
    return this.serial(async () => {
      await this.refresh();
      return this;
    });
  }

  lookup(id) {
    const occurrence = this.occurrences.get(id);
    return occurrence && this.available.has(occurrence.hash) ? occurrence : null;
  }

  async add(item, blob, actualName) {
    return this.serial(async () => {
      await this.refresh();
      if (typeof item?.id !== 'string' || !item.id || !validDay(item.date) || !['media', 'document'].includes(item.source)) {
        throw new Error('The attachment is missing a valid chat date, source, or identifier');
      }
      const existing = this.lookup(item.id);
      if (existing) return { status: 'existing', occurrence: existing, asset: this.assets.get(existing.hash) };
      if (!(blob instanceof Blob)) throw new Error('The download did not produce a file');
      if (!blob.size && item.source === 'media') throw new Error('The media download produced an empty file');

      const hash = await fingerprint(blob);
      const name = String(item.name || actualName || 'attachment').split(/[\\/]/).pop() || 'attachment';
      const mime = await identifyMime(blob, name);
      const kind = mime.startsWith('image/') ? 'photo' : mime.startsWith('video/') ? 'video' : item.kind || 'document';
      const occurrence = {
        id: item.id,
        chat: String(item.chat || 'Chat'),
        chatKey: String(item.chatKey || item.chat || 'chat'),
        date: item.date,
        time: item.time ?? null,
        source: item.source,
        kind,
        hd: item.hd === true,
        name,
        sender: item.sender || null,
        hash,
      };
      const duplicate = this.available.has(hash);
      const asset = duplicate ? this.assets.get(hash) : await this.saveAsset(occurrence, blob, name, mime, hash);

      const assets = this.inventory.assets.filter(entry => entry.hash !== hash);
      assets.push(asset);
      const items = this.inventory.items.filter(entry => entry.id !== item.id);
      items.push(occurrence);
      const inventory = { version: archiveVersion, assets, items, updatedAt: new Date().toISOString() };
      await writePath(this.root, manifestName, JSON.stringify(inventory, null, 2));
      this.inventory = inventory;
      this.lastManifest = await getIfPresent(this.root, manifestName);
      this.assets.set(hash, asset);
      this.occurrences.set(item.id, occurrence);
      this.available.add(hash);
      return { status: duplicate ? 'duplicate' : 'saved', occurrence, asset };
    });
  }

  async writeGallery(renderGallery) {
    return this.serial(async () => {
      await this.refresh();
      if (globalThis.document && !document.hidden) await this.fillVideoPreviews();
      await writePath(this.root, 'index.html', await renderGallery(this.inventory));
    });
  }

  async fillVideoPreviews() {
    let amended = false;
    const assets = [];
    for (const asset of this.inventory.assets) {
      if (!asset.mime.startsWith('video/') || asset.thumbnail || asset.previewTried || !this.available.has(asset.hash)) {
        assets.push(asset);
        continue;
      }
      const file = await openPath(this.root, asset.path);
      const { preview, width, height, duration } = await makePreview(file, asset.mime);
      const thumbnail = preview ? 'previews/' + asset.hash + '.jpg' : null;
      if (thumbnail) await writePath(this.root, thumbnail, preview);
      const updated = { ...asset, previewTried: true, thumbnail, width, height, duration };
      assets.push(updated);
      this.assets.set(asset.hash, updated);
      amended = true;
    }
    if (!amended) return;
    const inventory = { ...this.inventory, assets, updatedAt: new Date().toISOString() };
    await writePath(this.root, manifestName, JSON.stringify(inventory, null, 2));
    this.lastManifest = await getIfPresent(this.root, manifestName);
    this.inventory = inventory;
  }

  async removeStaged(path) {
    const parts = splitPath(path);
    if (parts.length !== 2 || parts[0] !== '_incoming') throw new Error('Can only remove an incoming file created by the extension');
    const { directory, name } = await pathParent(this.root, path);
    await directory.removeEntry(name);
  }

  serial(work) {
    const run = () => globalThis.navigator?.locks
      ? navigator.locks.request('whatsapp-tour-archive-write', work)
      : work();
    const result = this.pending.then(run);
    this.pending = result.catch(() => {});
    return result;
  }

  async refresh() {
    const file = await getIfPresent(this.root, manifestName);
    if (file === null && this.lastManifest === null) return;
    if (file && this.lastManifest && file.size === this.lastManifest.size && file.lastModified === this.lastManifest.lastModified) return;

    // An interrupted first write can leave the new manifest as an empty placeholder.
    const inventory = file?.size ? validateInventory(JSON.parse(await file.text())) : emptyInventory();
    const available = new Set();
    for (const asset of inventory.assets) {
      if ((await getIfPresent(this.root, asset.path))?.size === asset.size) available.add(asset.hash);
    }
    this.inventory = inventory;
    this.lastManifest = file;
    this.assets = new Map(inventory.assets.map(asset => [asset.hash, asset]));
    this.occurrences = new Map(inventory.items.map(item => [item.id, item]));
    this.available = available;
  }

  async saveAsset(item, blob, name, mime, hash) {
    const stableKey = item.chatKey !== item.chat;
    const chatKey = stableKey
      ? (await fingerprint(new Blob([item.chatKey]))).slice(0, 10)
      : (/^[a-z\d_-]{1,26}$/i.test(item.chatKey) ? item.chatKey.slice(-12) : '');
    const chatFolder = safeFilename(item.chat, 64) + (chatKey ? '__' + chatKey : '');
    const folder = ['chats', chatFolder, archiveCategory(item, mime)].join('/');
    const filename = archiveFilename(item, name, mime, hash);
    let path = folder + '/' + filename;
    let current = await getIfPresent(this.root, path);
    let collision = 0;
    while (current && (current.size !== blob.size || await fingerprint(current) !== hash)) {
      collision += 1;
      path = folder + '/' + collision + '__' + filename;
      current = await getIfPresent(this.root, path);
    }
    if (!current) await writePath(this.root, path, blob);

    const { preview, width, height, duration } = await makePreview(blob, mime);
    const thumbnail = preview ? 'previews/' + hash + '.jpg' : null;
    if (thumbnail) await writePath(this.root, thumbnail, preview);
    return { hash, path, size: blob.size, mime, thumbnail, width, height, duration };
  }
}

export async function openZip(blob) {
  const zip = new ZipReader(new BlobReader(blob), { useWebWorkers: false, useCompressionStream: true, checkSignature: true });
  try {
    const entries = (await zip.getEntries()).filter(entry => !entry.directory);
    return entries.map(entry => {
      if (entry.encrypted || !entry.filename || /[\\/\u0000-\u001f]/.test(entry.filename) ||
        /^\.{1,2}$/.test(entry.filename) || !Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0) {
        throw new Error('The download contains an unsupported ZIP entry');
      }
      return {
        name: entry.filename,
        size: entry.uncompressedSize,
        read: () => entry.getData(new BlobWriter(), { useWebWorkers: false, useCompressionStream: true, checkSignature: true }),
      };
    });
  } finally {
    await zip.close();
  }
}
