import type { RadioCandidate } from './radioPick.js';
import * as cheerio from 'cheerio';
import fs from 'node:fs/promises';
import path from 'node:path';
import { matchesAllTokens, matchesNormalizedGame, normalizeGameKey, searchTokens } from '../searchQuery.js';
import type { SearchField, Track } from '../types.js';
import { parseSndhSubtuneCount, parseSndhTiming } from '../../src/utils/sndhTiming.js';
import {
  applyCoverYearHeuristic,
  classifyPathOrigin,
  ORIGIN_KIND_LABELS,
  type TrackOriginKind,
} from '../../src/utils/trackOrigin.js';
import { DATA_ROOT, PROJECT_ROOT } from '../paths.js';

const SNDH_BASE = 'https://sndh.atari.org';
const HEADER_BYTES = 4096;
const SEARCH_LIMIT = 80;
const EMPTY_SEARCH_LIMIT = 24;
const INDEX_BATCH = 48;

export interface SndhRecord {
  id: string;
  relativePath: string;
  absolutePath: string;
  title: string;
  artist: string;
  folderArtist: string;
  year?: string;
  game?: string;
  notes?: string;
  durationSeconds?: number;
  /** Subtunes in the SNDH header (`##nn`); omitted when 1. */
  subsongCount?: number;
  timestamp?: string;
  sizeBytes: number;
  originalGame: boolean;
  originKind: TrackOriginKind;
}

let indexPromise: Promise<SndhRecord[]> | null = null;

function archiveRoot(): string {
  const override = process.env.SNDH_ARCHIVE_DIR?.trim();
  if (override) {
    return path.resolve(PROJECT_ROOT, override);
  }
  return path.join(DATA_ROOT, 'sndh', 'sndh_lf');
}

function pathToId(relativePath: string): string {
  return Buffer.from(relativePath).toString('base64url');
}

function readTag(header: Buffer, name: string): string | undefined {
  const needle = Buffer.from(name);
  const start = header.indexOf(needle);
  if (start < 0) return undefined;
  const valueStart = start + needle.length;
  let end = valueStart;
  while (end < header.length && header[end] !== 0) end += 1;
  const value = header.subarray(valueStart, end).toString('latin1').trim();
  return value || undefined;
}

function folderArtistFrom(relativePath: string): string {
  const top = relativePath.split('/')[0] ?? 'Unknown';
  return top.replaceAll('_', ' ');
}

function isGamePath(relativePath: string): boolean {
  return /(^|\/)games?\//i.test(relativePath);
}

function toTrack(record: SndhRecord): Track {
  return {
    id: record.id,
    source: 'sndh',
    platform: 'atari',
    title: record.title,
    artist: record.artist,
    format: 'SNDH',
    sizeBytes: record.sizeBytes,
    game: record.game,
    notes: record.notes,
    year: record.year,
    durationSeconds: record.durationSeconds,
    subsongCount: record.subsongCount,
    timestamp: record.timestamp,
    originalGame: record.originalGame,
    originKind: record.originKind,
    streamUrl: `/api/stream/sndh/${record.id}`,
    detailUrl: `${SNDH_BASE}/`,
  };
}

async function listSndhFiles(root: string): Promise<string[]> {
  const files: string[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.sndh')) {
        files.push(full);
      }
    }
  }

  await walk(root);
  return files;
}

async function indexFile(root: string, absolutePath: string): Promise<SndhRecord | null> {
  const relativePath = path.relative(root, absolutePath).split(path.sep).join('/');
  const handle = await fs.open(absolutePath, 'r');
  try {
    const buf = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await handle.read(buf, 0, HEADER_BYTES, 0);
    const headerChunk = buf.subarray(0, bytesRead);
    const sndhAt = headerChunk.indexOf(Buffer.from('SNDH'));
    const header = sndhAt >= 0 ? headerChunk.subarray(sndhAt) : headerChunk;
    const folderArtist = folderArtistFrom(relativePath);
    const title = readTag(header, 'TITL') ?? path.parse(absolutePath).name.replaceAll('_', ' ');
    const artist = readTag(header, 'COMM') ?? folderArtist;
    const year = readTag(header, 'YEAR');
    const conv = readTag(header, 'CONV');
    const game = isGamePath(relativePath) ? title : undefined;
    const origin = classifyPathOrigin({
      relativePath,
      title,
      filename: path.basename(absolutePath),
      conv,
    });
    const notes =
      [
        year,
        game ? 'Game soundtrack' : undefined,
        origin.originalGame ? undefined : ORIGIN_KIND_LABELS[origin.originKind],
      ]
        .filter(Boolean)
        .join(' · ') || undefined;
    const timing = parseSndhTiming(new Uint8Array(headerChunk));
    const durationSeconds = timing.seconds ?? undefined;
    const rawSubsongs = parseSndhSubtuneCount(new Uint8Array(headerChunk));
    const subsongCount = rawSubsongs > 1 ? rawSubsongs : undefined;
    const stat = await handle.stat();

    return {
      id: pathToId(relativePath),
      relativePath,
      absolutePath,
      title,
      artist,
      folderArtist,
      year,
      game,
      notes,
      durationSeconds,
      subsongCount,
      timestamp: stat.mtime.toISOString(),
      sizeBytes: stat.size,
      originalGame: origin.originalGame,
      originKind: origin.originKind,
    };
  } finally {
    await handle.close();
  }
}

async function buildIndex(): Promise<SndhRecord[]> {
  const root = archiveRoot();
  try {
    const stat = await fs.stat(root);
    if (!stat.isDirectory()) return [];
  } catch {
    return [];
  }

  const files = await listSndhFiles(root);
  const records: SndhRecord[] = [];

  for (let i = 0; i < files.length; i += INDEX_BATCH) {
    const batch = files.slice(i, i + INDEX_BATCH);
    const indexed = await Promise.all(batch.map((file) => indexFile(root, file)));
    for (const record of indexed) {
      if (record) records.push(record);
    }
  }

  records.sort((a, b) => a.artist.localeCompare(b.artist) || a.title.localeCompare(b.title));
  applyCoverYearHeuristic(records);
  for (const record of records) {
    if (record.originalGame || !record.originKind || record.originKind === 'game') continue;
    const label = ORIGIN_KIND_LABELS[record.originKind];
    if (record.notes?.includes(label)) continue;
    record.notes = [record.notes, label].filter(Boolean).join(' · ') || label;
  }
  return records;
}

export function loadSndhIndex(): Promise<SndhRecord[]> {
  if (!indexPromise) {
    indexPromise = buildIndex();
  }
  return indexPromise;
}

export async function localSndhStats(): Promise<{ connected: boolean; count: number }> {
  const index = await loadSndhIndex();
  return { connected: index.length > 0, count: index.length };
}

function resolveIndexedPath(index: SndhRecord[], id: string): string | null {
  const record = index.find((entry) => entry.id === id);
  if (!record) return null;

  const root = archiveRoot();
  const resolved = path.resolve(record.absolutePath);
  const rootWithSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (resolved !== root && !resolved.startsWith(rootWithSep)) return null;
  return resolved;
}

export async function resolveSndhFilePath(id: string): Promise<string | null> {
  const index = await loadSndhIndex();
  return resolveIndexedPath(index, id);
}

export async function findLocalSndhByTitle(query: string): Promise<SndhRecord | null> {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const index = await loadSndhIndex();
  return (
    index.find((record) => record.title.toLowerCase() === q) ??
    index.find((record) => record.title.toLowerCase().includes(q)) ??
    null
  );
}

function recordHaystack(record: SndhRecord, field: SearchField): string {
  const pathText = record.relativePath.replaceAll(/[_\-/.]+/g, ' ');

  switch (field) {
    case 'author':
      return `${record.artist} ${record.folderArtist}`;
    case 'title':
      return record.title;
    case 'game':
      return `${record.game ?? ''} ${record.title} ${record.notes ?? ''} ${pathText}`;
    case 'any':
      return [
        record.title,
        record.artist,
        record.folderArtist,
        record.game,
        record.notes,
        record.year,
        pathText,
      ]
        .filter(Boolean)
        .join(' ');
    default: {
      const _exhaustive: never = field;
      throw new Error(`Unhandled search field: ${_exhaustive}`);
    }
  }
}

function scoreRecord(record: SndhRecord, query: string, field: SearchField): number {
  const tokens = searchTokens(query);
  if (tokens.length === 0) return 1;

  const phrase = normalizeGameKey(query);
  const phraseCompact = phrase.replace(/ /g, '');
  const title = normalizeGameKey(record.title);
  const artist = normalizeGameKey(record.artist);
  const folderArtist = normalizeGameKey(record.folderArtist);
  const game = normalizeGameKey(record.game ?? '');
  const titleCompact = title.replace(/ /g, '');
  const gameCompact = game.replace(/ /g, '');
  const haystack = recordHaystack(record, field);

  if (field === 'game' || field === 'any') {
    if (matchesNormalizedGame(query, record.game, record.title, record.notes)) {
      if (game === phrase || title === phrase || gameCompact === phraseCompact || titleCompact === phraseCompact) {
        return 100;
      }
      if (
        game.startsWith(phrase) ||
        title.startsWith(phrase) ||
        gameCompact.startsWith(phraseCompact) ||
        titleCompact.startsWith(phraseCompact)
      ) {
        return 92;
      }
      return 88;
    }
  }

  if (!matchesAllTokens(haystack, tokens)) return 0;

  if (
    title === phrase ||
    artist === phrase ||
    folderArtist === phrase ||
    game === phrase ||
    titleCompact === phraseCompact ||
    gameCompact === phraseCompact
  ) {
    return 100;
  }
  if (
    title.startsWith(phrase) ||
    artist.startsWith(phrase) ||
    folderArtist.startsWith(phrase) ||
    game.startsWith(phrase)
  ) {
    return 85;
  }
  if (title.includes(phrase) || artist.includes(phrase) || game.includes(phrase)) return 70;
  if (
    tokens.every(
      (token) =>
        title.includes(token) ||
        game.includes(token) ||
        titleCompact.includes(token) ||
        gameCompact.includes(token),
    )
  ) {
    return 60;
  }
  return 40;
}

function searchLocalIndex(index: SndhRecord[], query: string, field: SearchField): Track[] {
  const q = query.trim();
  const limit = q ? SEARCH_LIMIT : EMPTY_SEARCH_LIMIT;

  const ranked = index
    .map((record) => ({ record, score: scoreRecord(record, q, field) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.record.title.localeCompare(b.record.title));

  return ranked.slice(0, limit).map((entry) => toTrack(entry.record));
}

function extractGameLabel(title: string, notes?: string): string | undefined {
  const haystack = `${title} ${notes ?? ''}`.toLowerCase();
  if (!/(game|soundtrack|from the game|from the release)/i.test(haystack)) return undefined;
  const fromGame = (notes ?? '').match(/from (?:the )?game(?: of the same name)?[:\s]+([^.;]+)/i);
  if (fromGame?.[1]) return fromGame[1].trim();
  return title.trim() || undefined;
}

function isGameTrack(track: Track): boolean {
  const haystack = `${track.title} ${track.notes ?? ''} ${track.game ?? ''}`.toLowerCase();
  return /(game|soundtrack|from the game|from the release)/i.test(haystack);
}

function parseRow($: cheerio.CheerioAPI, row: cheerio.Element, artistOverride?: string): Track | null {
  const cells = $(row).find('td');
  if (cells.length < 4) return null;

  const titleLink = cells.find('a[href^="/?ID="], a[href^="?ID="]').first();
  if (!titleLink.length) return null;

  const href = titleLink.attr('href');
  const idMatch = href?.match(/ID=(\d+)/i);
  if (!idMatch) return null;

  const id = idMatch[1];
  const title = titleLink.text().trim();
  const artistLink = cells.find('a[href*="p=composer"]').first();
  const artist = artistOverride ?? (artistLink.text().trim() || 'Unknown');
  const notes = cells.last().text().trim();

  const game = extractGameLabel(title, notes);
  const looksLikeGame = Boolean(game) || isGameTrack({
    id,
    source: 'sndh',
    platform: 'atari',
    title,
    artist,
    format: 'SNDH',
    notes,
    game,
    streamUrl: '',
  });

  return {
    id,
    source: 'sndh',
    platform: 'atari',
    title: title || 'Untitled',
    artist,
    format: 'SNDH',
    notes: notes && notes !== title && notes !== artist ? notes : undefined,
    game,
    originalGame: looksLikeGame,
    originKind: looksLikeGame ? 'game' : 'cover',
    streamUrl: `/api/stream/sndh/${id}`,
    detailUrl: `${SNDH_BASE}/?ID=${id}`,
  };
}

function parseSearchResults(html: string, artistOverride?: string): Track[] {
  const $ = cheerio.load(html);
  const tracks: Track[] = [];

  $('table tr').each((_, row) => {
    const track = parseRow($, row, artistOverride);
    if (track) tracks.push(track);
  });

  return tracks;
}

function filterByField(tracks: Track[], query: string, field: SearchField): Track[] {
  const q = query.trim().toLowerCase();

  return tracks.filter((track) => {
    if (!q) {
      return field === 'game' ? isGameTrack(track) : true;
    }

    const title = track.title.toLowerCase();
    const artist = track.artist.toLowerCase();
    const notes = (track.notes ?? '').toLowerCase();
    const game = (track.game ?? '').toLowerCase();

    switch (field) {
      case 'author':
        return artist.includes(q);
      case 'title':
        return title.includes(q);
      case 'game':
        return title.includes(q) || game.includes(q) || notes.includes(q);
      case 'any':
        return title.includes(q) || artist.includes(q) || notes.includes(q) || game.includes(q);
      default: {
        const _exhaustive: never = field;
        throw new Error(`Unhandled search field: ${_exhaustive}`);
      }
    }
  });
}

async function fetchHtml(pathName: string, init?: RequestInit): Promise<string> {
  const response = await fetch(`${SNDH_BASE}${pathName}`, {
    ...init,
    headers: {
      'User-Agent': 'RetroMusicPlayer/1.0',
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) return '';
  return response.text();
}

async function searchRemoteSndh(query: string, field: SearchField): Promise<Track[]> {
  if (!query.trim()) {
    const recent = parseSearchResults(await fetchHtml('/'));
    return filterByField(recent, query, field).slice(0, 20);
  }

  if (field === 'author') {
    const composerHtml = await fetchHtml(`/?p=composer&name=${encodeURIComponent(query)}`);
    const composerTracks = parseSearchResults(composerHtml, query);
    if (composerTracks.length > 0) {
      return composerTracks.slice(0, 25);
    }
  }

  const body = new URLSearchParams({ searchword: query });
  const html = await fetchHtml('/?p=searchdone', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  const tracks = parseSearchResults(html);
  return filterByField(tracks, query, field).slice(0, 25);
}

export async function searchSndh(query: string, field: SearchField = 'any'): Promise<Track[]> {
  const index = await loadSndhIndex();
  if (index.length > 0) {
    return searchLocalIndex(index, query, field);
  }
  return searchRemoteSndh(query, field);
}

export async function getSndhTrack(id: string): Promise<Track | null> {
  const index = await loadSndhIndex();
  const local = index.find((record) => record.id === id);
  if (local) return toTrack(local);

  const html = await fetchHtml(`/?ID=${id}`);
  if (!html) return null;

  const $ = cheerio.load(html);
  const title =
    $('h2').first().text().trim() ||
    $('title').text().replace('SNDH Atari ST YM2149 collection', '').trim();
  const composerLink = $('a[href*="p=composer"]').first();
  const artist = composerLink.text().trim() || 'Unknown';

  return {
    id,
    source: 'sndh',
    platform: 'atari',
    title: title || `SNDH #${id}`,
    artist,
    format: 'SNDH',
    streamUrl: `/api/stream/sndh/${id}`,
    detailUrl: `${SNDH_BASE}/?ID=${id}`,
  };
}

export function sndhDownloadUrl(id: string): string {
  return `${SNDH_BASE}/dl.php?ID=${id}`;
}

export function sndhReferer(id: string): string {
  return `${SNDH_BASE}/?ID=${id}`;
}

/** Lightweight view of the whole index, for the radio draw. */
export async function listSndhCandidates(): Promise<RadioCandidate[]> {
  return (await loadSndhIndex()).map((r) => ({
    source: 'sndh',
    platform: 'atari',
    id: r.id,
    title: r.title,
    artist: r.artist,
    game: r.game,
    durationSeconds: r.durationSeconds,
    originalGame: r.originalGame,
  }));
}
