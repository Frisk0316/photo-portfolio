#!/usr/bin/env node
/**
 * rename-album.js
 * Repoints an already-uploaded album at a renamed local folder, without
 * re-scanning or re-uploading any photos.
 *
 * Why this exists: the uploader matches a local folder to its DB album by a
 * slug derived from the folder name (date + title). If you rename an album
 * folder after it's already been uploaded, a normal upload run computes a new
 * slug, fails to find the existing album, and re-uploads everything as a
 * duplicate. This tool updates the existing album row's title/slug/date/
 * folder_name directly. Photos are untouched — each photo's stored R2 URL
 * already points at wherever it was first uploaded and keeps working no
 * matter what the album's slug changes to.
 *
 * Usage:
 *   node rename-album.js "<old folder name>" "<new folder name>"   # dry run
 *   node rename-album.js "<old folder name>" "<new folder name>" --execute
 */
import { parseAlbumFolder } from './scanner.js';
import { findAlbumByFolderName, findAlbumBySlug, renameAlbumIdentity, closeDb } from './db.js';

const rawArgs = process.argv.slice(2);
const dryRun = !rawArgs.includes('--execute');
const [oldFolderName, newFolderName] = rawArgs.filter(a => a !== '--execute');

function usage() {
  console.log(`
Rename an already-uploaded album to match a renamed local folder.

Usage:
  node rename-album.js "<old folder name>" "<new folder name>"            (dry run)
  node rename-album.js "<old folder name>" "<new folder name>" --execute

  <old folder name>   The folder_name currently stored in the DB for this
                       album (matches what the folder was named when it was
                       first uploaded).
  <new folder name>   The folder's current name on disk. Must match the
                       YYYYMMDD or YYYYMMDD - Title pattern.

Without --execute this only prints what would change.
`);
}

async function main() {
  if (!oldFolderName || !newFolderName) {
    usage();
    process.exit(1);
  }

  const newParsed = parseAlbumFolder(newFolderName);
  if (!newParsed) {
    console.error(`"${newFolderName}" does not match the YYYYMMDD or YYYYMMDD - Title pattern.`);
    process.exit(1);
  }

  const oldParsed = parseAlbumFolder(oldFolderName);
  const album = (await findAlbumByFolderName(oldFolderName)) || (oldParsed ? await findAlbumBySlug(oldParsed.slug) : null);
  if (!album) {
    console.error(`No existing album found with folder_name "${oldFolderName}" (or a matching slug). Nothing to rename.`);
    await closeDb();
    process.exit(1);
  }

  if (album.slug !== newParsed.slug) {
    const conflict = await findAlbumBySlug(newParsed.slug);
    if (conflict && conflict.id !== album.id) {
      console.error(`Cannot rename: another album already uses slug "${newParsed.slug}" ("${conflict.folder_name}").`);
      await closeDb();
      process.exit(1);
    }
  }

  const oldDate = album.shot_date instanceof Date ? album.shot_date.toISOString().slice(0, 10) : album.shot_date;

  console.log('Rename plan:');
  console.log(`  Album id:    ${album.id}`);
  console.log(`  Title:       "${album.title}" -> "${newParsed.title}"`);
  console.log(`  Slug:        "${album.slug}" -> "${newParsed.slug}"`);
  console.log(`  Date:        ${oldDate} -> ${newParsed.date}`);
  console.log(`  Folder name: "${album.folder_name}" -> "${newFolderName}"`);
  if (album.slug !== newParsed.slug) {
    console.log('\n  Note: the slug is changing, so the album\'s public URL on the site changes too.');
    console.log('  Existing photos keep their current R2 URLs untouched — only album metadata is updated.');
  }

  if (dryRun) {
    console.log('\n(dry run — pass --execute to apply)');
    await closeDb();
    return;
  }

  await renameAlbumIdentity({
    id: album.id, title: newParsed.title, slug: newParsed.slug,
    folderName: newFolderName, date: newParsed.date,
  });
  console.log('\nDone.');
  await closeDb();
}

main().catch(err => { console.error('Fatal error:', err.message); process.exit(1); });
