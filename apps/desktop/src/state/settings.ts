// User settings (separate storage key from progress): the UI/canon language and the map options (2D/3D and style).
import { DEFAULT_UI_LANG, isUiLang, type UiLang } from "../i18n/strings";
import type { Result, StorageAdapter } from "./progress";

export const SETTINGS_KEY = "mentalist.settings.v1";

export type MapMode = "3d" | "2d";
/** "satellite" is part of the type; the Settings tab only enables it once the satellite download exists. */
export type MapStyleId = "realistic" | "night" | "satellite" | "board";
export const MAP_STYLES: readonly MapStyleId[] = ["realistic", "night", "satellite", "board"];
export const DEFAULT_MAP_MODE: MapMode = "3d";
export const DEFAULT_MAP_STYLE: MapStyleId = "realistic";
export const isMapMode = (v: unknown): v is MapMode => v === "3d" || v === "2d";
export const isMapStyle = (v: unknown): v is MapStyleId => typeof v === "string" && (MAP_STYLES as readonly string[]).includes(v);

export interface Settings { language: UiLang; mapMode: MapMode; mapStyle: MapStyleId }

export interface SettingsStore {
  get(): Settings;
  setLanguage(language: UiLang): Result;
  setMapMode(mode: MapMode): Result;
  setMapStyle(style: MapStyleId): Result;
}

export function createSettingsStore(storage: StorageAdapter): SettingsStore {
  const get = (): Settings => {
    let rec: Record<string, unknown> = {};
    try {
      const raw = storage.getItem(SETTINGS_KEY);
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === "object" && parsed !== null) rec = parsed as Record<string, unknown>;
      }
    } catch {
      // unreadable storage or corrupt value: defaults
    }
    return {
      language: isUiLang(rec.language) ? rec.language : DEFAULT_UI_LANG,
      mapMode: isMapMode(rec.mapMode) ? rec.mapMode : DEFAULT_MAP_MODE,
      mapStyle: isMapStyle(rec.mapStyle) ? rec.mapStyle : DEFAULT_MAP_STYLE,
    };
  };
  const save = (patch: Partial<Settings>): Result => {
    try {
      storage.setItem(SETTINGS_KEY, JSON.stringify({ ...get(), ...patch }));
    } catch {
      return { ok: false, error: "Could not save settings." };
    }
    return { ok: true };
  };
  return {
    get,
    setLanguage: (language) => (isUiLang(language) ? save({ language }) : { ok: false, error: "Invalid language." }),
    setMapMode: (mapMode) => (isMapMode(mapMode) ? save({ mapMode }) : { ok: false, error: "Invalid map mode." }),
    setMapStyle: (mapStyle) => (isMapStyle(mapStyle) ? save({ mapStyle }) : { ok: false, error: "Invalid map style." }),
  };
}
