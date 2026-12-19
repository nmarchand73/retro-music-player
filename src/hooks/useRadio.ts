import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchHistory, fetchRadioTrack, reportListen, type ListenKind } from '../api';
import type { Track } from '../types';
import { trackKey } from '../utils/trackKey';
import type { useMusicPlayer } from './useMusicPlayer';

/** A pass shorter than this means "not for me"; past it, the track counts as heard. */
const HEARD_MS = 20_000;
const MIN_TRACK_SECONDS = 30;
const UNKNOWN_DURATION_CAP_MS = 4 * 60_000;
const SILENCE_MS = 8_000;
const MAX_FAILURES = 5;
const TICK_MS = 500;

type Player = ReturnType<typeof useMusicPlayer>;

function isSilent(analyser: AnalyserNode, buffer: Uint8Array<ArrayBuffer>): boolean {
  analyser.getByteTimeDomainData(buffer);
  return buffer.every((v) => Math.abs(v - 128) <= 1);
}

export function useRadio(player: Player, machines: string, favorites: readonly Track[]) {
  const [active, setActive] = useState(false);
  const [reason, setReason] = useState<{ key: string; text: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [history, setHistory] = useState<Track[]>([]);

  const latest = useRef({ player, machines, favorites, active });
  latest.current = { player, machines, favorites, active };

  const queued = useRef<Track[]>([]);
  const cursor = useRef(-1);
  const busy = useRef(false);
  const session = useRef(0);
  const failures = useRef(0);
  const listen = useRef({ key: '', ms: 0, silentMs: 0, heardSound: false, recorded: false });

  const record = useCallback((kind: ListenKind, track: Track) => {
    void reportListen(kind, track)
      .then(() => fetchHistory())
      .then(setHistory)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    void fetchHistory().then(setHistory).catch(() => undefined);
  }, []);

  const stop = useCallback(() => {
    session.current += 1;
    busy.current = false;
    latest.current.active = false;
    setActive(false);
    setReason(null);
  }, []);

  const playQueued = useCallback((index: number) => {
    const track = queued.current[index];
    if (!track) return;
    cursor.current = index;
    void latest.current.player.playTrack(track);
  }, []);

  const advance = useCallback(async () => {
    if (!latest.current.active || busy.current) return;
    if (cursor.current < queued.current.length - 1) {
      playQueued(cursor.current + 1);
      return;
    }
    busy.current = true;
    const mine = session.current;
    try {
      const { machines: enabled, favorites: liked } = latest.current;
      const pick = await fetchRadioTrack(enabled, liked, queued.current.map(trackKey));
      if (mine !== session.current) return;
      queued.current.push(pick.track);
      setReason({ key: trackKey(pick.track), text: pick.reason });
      playQueued(queued.current.length - 1);
    } catch (error) {
      if (mine !== session.current) return;
      setNotice(error instanceof Error ? error.message : 'Radio failed');
      stop();
    } finally {
      if (mine === session.current) busy.current = false;
    }
  }, [playQueued, stop]);

  const start = useCallback(() => {
    session.current += 1;
    busy.current = false;
    failures.current = 0;
    queued.current = [];
    cursor.current = -1;
    latest.current.active = true;
    setNotice(null);
    setActive(true);
    void advance();
  }, [advance]);

  /** The listener moved on: remember a quick pass as "not for me". */
  const pass = useCallback(() => {
    const track = latest.current.player.currentTrack;
    const state = listen.current;
    if (!latest.current.active || !track || state.recorded || state.ms >= HEARD_MS) return;
    state.recorded = true;
    record('skip', track);
  }, [record]);

  const next = useCallback(() => {
    pass();
    void advance();
  }, [advance, pass]);

  const previous = useCallback(() => playQueued(cursor.current - 1), [playQueued]);

  const { setOnEnded } = player;
  useEffect(() => {
    if (!active) return;
    setOnEnded(() => void advance());
    return () => setOnEnded(null);
  }, [active, advance, setOnEnded]);

  // Unreadable file: remember it and move on, unless everything fails.
  const failedKey = player.status === 'error' && player.currentTrack ? trackKey(player.currentTrack) : null;
  useEffect(() => {
    const track = latest.current.player.currentTrack;
    if (!failedKey || !latest.current.active || !track) return;
    record('broken', track);
    failures.current += 1;
    if (failures.current >= MAX_FAILURES) {
      setNotice('Radio stopped: several tracks in a row failed to play');
      stop();
      return;
    }
    void advance();
  }, [advance, failedKey, record, stop]);

  // Listening clock, plus the short / silent / endless guards while the radio runs.
  useEffect(() => {
    let buffer: Uint8Array<ArrayBuffer> | null = null;
    const timer = window.setInterval(() => {
      const { player: p, active: radio } = latest.current;
      const track = p.currentTrack;
      if (!track) return;
      const key = trackKey(track);
      if (listen.current.key !== key) {
        listen.current = { key, ms: 0, silentMs: 0, heardSound: false, recorded: false };
      }
      if (p.status !== 'playing') return;
      const state = listen.current;
      state.ms += TICK_MS;

      if (p.analyser && !state.heardSound) {
        if (!buffer || buffer.length !== p.analyser.fftSize) {
          buffer = new Uint8Array(p.analyser.fftSize);
        }
        if (isSilent(p.analyser, buffer)) state.silentMs += TICK_MS;
        else state.heardSound = true;
      }

      const knownDuration = Number.isFinite(p.duration) && p.duration > 0;
      const silent = !state.heardSound && state.silentMs >= SILENCE_MS;
      const tooShort = radio && knownDuration && p.duration < MIN_TRACK_SECONDS;

      if (!state.recorded && state.ms >= HEARD_MS && !silent) {
        state.recorded = true;
        failures.current = 0;
        record('play', track);
      }
      if (!radio) return;
      if (silent || tooShort || (!knownDuration && state.ms >= UNKNOWN_DURATION_CAP_MS)) {
        if (silent || tooShort) record('broken', track);
        state.ms = 0;
        void advance();
      }
    }, TICK_MS);
    return () => window.clearInterval(timer);
  }, [advance, record]);

  return {
    active,
    notice,
    history,
    reason: active && player.currentTrack && reason?.key === trackKey(player.currentTrack) ? reason.text : null,
    hasPrevious: cursor.current > 0,
    start,
    stop,
    next,
    previous,
    pass,
  };
}
