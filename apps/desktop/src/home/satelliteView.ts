// Pure logic of the satellite download panel: the status the desktop app reports (`satellite_status`, `satellite-progress`)
// -> what the panel shows. No DOM, no Tauri here.

/** Same shape as the Rust `Status` (snake_case, serialised as is). */
export interface SatelliteStatus {
  total: number;
  present: number;
  bytes_on_disk: number;
  running: boolean;
  last_error: string | null;
  no_imagery: number;
  failed: number;
}

/** `Status::last_error` when the job stopped because the network looks down (Rust `satellite::OFFLINE`). */
export const OFFLINE_ERROR = "offline";
/** Measured average size of a USGS tile (about 22 KB); only used for the size shown in the notice. */
export const TILE_BYTES_ESTIMATE = 22 * 1024;
const MB = 1024 * 1024;

export type SatellitePhase = "idle" | "running" | "paused" | "complete" | "offline" | "error";

export interface SatelliteView {
  phase: SatellitePhase;
  /** Tiles settled on disk: downloaded + the ones the service has no imagery for. */
  settled: number;
  total: number;
  /** 0-100, rounded down: 100 only when complete. */
  percent: number;
  downloadedMb: number;
  /** About how big the whole download is. */
  estimateMb: number;
  /** The "needs internet" notice is shown only before anything was downloaded. */
  showNotice: boolean;
  action: "download" | "resume" | "cancel" | null;
  errorDetail: string | null;
}

export function satelliteView(s: SatelliteStatus): SatelliteView {
  const settled = s.present + s.no_imagery;
  const complete = s.total > 0 && settled >= s.total;
  const phase: SatellitePhase = s.running
    ? "running"
    : complete
      ? "complete"
      : s.last_error === OFFLINE_ERROR
        ? "offline"
        : s.last_error !== null
          ? "error"
          : settled > 0
            ? "paused"
            : "idle";
  const action = phase === "running" ? "cancel" : phase === "idle" ? "download" : phase === "complete" ? null : "resume";
  return {
    phase,
    settled,
    total: s.total,
    percent: s.total > 0 ? Math.min(100, Math.floor((settled * 100) / s.total)) : 0,
    downloadedMb: Math.round(s.bytes_on_disk / MB),
    estimateMb: Math.round((s.total * TILE_BYTES_ESTIMATE) / MB),
    showNotice: phase === "idle",
    action,
    errorDetail: phase === "error" ? s.last_error : null,
  };
}

/** What the bridge to the downloader holds: the last status and whether the last command or read failed. */
export interface SatelliteBridgeState {
  status: SatelliteStatus | null;
  failed: boolean;
}

/** A status (read, start answer or progress event) clears an earlier failure; a failure keeps the last status. */
export type SatelliteBridgeEvent = { type: "status"; status: SatelliteStatus } | { type: "failed" };

export function satelliteBridge(s: SatelliteBridgeState, e: SatelliteBridgeEvent): SatelliteBridgeState {
  return e.type === "status" ? { status: e.status, failed: false } : { ...s, failed: true };
}
