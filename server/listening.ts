/** Listening memory, kept on this Mac next to prefs.json. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { prefsFilePath } from './prefs.js';
import type { Track } from './types.js';

export type ListenKind = 'play' | 'skip' | 'broken';
export type ListenEntry = { key: string; artist: string; game?: string; at: number; track: Track };
export type Listening = Record<'plays' | 'skips' | 'broken', ListenEntry[]>;

const MAX_PLAYS = 3000;
const MAX_OTHER = 3000;

const filePath = (): string => path.join(path.dirname(prefsFilePath()), 'listening.json');

export async function readListening(): Promise<Listening> {
  try {
    const raw = JSON.parse(await fs.readFile(filePath(), 'utf8')) as Partial<Listening>;
    return { plays: raw.plays ?? [], skips: raw.skips ?? [], broken: raw.broken ?? [] };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
    return { plays: [], skips: [], broken: [] };
  }
}

/** Writes are chained so two quick events cannot overwrite each other. */
let queue: Promise<unknown> = Promise.resolve();

export function recordListen(kind: ListenKind, track: Track): Promise<void> {
  const next = queue.then(async () => {
    const data = await readListening();
    const list = kind === 'play' ? 'plays' : kind === 'skip' ? 'skips' : 'broken';
    const key = `${track.source}:${track.id}`;
    const entry = { key, artist: track.artist, game: track.game, at: Date.now(), track };
    data[list] = [entry, ...data[list].filter((e) => e.key !== key)].slice(
      0,
      list === 'plays' ? MAX_PLAYS : MAX_OTHER,
    );
    await fs.mkdir(path.dirname(filePath()), { recursive: true });
    await fs.writeFile(filePath(), JSON.stringify(data), 'utf8');
  });
  queue = next.catch(() => undefined);
  return next;
}
