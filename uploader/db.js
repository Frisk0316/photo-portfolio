import pg from 'pg';
import { config } from './config.js';
import { normalizeFolderName } from './scanner.js';

async function autoTranslate(text) {
  try {
    const { translate } = await import('google-translate-api-x');
    const result = await translate(text, { from: 'zh-TW', to: 'en' });
    return result.text || null;
  } catch {
    return null;
  }
}

const { Pool } = pg;
let pool = null;

function getPool() {
  if (!pool) pool = new Pool({ connectionString: config.databaseUrl });
  return pool;
}

export class AlbumDateConflictError extends Error {
  constructor(conflicts) {
    super(`Existing album(s) with the same date but a different folder name: ${conflicts.map(c => c.folder_name).join(', ')}`);
    this.name = 'AlbumDateConflictError';
    this.conflicts = conflicts;
  }
}

export async function initializeSchema() {
  const db = getPool();
  await db.query(`
    CREATE TABLE IF NOT EXISTS categories (
      id SERIAL PRIMARY KEY, name VARCHAR(200) NOT NULL, slug VARCHAR(200) NOT NULL UNIQUE,
      description TEXT, sort_order INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS albums (
      id SERIAL PRIMARY KEY, category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
      title VARCHAR(500) NOT NULL, slug VARCHAR(500) NOT NULL UNIQUE, description TEXT,
      shot_date DATE, folder_name VARCHAR(500), cover_photo_id INTEGER,
      photo_count INTEGER DEFAULT 0, is_published BOOLEAN DEFAULT false,
      sort_order INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS photos (
      id SERIAL PRIMARY KEY, album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
      file_name VARCHAR(500) NOT NULL, caption TEXT, group_tag VARCHAR(200),
      aspect_ratio REAL, aspect_category VARCHAR(20), width INTEGER, height INTEGER,
      blur_hash VARCHAR(100), url_original TEXT, url_thumbnail TEXT, url_small TEXT, url_medium TEXT, url_webp TEXT,
      key_original TEXT, key_thumbnail TEXT, key_small TEXT, key_medium TEXT, key_webp TEXT,
      file_size INTEGER, sort_order INTEGER DEFAULT 0, exif_data JSONB, created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (album_id, file_name)
    );
    CREATE INDEX IF NOT EXISTS idx_photos_album_id ON photos(album_id);
    CREATE INDEX IF NOT EXISTS idx_photos_sort_order ON photos(album_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_albums_slug ON albums(slug);
    CREATE INDEX IF NOT EXISTS idx_albums_category ON albums(category_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_albums_shot_date ON albums(shot_date DESC);
  `);
}

export async function findAlbumsBySameDate(date, excludeSlug) {
  const db = getPool();
  const result = await db.query('SELECT id, slug, title, folder_name FROM albums WHERE shot_date = $1 AND slug <> $2', [date, excludeSlug]);
  return result.rows;
}

// Match by folder name first: the slug may have been edited in the admin UI, in
// which case the slug derived from the folder name no longer finds the album.
export async function findExistingAlbum({ slug, folderName }) {
  const db = getPool();
  const { rows } = await db.query('SELECT id, slug, folder_name, photo_count FROM albums');
  const wanted = normalizeFolderName(folderName);
  return (wanted && rows.find(r => normalizeFolderName(r.folder_name) === wanted))
    || rows.find(r => r.slug === slug)
    || null;
}

export async function findOrCreateAlbum(albumData) {
  const db = getPool();
  const existing = await findExistingAlbum(albumData);
  if (existing) return { id: existing.id, existed: true, existingCount: existing.photo_count };

  if (!albumData.allowDateConflict) {
    const conflicts = await findAlbumsBySameDate(albumData.date, albumData.slug);
    if (conflicts.length > 0) throw new AlbumDateConflictError(conflicts);
  }

  const titleEn = await autoTranslate(albumData.title);
  const result = await db.query(
    `INSERT INTO albums (title, slug, shot_date, folder_name, sort_order, title_en) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [albumData.title, albumData.slug, albumData.date, albumData.folderName, albumData.sortOrder || 0, titleEn]
  );
  return { id: result.rows[0].id, existed: false, existingCount: 0 };
}

export async function insertPhoto(photoData) {
  const db = getPool();
  const result = await db.query(
    `INSERT INTO photos (album_id, file_name, group_tag, aspect_ratio, aspect_category, width, height, blur_hash,
      url_original, url_thumbnail, url_small, url_medium, url_webp,
      key_original, key_thumbnail, key_small, key_medium, key_webp,
      file_size, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) ON CONFLICT (album_id, file_name) DO NOTHING RETURNING id`,
    [photoData.albumId, photoData.fileName, photoData.groupTag, photoData.aspectRatio, photoData.aspectCategory,
     photoData.width, photoData.height, photoData.blurHash, photoData.urlOriginal, photoData.urlThumbnail,
     photoData.urlSmall || null, photoData.urlMedium, photoData.urlWebp, photoData.keyOriginal, photoData.keyThumbnail,
     photoData.keySmall || null,
     photoData.keyMedium, photoData.keyWebp, photoData.fileSize, photoData.sortOrder]
  );
  return result.rows[0]?.id || null;
}

export async function updateAlbumStats(albumId) {
  const db = getPool();
  await db.query(`
    UPDATE albums SET
      photo_count = (SELECT COUNT(*) FROM photos WHERE album_id = $1),
      cover_photo_id = COALESCE(cover_photo_id, (SELECT id FROM photos WHERE album_id = $1 ORDER BY sort_order LIMIT 1)),
      updated_at = NOW()
    WHERE id = $1
  `, [albumId]);
}

export async function getExistingPhotos(albumId) {
  const db = getPool();
  const result = await db.query('SELECT file_name FROM photos WHERE album_id = $1', [albumId]);
  return new Set(result.rows.map(r => r.file_name));
}

// Cheap lookup used to skip a full re-scan of albums that are already fully uploaded.
export async function getAlbumPhotoCounts() {
  const db = getPool();
  const { rows } = await db.query('SELECT slug, folder_name, photo_count FROM albums');
  return {
    byFolder: new Map(rows.filter(r => r.folder_name).map(r => [normalizeFolderName(r.folder_name), r.photo_count])),
    bySlug: new Map(rows.map(r => [r.slug, r.photo_count])),
  };
}

export async function findAlbumByFolderName(folderName) {
  const db = getPool();
  const result = await db.query('SELECT id, slug, title, folder_name, shot_date FROM albums WHERE folder_name = $1', [folderName]);
  return result.rows[0] || null;
}

export async function findAlbumBySlug(slug) {
  const db = getPool();
  const result = await db.query('SELECT id, slug, title, folder_name, shot_date FROM albums WHERE slug = $1', [slug]);
  return result.rows[0] || null;
}

// Metadata-only rename: repoints an existing album row at a renamed local folder
// without touching photos or R2 objects (their stored urls/keys keep working
// regardless of what the album's slug/title/folder_name are updated to).
export async function renameAlbumIdentity({ id, title, slug, folderName, date }) {
  const db = getPool();
  await db.query(
    'UPDATE albums SET title = $1, slug = $2, folder_name = $3, shot_date = $4, updated_at = NOW() WHERE id = $5',
    [title, slug, folderName, date, id]
  );
}

export async function closeDb() {
  if (pool) { await pool.end(); pool = null; }
}
