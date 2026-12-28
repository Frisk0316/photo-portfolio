import fs from 'fs/promises';
import path from 'path';
import { config } from './config.js';

const ALBUM_PATTERN = /^(\d{4})(\d{2})(\d{2})(?:\s*-\s*(.+))?$/;

export function parseAlbumFolder(folderName) {
  const match = folderName.match(ALBUM_PATTERN);
  if (!match) return null;
  const [, year, month, day, title] = match;
  const dateStr = `${year}-${month}-${day}`;
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) return null;
  const dateKey = `${year}${month}${day}`;
  const rawTitle = (title || '').trim();
  const effectiveTitle = rawTitle || dateKey;
  const slug = rawTitle ? `${dateKey}-${slugify(rawTitle)}` : dateKey;
  return {
    date: dateStr,
    year: parseInt(year),
    month: parseInt(month),
    day: parseInt(day),
    title: effectiveTitle,
    slug,
  };
}

// An album's slug can be edited in the admin UI, so it is not a stable identity.
// The local folder name is: compare it ignoring whitespace, case and full-width forms.
export function normalizeFolderName(name) {
  return (name || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

export function isSkippedAlbum(folderName) {
  const wanted = normalizeFolderName(folderName);
  return config.skipAlbums.some(name => normalizeFolderName(name) === wanted);
}

// `known` is the result of getAlbumPhotoCounts(): { byFolder, bySlug }.
// Returns the uploaded photo count, or undefined when the album is not in the DB.
function knownPhotoCount(known, folderName) {
  if (!known) return undefined;
  const byFolder = known.byFolder.get(normalizeFolderName(folderName));
  if (byFolder !== undefined) return byFolder;
  const parsed = parseAlbumFolder(folderName);
  return parsed ? known.bySlug.get(parsed.slug) : undefined;
}

function slugify(text) {
  return text.toLowerCase().replace(/[\s_]+/g, '-').replace(/[^\w\u4e00-\u9fff-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg']);

function isTargetImage(filename) {
  return IMAGE_EXTENSIONS.has(path.extname(filename).toLowerCase());
}

function getSkipFolderSet() {
  return new Set(config.skipFolderNames.map(n => n.trim().toLowerCase()));
}

async function collectImages(dir, basePath = dir, images = [], skipSet = getSkipFolderSet()) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const sorted = entries.sort((a, b) => {
    if (a.isDirectory() && !b.isDirectory()) return 1;
    if (!a.isDirectory() && b.isDirectory()) return -1;
    return a.name.localeCompare(b.name, 'zh-Hant');
  });
  for (const entry of sorted) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipSet.has(entry.name.trim().toLowerCase())) continue;
      await collectImages(fullPath, basePath, images, skipSet);
    } else if (isTargetImage(entry.name)) {
      const relativePath = path.relative(basePath, fullPath);
      const subFolder = path.dirname(relativePath);
      images.push({
        absolutePath: fullPath,
        fileName: entry.name,
        group: subFolder === '.' ? null : path.basename(subFolder),
        sortOrder: images.length,
      });
    }
  }
  return images;
}

async function scanAlbumFolder(folderName, folderPath, manifest, options = {}) {
  const { knownPhotoCounts = null, forceStat = false } = options;
  const parsed = parseAlbumFolder(folderName);
  if (!parsed) {
    manifest.skippedFolders.push({ name: folderName, reason: 'Does not match YYYYMMDD or YYYYMMDD - Title format' });
    return;
  }

  if (isSkippedAlbum(folderName)) {
    manifest.skippedFolders.push({ name: folderName, reason: 'Listed in SKIP_ALBUMS' });
    return;
  }

  let images;
  try {
    images = await collectImages(folderPath);
  } catch (err) {
    manifest.errors.push({ path: folderPath, error: `Failed to scan: ${err.message}` });
    return;
  }

  if (images.length === 0) {
    manifest.skippedFolders.push({ name: folderName, reason: 'Album folder contains no images' });
    return;
  }

  // If this album is already fully uploaded (same photo count as DB), skip the
  // per-file fs.stat pass below — file size here is only used for reporting/logs,
  // never persisted, so it's pure waste to re-stat thousands of old, unchanged
  // photos on every run.
  const alreadySynced = !forceStat && knownPhotoCount(knownPhotoCounts, folderName) === images.length;

  const imagesWithSize = alreadySynced
    ? images.map(img => ({ ...img, fileSize: 0 }))
    : await Promise.all(
        images.map(async (img) => {
          try {
            const stat = await fs.stat(img.absolutePath);
            return { ...img, fileSize: stat.size };
          } catch {
            return { ...img, fileSize: 0 };
          }
        })
      );

  const groups = [...new Set(imagesWithSize.map(i => i.group).filter(Boolean))];

  manifest.albums.push({
    folderName,
    ...parsed,
    editedFolderPath: folderPath,
    photos: imagesWithSize,
    photoCount: imagesWithSize.length,
    totalSize: imagesWithSize.reduce((sum, i) => sum + i.fileSize, 0),
    groups,
    alreadySynced,
  });
  manifest.totalPhotos += imagesWithSize.length;
}

// A dated folder that holds dated sub-folders is ambiguous: it may be one album
// (a trip uploaded as a whole) or just a container of separate albums. What is
// already in the DB decides: it is a container only when the folder itself was
// never uploaded but at least one of its sub-folders was.
async function findUploadedChildAlbums(folderName, folderPath, known) {
  if (!known || !parseAlbumFolder(folderName) || knownPhotoCount(known, folderName) !== undefined) return null;
  let entries;
  try {
    entries = await fs.readdir(folderPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const children = entries.filter(e => e.isDirectory() && parseAlbumFolder(e.name)).map(e => e.name);
  if (!children.some(name => knownPhotoCount(known, name) !== undefined)) return null;
  return children.sort((a, b) => b.localeCompare(a));
}

// options.rootIsAlbum: the caller picked rootDir itself as an album, so dated
// sub-folders alone do not turn it into a container.
export async function scanPhotosDirectory(rootDir = config.photosRootDir, options = {}) {
  const manifest = {
    scannedAt: new Date().toISOString(),
    rootDir,
    albums: [],
    totalPhotos: 0,
    skippedFolders: [],
    errors: [],
  };

  const rootFolderName = path.basename(rootDir);

  let rootEntries;
  try {
    rootEntries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch (err) {
    manifest.errors.push({ path: rootDir, error: `Cannot read root directory: ${err.message}` });
    return manifest;
  }

  const childFolders = rootEntries.filter(e => e.isDirectory());
  const hasChildAlbumFolders = childFolders.some(e => parseAlbumFolder(e.name));

  // If any child folder matches the album pattern, treat rootDir as a container.
  // Otherwise, if rootDir's own name matches, treat rootDir itself as a single album.
  // A root that was already uploaded as one album stays one album.
  const known = options.knownPhotoCounts;
  const rootIsAlbum = knownPhotoCount(known, rootFolderName) !== undefined
    || (options.rootIsAlbum && !(await findUploadedChildAlbums(rootFolderName, rootDir, known)));
  if ((!hasChildAlbumFolders || rootIsAlbum) && parseAlbumFolder(rootFolderName)) {
    await scanAlbumFolder(rootFolderName, rootDir, manifest, options);
    return manifest;
  }

  const sortedChildren = childFolders.sort((a, b) => b.name.localeCompare(a.name));
  for (const folder of sortedChildren) {
    const folderPath = path.join(rootDir, folder.name);
    const childAlbums = await findUploadedChildAlbums(folder.name, folderPath, known);
    if (childAlbums) {
      for (const name of childAlbums) await scanAlbumFolder(name, path.join(folderPath, name), manifest, options);
      continue;
    }
    await scanAlbumFolder(folder.name, folderPath, manifest, options);
  }

  return manifest;
}

export function printManifest(manifest) {
  const { albums, totalPhotos, skippedFolders, errors } = manifest;
  console.log('\n══════════════════════════════════════════════════');
  console.log('  Photo Upload Scanner Report');
  console.log('══════════════════════════════════════════════════\n');
  console.log(`Root: ${manifest.rootDir}`);
  console.log(`Scanned at: ${manifest.scannedAt}\n`);
  console.log(`── Albums found: ${albums.length} ──\n`);
  for (const album of albums) {
    const sizeMB = (album.totalSize / (1024 * 1024)).toFixed(1);
    console.log(`  [${album.folderName}]`);
    console.log(`     Date: ${album.date}  |  Title: ${album.title}`);
    console.log(`     Photos: ${album.photoCount}  |  ${album.alreadySynced ? 'already uploaded' : `Size: ${sizeMB} MB`}`);
    if (album.groups.length > 0) console.log(`     Groups: ${album.groups.join(', ')}`);
    const sample = album.photos.slice(0, 3);
    for (const photo of sample) {
      const groupTag = photo.group ? ` [${photo.group}]` : '';
      console.log(`       - ${photo.fileName}${groupTag}`);
    }
    if (album.photos.length > 3) console.log(`       ... and ${album.photos.length - 3} more`);
    console.log('');
  }
  const totalSizeMB = albums.reduce((sum, a) => sum + a.totalSize, 0) / (1024 * 1024);
  console.log(`── Total: ${albums.length} albums, ${totalPhotos} photos, ${totalSizeMB.toFixed(1)} MB ──\n`);
  if (skippedFolders.length > 0) {
    console.log(`── Skipped: ${skippedFolders.length} folders ──\n`);
    for (const skip of skippedFolders) console.log(`  Skip: ${skip.name} — ${skip.reason}`);
    console.log('');
  }
  if (errors.length > 0) {
    console.log(`── Errors: ${errors.length} ──\n`);
    for (const err of errors) console.log(`  Error: ${err.path} — ${err.error}`);
    console.log('');
  }
}
