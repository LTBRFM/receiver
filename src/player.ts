// ---------------------------------------------------------------------------
// player.ts — shared player core.
//
// One source of truth for engine state, volume arbitration and engine events,
// so that every face (default receiver, vintage 80s, …) wires against the
// same model instead of duplicating IPC plumbing.
//
// Volume arbitration: the engine level is userVolume × signalFactor. The
// default face keeps signalFactor at 1; the vintage face scales it with the
// tuning-needle signal strength so the stream fades in under the static.
// ---------------------------------------------------------------------------

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type EngineState = "standby" | "tuning" | "live" | "error";

// ---- metadata ---------------------------------------------------------------
//
// Mirrors the payloads the Rust engine emits, which in turn mirror the
// station's in-band ICY contract (music-db docs/player-stream-metadata-api.md).
// The engine releases these in step with the audio, so `playheadMs` is the
// station timeline position of what is being heard *right now* — anchor on it
// and interpolate to run a countdown without any clock sync.

export interface Segment {
  kind: string;
  id: string;
  artist?: string;
  title?: string;
  startMs: number;
  durationMs: number;
}

export interface Programme {
  id: string;
  name: string;
  showTitle?: string;
  dj?: string;
}

export interface Station {
  name: string;
  description: string;
  genre: string;
  url: string;
  bitrateKbps: number;
}

export interface Metadata {
  title: string;
  /** track | jingle | talk | off | hb */
  kind: string;
  seq: number;
  playheadMs: number;
  itemId: string;
  station?: Station;
  programme?: Programme;
  now?: Segment;
  next: Segment[];
  talk: { id: string; startMs: number; durationMs: number; dj?: string; fromChat?: boolean }[];
  jingles: { id: string; startMs: number; durationMs: number; role: string; name?: string }[];
  /** The schedule was dropped to fit the block's byte cap — the lists are empty
   *  because we were not told, not because nothing is coming up. */
  scheduleTruncated: boolean;
}

export interface SyncInfo {
  lagMs: number | null;
  excessMs: number | null;
  bufferMs: number;
  bufferBytes: number;
  bitrateKbps: number;
  targetMs: number;
  ceilingMs: number;
  state: string;
  action: string;
  droppedMs: number;
  catchups: number;
  reconnects: number;
}

export const DEFAULT_URL = "https://stream.ltbr.fm/live";
/** The same programme without the presenters — jingles and music only. */
export const NODJ_URL = "https://stream.ltbr.fm/live-nodj";

/** A classified failure: `code` picks a short indicator text, `message` is
 *  the full story for a tooltip. Codes come from the engine: device, connect,
 *  timeout, http, dropped, network, decode, offair (the station's source is
 *  down and the engine is waiting for it to return). */
export interface Fault {
  code: string;
  message: string;
}

/** Which mount the engine has on air (or is bringing in). */
export interface SourceInfo {
  url: string;
  phase: "switching" | "live" | "failed";
  reason?: string;
  aligned?: boolean;
  confidence?: number;
  sampleRate?: number;
}

// Fire-and-forget command helper — the engine is authoritative, so a failed
// command must never take down the UI.
export function cmd(name: string, args?: Record<string, unknown>): void {
  invoke(name, args).catch((e) => console.error(`cmd ${name} failed:`, e));
}

// ---- observable state -------------------------------------------------------

type StateCb = (s: EngineState, message?: string) => void;
type TitleCb = (title: string) => void;
type SpectrumCb = (bars: number[]) => void;
type FaultCb = (fault: Fault | null) => void;
type MuteCb = (muted: boolean) => void;
type MetaCb = (m: Metadata) => void;
type SyncCb = (s: SyncInfo) => void;
type NoDjCb = (on: boolean, switching: boolean) => void;
type SourceCb = (s: SourceInfo) => void;

const stateCbs: StateCb[] = [];
const titleCbs: TitleCb[] = [];
const spectrumCbs: SpectrumCb[] = [];
const faultCbs: FaultCb[] = [];
const muteCbs: MuteCb[] = [];
const metaCbs: MetaCb[] = [];
const syncCbs: SyncCb[] = [];
const noDjCbs: NoDjCb[] = [];
const sourceCbs: SourceCb[] = [];

let engineState: EngineState = "standby";
let nowPlaying = "";
let metadata: Metadata | null = null;
let station: Station | null = null;
/** Anchor for interpolating the station timeline between blocks. */
let anchor: { playheadMs: number; at: number } | null = null;
let userVolume = 0.8;
let signalFactor = 1;
let muted = false;
let fault: Fault | null = null;
let sampleRate = 0;
let bitrateKbps = 0;

export function onState(cb: StateCb) { stateCbs.push(cb); }
export function onNowPlaying(cb: TitleCb) { titleCbs.push(cb); }
export function onSpectrum(cb: SpectrumCb) { spectrumCbs.push(cb); }
export function onFault(cb: FaultCb) { faultCbs.push(cb); }
export function onMuteChange(cb: MuteCb) { muteCbs.push(cb); }
export function onMetadata(cb: MetaCb) { metaCbs.push(cb); }
export function onSync(cb: SyncCb) { syncCbs.push(cb); }
export function onNoDjChange(cb: NoDjCb) { noDjCbs.push(cb); }
export function onSource(cb: SourceCb) { sourceCbs.push(cb); }

export function getState(): EngineState { return engineState; }
export function getNowPlaying(): string { return nowPlaying; }
export function getUserVolume(): number { return userVolume; }
export function getMuted(): boolean { return muted; }
export function getMetadata(): Metadata | null { return metadata; }
export function getStation(): Station | null { return station; }
export function getFault(): Fault | null { return fault; }
/** Stream sample rate in Hz (0 until on air) and measured bitrate in kbps. */
export function getSampleRate(): number { return sampleRate; }
export function getBitrateKbps(): number { return bitrateKbps; }

// ---- DJ / no-DJ source -------------------------------------------------------
//
// One preference shared by every face. Off air it just decides which mount
// the next Play opens; on air it asks the engine for a seamless switch and
// stays "switching" until the engine confirms which mount it landed on — the
// engine is authoritative, so a failed switch snaps the toggle back.

const NODJ_KEY = "ltbrfm.nodj";
let noDj = savedNoDj();
let switching = false;

function savedNoDj(): boolean {
  try {
    return localStorage.getItem(NODJ_KEY) === "1";
  } catch {
    return false;
  }
}

function notifyNoDj() {
  for (const cb of noDjCbs) cb(noDj, switching);
}

export function getNoDj(): boolean { return noDj; }
export function isSwitching(): boolean { return switching; }

/** The mount the listener has asked for. */
export function currentUrl(): string {
  return noDj ? NODJ_URL : DEFAULT_URL;
}

export function setNoDj(on: boolean) {
  if (on === noDj) return;
  noDj = on;
  try {
    localStorage.setItem(NODJ_KEY, on ? "1" : "0");
  } catch {
    /* private mode — the choice just won't persist */
  }
  if (engineState === "live" || engineState === "tuning") {
    switching = true;
    cmd("switch", { url: currentUrl() });
  }
  notifyNoDj();
}

/** Where the listener is on the station's timeline, interpolated forward from
 *  the last block. Null until one has arrived. */
export function timelineMs(): number | null {
  if (!anchor) return null;
  return anchor.playheadMs + (Date.now() - anchor.at);
}

function emitState(s: EngineState, message?: string) {
  engineState = s;
  for (const cb of stateCbs) cb(s, message);
}

// ---- transport ---------------------------------------------------------------

export function play(url: string = currentUrl()) {
  if (fault) setFault(null);
  emitState("tuning", "acquiring…");
  cmd("play", { url });
}

export function pause() {
  cmd("pause");
  if (fault) setFault(null);
  emitState("standby", "paused");
}

export function stop() {
  cmd("stop");
  if (fault) setFault(null);
  nowPlaying = "";
  metadata = null;
  anchor = null;
  emitState("standby");
}

// ---- volume / mute -----------------------------------------------------------

function pushVolume() {
  cmd("set_volume", { level: userVolume * signalFactor });
}

/** The listener-facing volume (0..1) — knob or fader position. */
export function setUserVolume(v: number) {
  userVolume = Math.max(0, Math.min(1, v));
  pushVolume();
}

/** Tuning attenuation (0..1). 1 = full carrier lock; faces off-station fade
 *  the stream under the static by lowering this. */
export function setSignalFactor(f: number) {
  let nf = Math.max(0, Math.min(1, f));
  if (nf < 0.005) nf = 0;
  if (nf > 0.995) nf = 1;
  if (Math.abs(nf - signalFactor) < 0.005) return; // don't flood the IPC
  signalFactor = nf;
  pushVolume();
}

export function setMuted(m: boolean) {
  muted = m;
  cmd("set_mute", { muted: m });
  for (const cb of muteCbs) cb(m);
}

// ---- engine events -----------------------------------------------------------

interface StateEvent {
  state: EngineState;
  message?: string;
  code?: string;
}

function setFault(f: Fault | null) {
  fault = f;
  for (const cb of faultCbs) cb(f);
}

export function initPlayer() {
  listen<StateEvent>("state", (e) => {
    const { state, message, code } = e.payload;
    // A fault stands while the engine is reconnecting ("tuning" after a
    // drop) — only a carrier, or the listener stopping, clears it.
    if (state === "error") {
      setFault({ code: code ?? "error", message: message ?? "Error" });
    } else if (state === "live" || state === "standby") {
      if (fault) setFault(null);
    }
    emitState(state, message);
  });

  listen<Fault>("fault", (e) => {
    setFault(e.payload);
  });

  listen<SourceInfo>("source", (e) => {
    const s = e.payload;
    if (s.sampleRate) sampleRate = s.sampleRate;
    if (s.phase === "switching") {
      switching = true;
    } else {
      switching = false;
      // The engine says what is actually on air; follow it.
      const on = s.url === NODJ_URL;
      if (on !== noDj) {
        noDj = on;
        try {
          localStorage.setItem(NODJ_KEY, on ? "1" : "0");
        } catch {
          /* private mode */
        }
      }
    }
    notifyNoDj();
    for (const cb of sourceCbs) cb(s);
  });

  listen<{ title: string }>("nowplaying", (e) => {
    nowPlaying = e.payload.title || "";
    for (const cb of titleCbs) cb(nowPlaying);
  });

  listen<Metadata>("metadata", (e) => {
    metadata = e.payload;
    if (e.payload.station) station = e.payload.station;
    // Released in step with the audio, so "now" really is now.
    anchor = { playheadMs: e.payload.playheadMs, at: Date.now() };
    for (const cb of metaCbs) cb(metadata);
  });

  listen<SyncInfo>("sync", (e) => {
    bitrateKbps = e.payload.bitrateKbps;
    for (const cb of syncCbs) cb(e.payload);
  });

  listen<number[]>("spectrum", (e) => {
    for (const cb of spectrumCbs) cb(e.payload);
  });
}
