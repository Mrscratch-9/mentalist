import { useEffect, useMemo, useState } from "react";
import { openCanon, type Canon } from "./data/canon";
import { RedRoom } from "./home/RedRoom";
import type { UiLang } from "./i18n/strings";
import { createProgressStore, isValidProgress, localStorageAdapter, type Progress } from "./state/progress";
import { createSettingsStore, type MapMode, type MapStyleId } from "./state/settings";

export function App() {
  const store = useMemo(() => createProgressStore(localStorageAdapter()), []);
  const settings = useMemo(() => createSettingsStore(localStorageAdapter()), []);
  const [progress, setProgress] = useState<Progress>(() => store.get());
  const [lang, setLang] = useState<UiLang>(() => settings.get().language);
  const [mapMode, setMapMode] = useState<MapMode>(() => settings.get().mapMode);
  const [mapStyle, setMapStyle] = useState<MapStyleId>(() => settings.get().mapStyle);
  const [canon, setCanon] = useState<Canon | null>(null);
  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  useEffect(() => {
    let cancelled = false;
    let opened: Canon | null = null;
    openCanon().then(
      (c) => {
        if (cancelled) c.close();
        else { opened = c; setCanon(c); }
      },
      (e) => {
        console.error("Series data load failed:", e instanceof Error ? e.message : "unknown error");
        if (!cancelled) setLoadError(true);
      },
    );
    return () => {
      cancelled = true;
      opened?.close();
    };
  }, []);

  function change(next: Progress): "error.progressInvalid" | "error.progressSave" | null {
    const result = store.set(next);
    if (!result.ok) return isValidProgress(next) ? "error.progressSave" : "error.progressInvalid";
    setProgress(store.get());
    return null;
  }

  /** The language switches at once; the return value says whether it was saved. */
  function changeLang(next: UiLang): boolean {
    setLang(next);
    return settings.setLanguage(next).ok;
  }

  /** Like the language: the map switches at once; the return value says whether it was saved. */
  function changeMapMode(next: MapMode): boolean {
    setMapMode(next);
    return settings.setMapMode(next).ok;
  }

  function changeMapStyle(next: MapStyleId): boolean {
    setMapStyle(next);
    return settings.setMapStyle(next).ok;
  }

  return (
    <RedRoom
      canon={canon} loadError={loadError} progress={progress}
      lang={lang} onChangeLang={changeLang} onChangeProgress={change}
      mapMode={mapMode} mapStyle={mapStyle} onChangeMapMode={changeMapMode} onChangeMapStyle={changeMapStyle}
    />
  );
}
