// Bridge to the desktop app's satellite downloader (Tauri commands `satellite_status`, `satellite_start`,
// `satellite_cancel` and the `satellite-progress` event). Outside Tauri there is no downloader: `available` is false.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useReducer } from "react";
import { satelliteBridge, type SatelliteStatus } from "./satelliteView";

export const PROGRESS_EVENT = "satellite-progress";
export const inTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export interface SatelliteApi {
  available: boolean;
  status: SatelliteStatus | null;
  /** A command or the status read failed. */
  failed: boolean;
  start: () => void;
  cancel: () => void;
}

/** Reads the status and follows the progress events while `active`. Never starts a download by itself. */
export function useSatellite(active: boolean): SatelliteApi {
  const available = inTauri();
  const [{ status, failed }, dispatch] = useReducer(satelliteBridge, { status: null, failed: false });
  const setStatus = useCallback((s: SatelliteStatus) => dispatch({ type: "status", status: s }), []);
  const setFailed = useCallback(() => dispatch({ type: "failed" }), []);

  useEffect(() => {
    if (!active || !available) return;
    let alive = true;
    let unlisten: (() => void) | undefined;
    listen<SatelliteStatus>(PROGRESS_EVENT, (e) => alive && setStatus(e.payload))
      .then((u) => (alive ? (unlisten = u) : u()))
      .catch(() => alive && setFailed());
    invoke<SatelliteStatus>("satellite_status")
      .then((s) => alive && setStatus(s))
      .catch(() => alive && setFailed());
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [active, available, setStatus, setFailed]);

  const start = useCallback(() => {
    invoke<SatelliteStatus>("satellite_start")
      .then(setStatus)
      .catch(() => setFailed());
  }, [setStatus, setFailed]);
  const cancel = useCallback(() => {
    invoke("satellite_cancel").catch(() => setFailed());
  }, [setFailed]);

  return { available, status, failed, start, cancel };
}
