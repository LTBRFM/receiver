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

// ---- stations ------------------------------------------------------------------
//
// Two stations, each on a pair of mounts: the full programme, and the same
// programme without the presenters (LTBR·FM's DJs, Ambient's guides). The
// NO DJ key picks within the pair, the same way on either station, so the
// engine's seamless DJ / no-DJ switch works unchanged on both. Changing
// station is a fresh session on the other station's mount.

export type StationId = "ltbr" | "ambient";

export interface StationDef {
  id: StationId;
  /** Display name until the station's own ICY payload names itself. */
  name: string;
  /** Short label for a memory key or a dial print. */
  label: string;
  url: string;
  nodjUrl: string;
}

export const STATIONS: Record<StationId, StationDef> = {
  ltbr: {
    id: "ltbr",
    name: "LONDON TOWER BLOCK RADIO",
    label: "LTBR.FM",
    url: "https://stream.ltbr.fm/live",
    nodjUrl: "https://stream.ltbr.fm/live-nodj",
  },
  ambient: {
    id: "ambient",
    name: "LTBR AMBIENT",
    label: "AMBIENT",
    url: "https://stream.ltbr.fm/ambient",
    nodjUrl: "https://stream.ltbr.fm/ambient-nodj",
  },
};

/** Memory order on the digital faces: key 1, key 2, … */
export const STATION_ORDER: StationId[] = ["ltbr", "ambient"];

export const DEFAULT_URL = STATIONS.ltbr.url;
/** The same programme without the presenters — jingles and music only. */
export const NODJ_URL = STATIONS.ltbr.nodjUrl;

/** Which station a mount belongs to, and whether it is the no-DJ one. */
function mountOf(url: string): { station: StationId; noDj: boolean } | null {
  for (const id of STATION_ORDER) {
    const st = STATIONS[id];
    if (url === st.url) return { station: id, noDj: false };
    if (url === st.nodjUrl) return { station: id, noDj: true };
  }
  return null;
}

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
type StationCb = (id: StationId) => void;

const stateCbs: StateCb[] = [];
const titleCbs: TitleCb[] = [];
const spectrumCbs: SpectrumCb[] = [];
const faultCbs: FaultCb[] = [];
const muteCbs: MuteCb[] = [];
const metaCbs: MetaCb[] = [];
const syncCbs: SyncCb[] = [];
const noDjCbs: NoDjCb[] = [];
const sourceCbs: SourceCb[] = [];
const stationCbs: StationCb[] = [];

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
export function onStationChange(cb: StationCb) { stationCbs.push(cb); }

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

/** The mount the listener has asked for: the chosen station, DJ or not. */
export function currentUrl(): string {
  const st = STATIONS[stationId];
  return noDj ? st.nodjUrl : st.url;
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

// ---- station choice ------------------------------------------------------------
//
// One preference shared by every face, like NO DJ. Off air it only decides
// what Play opens; on air it retunes: a fresh session on the other station's
// mount (two different programmes have nothing to align, so there is no
// seamless crossfade here — the display reads TUNING for a moment, like a
// real set changing preset). The NO DJ choice carries across.

const STATION_KEY = "ltbrfm.station";
let stationId: StationId = savedStation();

function savedStation(): StationId {
  try {
    const v = localStorage.getItem(STATION_KEY);
    if (v && v in STATIONS) return v as StationId;
  } catch {
    /* private mode */
  }
  return "ltbr";
}

function rememberStation(id: StationId) {
  try {
    localStorage.setItem(STATION_KEY, id);
  } catch {
    /* private mode — the choice just won't persist */
  }
}

/** Forget everything the previous station told us, so no face shows its
 *  name or track while the new one is still tuning in. */
function clearStationInfo() {
  nowPlaying = "";
  metadata = null;
  station = null;
  anchor = null;
  bitrateKbps = 0;
}

export function getStationId(): StationId { return stationId; }
export function getStationDef(): StationDef { return STATIONS[stationId]; }

export function setStation(id: StationId) {
  if (id === stationId || !(id in STATIONS)) return;
  stationId = id;
  rememberStation(id);
  clearStationInfo();
  for (const cb of stationCbs) cb(id);
  if (engineState === "live" || engineState === "tuning" || engineState === "error") {
    // A switch that was mid-flight belonged to the old station.
    switching = false;
    notifyNoDj();
    play();
  }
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
    // A mount of the other station is a stale event from the session that
    // a station change just replaced.
    const m = mountOf(s.url);
    if (m && m.station !== stationId) return;
    if (s.sampleRate) sampleRate = s.sampleRate;
    if (s.phase === "switching") {
      switching = true;
    } else {
      switching = false;
      // The engine says what is actually on air; follow it.
      const on = m ? m.noDj : noDj;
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
