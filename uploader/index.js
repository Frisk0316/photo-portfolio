#!/usr/bin/env node
import fs from 'fs';
import { scanPhotosDirectory, printManifest } from './scanner.js';
import { processImage, classifyAspectRatio } from './processor.js';
import { uploadImageVariants } from './uploader.js';
import { initializeSchema, findOrCreateAlbum, insertPhoto, updateAlbumStats, getExistingPhotos, getAlbumPhotoCounts, closeDb, AlbumDateConflictError } from './db.js';
import { config } from './config.js';

// Diagnostic: log the last photo that was started, so after a silent native
// crash we can identify which file killed the process.
let lastStartedPhoto = null;
process.on('exit', (code) => {
  console.log(`\n[EXIT] code=${code} lastStarted=${lastStartedPhoto || 'none'}`);
});
process.on('beforeExit', (code) => {
  console.log(`[BEFORE_EXIT] code=${code} lastStarted=${lastStartedPhoto || 'none'}`);
});
process.on('uncaughtException', (err, origin) => {
  console.error(`\n[UNCAUGHT_EXCEPTION] origin=${origin} lastStarted=${lastStartedPhoto}\n`, err);
});
process.on('unhandledRejection', (reason) => {
  console.error(`\n[UNHANDLED_REJECTION] lastStarted=${lastStartedPhoto}\n`, reason);
});
process.on('warning', (w) => console.warn(`[WARN] ${w.name}: ${w.message}`));
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGABRT', 'SIGSEGV']) {
  try { process.on(sig, () => console.error(`\n[SIGNAL] ${sig} lastStarted=${lastStartedPhoto}`)); } catch {}
}

const args = process.argv.slice(2);
const flags = {
  dryRun: args.includes('--dry-run'),
  scanOnly: args.includes('--scan-only'),
  force: args.includes('--force'),
  forceNewAlbum: args.includes('--force-new-album'),
  album: (() => { const idx = args.indexOf('--album'); return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : null; })(),
  help: args.includes('--help') || args.includes('-h'),
};

if (flags.help) {
  console.log(`
Photo Portfolio Uploader
  node index.js                Upload all albums
  node index.js --dry-run      Preview what would be uploaded
  node index.js --scan-only    Scan and print manifest only
  node index.js --album "20250104 - WrestleKingdom 19"
  node index.js --force        Re-upload even if photos exist
  node index.js --force-new-album
                                Allow creating a new album even when an
                                existing album shares the same date
                                (otherwise treated as a possible rename —
                                see rename-album.js)
`);
  process.exit(0);
}

class ProgressTracker {
  constructor(totalAlbums, totalPhotos) {
    this.totalAlbums = totalAlbums; this.totalPhotos = totalPhotos;
    this.currentAlbum = 0; this.currentPhoto = 0;
    this.uploaded = 0; this.skipped = 0; this.failed = 0;
    this.startTime = Date.now(); this.errors = [];
  }
  albumStart(name, count) {
    this.currentAlbum++;
    this.currentAlbumName = name;
    this.albumPhotoCount = count; this.albumPhotoDone = 0;
    console.log(`\n━━ [${this.currentAlbum}/${this.totalAlbums}] ${name} (${count} photos) ━━`);
  }
  photoComplete(fileName, status, error) {
    this.currentPhoto++; this.albumPhotoDone++;
    const elapsed = ((Date.now() - this.startTime) / 1000).toFixed(0);
    const progress = `[${this.currentPhoto}/${this.totalPhotos}] (${this.albumPhotoDone}/${this.albumPhotoCount})`;
    // ETA calculation
    const elapsedSec = (Date.now() - this.startTime) / 1000;
    const avgPerPhoto = this.currentPhoto > 0 ? elapsedSec / this.currentPhoto : 0;
    const remaining = Math.round(avgPerPhoto * (this.totalPhotos - this.currentPhoto));
    const etaMin = Math.floor(remaining / 60);
    const etaSec = remaining % 60;
    const eta = remaining > 0 ? ` | ETA ${etaMin > 0 ? `${etaMin}m` : ''}${etaSec}s` : '';

    if (status === 'uploaded') {
      this.uploaded++;
      console.log(`  ✓ ${progress} ${fileName} — ${elapsed}s${eta}`);
    } else if (status === 'skipped') {
      this.skipped++;
      console.log(`  → ${progress} ${fileName} — 已跳過（已存在）${eta}`);
    } else {
      this.failed++;
      const reason = error || '未知錯誤';
      console.log(`  ✗ ${progress} ${fileName} — 失敗: ${reason}${eta}`);
    }
  }
  addError(album, file, err) { this.errors.push({ album, file, error: err.message || err }); }
  printSummary() {
    const elapsed = ((Date.now() - this.startTime) / 1000).toFixed(1);
    console.log(`\n── Upload complete ──`);
    console.log(`  Uploaded: ${this.uploaded}  Skipped: ${this.skipped}  Failed: ${this.failed}  Time: ${elapsed}s`);
    if (this.errors.length > 0) { console.log(`\nErrors:`); for (const e of this.errors) console.log(`  [${e.album}] ${e.file}: ${e.error}`); }
    console.log('');
  }
}

async function processAndUploadPhoto(albumSlug, photo, albumId, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const processed = await processImage(photo.absolutePath);
      const urls = await uploadImageVariants(albumSlug, photo.fileName, processed);
      const aspectCategory = classifyAspectRatio(processed.meta.originalWidth, processed.meta.originalHeight);
      await insertPhoto({
        albumId, fileName: photo.fileName, groupTag: photo.group,
        aspectRatio: processed.meta.aspectRatio, aspectCategory,
        width: processed.meta.originalWidth, height: processed.meta.originalHeight,
        blurHash: processed.meta.blurHash, urlOriginal: urls.original.url,
        urlThumbnail: urls.thumbnail.url, urlMedium: urls.medium.url, urlWebp: urls.webp.url,
        keyOriginal: urls.original.key, keyThumbnail: urls.thumbnail.key,
        keyMedium: urls.medium.key, keyWebp: urls.webp.key,
        fileSize: processed.original.size, sortOrder: photo.sortOrder,
      });
      return 'uploaded';
    } catch (err) {
      if (attempt < retries) { await new Promise(r => setTimeout(r, 1000 * (attempt + 1))); continue; }
      throw err;
    }
  }
}

async function processWithConcurrency(items, concurrency, fn) {
  const results = []; let index = 0;
  async function worker() { while (index < items.length) { const i = index++; results[i] = await fn(items[i], i); } }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

async function main() {
  console.log('Scanning photo directory...\n');

  let knownPhotoCounts = null;
  if (!flags.dryRun && !flags.scanOnly) {
    console.log('Initializing database schema...');
    await initializeSchema();
    console.log('Done.\n');
    knownPhotoCounts = await getAlbumPhotoCounts();
  } else {
    // Read-only lookup so the preview matches what a real run would do.
    try {
      knownPhotoCounts = await getAlbumPhotoCounts();
    } catch (err) {
      console.warn(`Database unavailable (${err.message}) — preview ignores what is already uploaded.\n`);
    }
  }

  const manifest = await scanPhotosDirectory(config.photosRootDir, { knownPhotoCounts, forceStat: flags.force });

  if (flags.album) {
    manifest.albums = manifest.albums.filter(a => a.folderName === flags.album || a.slug === flags.album);
    manifest.totalPhotos = manifest.albums.reduce((sum, a) => sum + a.photoCount, 0);
    if (manifest.albums.length === 0) { console.error(`Album not found: "${flags.album}"`); process.exit(1); }
  }

  printManifest(manifest);
  if (flags.scanOnly) { console.log('(scan-only mode)\n'); process.exit(0); }
  if (flags.dryRun) { console.log('(dry-run mode — run without --dry-run to upload)\n'); process.exit(0); }
  if (manifest.albums.length === 0) { console.log('No albums to upload.\n'); process.exit(0); }

  const progress = new ProgressTracker(manifest.albums.length, manifest.totalPhotos);

  for (const album of manifest.albums) {
    progress.albumStart(album.folderName, album.photoCount);

    if (album.alreadySynced && !flags.force) {
      console.log(`  (all ${album.photoCount} photos already synced — skipping)`);
      for (const photo of album.photos) progress.photoComplete(photo.fileName, 'skipped');
      continue;
    }

    let albumId, existed, existingCount;
    try {
      ({ id: albumId, existed, existingCount } = await findOrCreateAlbum({
        title: album.title, slug: album.slug, date: album.date,
        folderName: album.folderName, sortOrder: manifest.albums.indexOf(album),
        allowDateConflict: flags.forceNewAlbum,
      }));
    } catch (err) {
      if (err instanceof AlbumDateConflictError) {
        console.log(`  ✗ Skipped "${album.folderName}" — an existing album shares the same date:`);
        for (const c of err.conflicts) console.log(`      "${c.folder_name}" (slug: ${c.slug})`);
        console.log(`    If this folder was renamed from that album, run:`);
        console.log(`      node rename-album.js "${err.conflicts[0].folder_name}" "${album.folderName}"`);
        console.log(`    If it's genuinely a different album shot the same day, re-run with --force-new-album.`);
        progress.addError(album.folderName, '(album)', err);
        continue;
      }
      throw err;
    }
    if (existed) console.log(`  (album exists, ${existingCount} photos in DB)`);
    const existingPhotos = existed ? await getExistingPhotos(albumId) : new Set();

    await processWithConcurrency(album.photos, config.concurrency, async (photo) => {
      if (!flags.force && existingPhotos.has(photo.fileName)) { progress.photoComplete(photo.fileName, 'skipped'); return; }
      lastStartedPhoto = `${album.folderName}/${photo.fileName} (size=${photo.fileSize})`;
      fs.appendFileSync('upload-trace.log', `[${new Date().toISOString()}] START ${lastStartedPhoto}\n`);
      try {
        await processAndUploadPhoto(album.slug, photo, albumId);
        fs.appendFileSync('upload-trace.log', `[${new Date().toISOString()}] OK    ${photo.fileName}\n`);
        progress.photoComplete(photo.fileName, 'uploaded');
      } catch (err) {
        fs.appendFileSync('upload-trace.log', `[${new Date().toISOString()}] FAIL  ${photo.fileName}: ${err.message}\n`);
        progress.addError(album.folderName, photo.fileName, err);
        progress.photoComplete(photo.fileName, 'failed', err.message || String(err));
      }
    });
    await updateAlbumStats(albumId);
  }

  progress.printSummary();
  await closeDb();
}

main().catch(err => { console.error('\nFatal error:', err.message); process.exit(1); });
