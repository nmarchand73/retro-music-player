/**
 * Radio draw: pure logic, no I/O. 70 % close to what you liked (same composer or
 * game), 30 % anywhere. Nothing heard in the last 30 days, nothing you skipped.
 */
export type RadioPlatform = 'amiga' | 'atari' | 'cpc' | 'c64' | 'arcade';

export interface RadioCandidate {
  source: 'sndh' | 'amiga' | 'cpc' | 'c64' | 'vgm';
  platform: RadioPlatform;
  id: string;
  title: string;
  artist: string;
  game?: string;
  durationSeconds?: number;
  originalGame: boolean;
}

export interface ListenedRef {
  key: string;
  artist: string;
  game?: string;
}

export interface PlayRef extends ListenedRef {
  at: number;
}

export interface RadioContext {
  platforms: readonly string[];
  favorites: readonly ListenedRef[];
  plays: readonly PlayRef[];
  skips: readonly ListenedRef[];
  broken: readonly PlayRef[];
  /** Keys already queued this session. */
  exclude: readonly string[];
  /** Cold-start seeds (Top Games titles). */
  topGames: readonly string[];
  now: number;
}

export interface RadioPick {
  candidate: RadioCandidate;
  reason: string;
}

const CLOSE_SHARE = 0.7;
const MIN_SECONDS = 30;
const REPEAT_WINDOW_MS = 30 * 24 * 3600 * 1000;
const SKIPS_BEFORE_DEMOTION = 3;
const DEMOTED_KEEP = 0.3;

export const candidateKey = (c: { source: string; id: string }): string => `${c.source}:${c.id}`;

export function normalizeName(value: string | undefined): string {
  const name = (value ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return /^(unknown|various|n a|)( artist| composer)?$/.test(name) ? '' : name;
}

function pickOne<T>(items: readonly T[], rnd: () => number): T {
  return items[Math.floor(rnd() * items.length)]!;
}

export function pickRadioTrack(
  candidates: readonly RadioCandidate[],
  ctx: RadioContext,
  rnd: () => number = Math.random,
): RadioPick | null {
  const since = ctx.now - REPEAT_WINDOW_MS;
  const blocked = new Set<string>(ctx.exclude);
  for (const p of ctx.plays) if (p.at >= since) blocked.add(p.key);
  for (const p of ctx.broken) if (p.at >= since) blocked.add(p.key);
  for (const s of ctx.skips) blocked.add(s.key);

  const skipCount = new Map<string, number>();
  for (const s of ctx.skips) {
    const composer = normalizeName(s.artist);
    if (composer) skipCount.set(composer, (skipCount.get(composer) ?? 0) + 1);
  }

  const platforms = new Set(ctx.platforms);
  const eligible = candidates.filter(
    (c) =>
      platforms.has(c.platform) &&
      c.originalGame &&
      !(c.durationSeconds != null && c.durationSeconds < MIN_SECONDS) &&
      !blocked.has(candidateKey(c)),
  );
  if (eligible.length === 0) return null;

  // Composers and games you liked (favorites first, then what you let play).
  const skipped = new Set(ctx.skips.map((s) => s.key));
  const liked = [...ctx.favorites, ...ctx.plays].filter((t) => !skipped.has(t.key));
  const composers = new Set(liked.map((t) => normalizeName(t.artist)).filter(Boolean));
  const games = new Set(liked.map((t) => normalizeName(t.game)).filter(Boolean));
  const top = new Set(ctx.topGames.map(normalizeName).filter(Boolean));
  const coldStart = composers.size === 0 && games.size === 0;

  // Group by reason, then draw a group first so prolific composers do not dominate.
  const groups = new Map<string, { label: string; items: RadioCandidate[] }>();
  const add = (group: string, label: string, c: RadioCandidate) => {
    const entry = groups.get(group);
    if (entry) entry.items.push(c);
    else groups.set(group, { label, items: [c] });
  };
  for (const c of eligible) {
    const composer = normalizeName(c.artist);
    const game = normalizeName(c.game);
    if (game && games.has(game)) add(`g:${game}`, `Parce que tu aimes ${c.game}`, c);
    else if (composer && composers.has(composer)) add(`c:${composer}`, `Parce que tu aimes ${c.artist}`, c);
    else if (coldStart) {
      const name = top.has(game) ? game : top.has(normalizeName(c.title)) ? normalizeName(c.title) : '';
      if (name) add(`t:${name}`, 'Un classique du Top Games', c);
    }
  }

  let pick: RadioPick | null = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const close = groups.size > 0 && (coldStart || rnd() < CLOSE_SHARE);
    if (close) {
      const group = pickOne([...groups.values()], rnd);
      pick = { candidate: pickOne(group.items, rnd), reason: group.label };
    } else {
      pick = { candidate: pickOne(eligible, rnd), reason: 'Découverte au hasard' };
    }
    const composer = normalizeName(pick.candidate.artist);
    const demoted = (skipCount.get(composer) ?? 0) >= SKIPS_BEFORE_DEMOTION;
    if (!demoted || rnd() < DEMOTED_KEEP) break;
  }
  return pick;
}
