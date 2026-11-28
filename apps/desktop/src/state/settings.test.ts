import { describe, expect, it } from "vitest";
import { PROGRESS_KEY, memoryStorage, parseProgressInput } from "./progress";
import { SETTINGS_KEY, createSettingsStore } from "./settings";

describe("settings store", () => {
  it("defaults to Spanish and uses a key separate from progress", () => {
    expect(SETTINGS_KEY).not.toBe(PROGRESS_KEY);
    expect(createSettingsStore(memoryStorage()).get().language).toBe("es");
  });
  it("persists a valid language", () => {
    const s = memoryStorage();
    expect(createSettingsStore(s).setLanguage("en")).toEqual({ ok: true });
    expect(createSettingsStore(s).get().language).toBe("en");
    expect(s.getItem(PROGRESS_KEY)).toBeNull();
  });
  it("falls back to the default on invalid or corrupt values and rejects invalid input", () => {
    for (const raw of ["{", "null", '{"language":"fr"}', '{"language":5}', "[]"]) {
      const s = memoryStorage();
      s.setItem(SETTINGS_KEY, raw);
      expect(createSettingsStore(s).get().language).toBe("es");
    }
    const s = memoryStorage();
    // @ts-expect-error invalid on purpose
    expect(createSettingsStore(s).setLanguage("fr").ok).toBe(false);
    expect(s.getItem(SETTINGS_KEY)).toBeNull();
  });
  it("reports a storage failure without throwing", () => {
    const store = createSettingsStore({ getItem: () => null, setItem: () => { throw new Error("x"); } });
    expect(store.setLanguage("en").ok).toBe(false);
  });
});

describe("map settings", () => {
  it("defaults to 3d and realistic", () => {
    const g = createSettingsStore(memoryStorage()).get();
    expect(g.mapMode).toBe("3d");
    expect(g.mapStyle).toBe("realistic");
  });
  it("persists mode and style and keeps the other fields", () => {
    const s = memoryStorage();
    const store = createSettingsStore(s);
    expect(store.setLanguage("en")).toEqual({ ok: true });
    expect(store.setMapMode("2d")).toEqual({ ok: true });
    expect(store.setMapStyle("board")).toEqual({ ok: true });
    expect(createSettingsStore(s).get()).toEqual({ language: "en", mapMode: "2d", mapStyle: "board" });
    expect(store.setLanguage("es").ok).toBe(true);
    expect(createSettingsStore(s).get()).toEqual({ language: "es", mapMode: "2d", mapStyle: "board" });
    expect(s.getItem(PROGRESS_KEY)).toBeNull();
  });
  it("accepts every listed style (satellite stays in the type)", () => {
    for (const st of ["realistic", "night", "satellite", "board"] as const) {
      const s = memoryStorage();
      expect(createSettingsStore(s).setMapStyle(st).ok).toBe(true);
      expect(createSettingsStore(s).get().mapStyle).toBe(st);
    }
  });
  it("falls back per field on invalid or corrupt values", () => {
    for (const raw of ["{", "null", "[]", '{"mapMode":"4d","mapStyle":"x"}', '{"mapMode":3,"mapStyle":null}']) {
      const s = memoryStorage();
      s.setItem(SETTINGS_KEY, raw);
      const g = createSettingsStore(s).get();
      expect([g.mapMode, g.mapStyle]).toEqual(["3d", "realistic"]);
    }
    const s = memoryStorage();
    s.setItem(SETTINGS_KEY, '{"language":"en","mapMode":"2d","mapStyle":"nope"}');
    expect(createSettingsStore(s).get()).toEqual({ language: "en", mapMode: "2d", mapStyle: "realistic" });
  });
  it("rejects invalid input without writing, and survives throwing storage", () => {
    const s = memoryStorage();
    const store = createSettingsStore(s);
    // @ts-expect-error invalid on purpose
    expect(store.setMapMode("4d").ok).toBe(false);
    // @ts-expect-error invalid on purpose
    expect(store.setMapStyle("neon").ok).toBe(false);
    expect(s.getItem(SETTINGS_KEY)).toBeNull();
    const bad = createSettingsStore({ getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); } });
    expect(bad.get()).toEqual({ language: "es", mapMode: "3d", mapStyle: "realistic" });
    expect(bad.setMapMode("2d").ok).toBe(false);
    expect(bad.setMapStyle("night").ok).toBe(false);
  });
});

describe("progress input in Spanish", () => {
  it("accepts 'fin' like 'end' and keeps previous behaviour", () => {
    expect(parseProgressInput("2", "fin")).toEqual({ season: 2, episode: "end" });
    expect(parseProgressInput("2", " END ")).toEqual({ season: 2, episode: "end" });
    expect(parseProgressInput("2", "x")).toBeNull();
  });
});
