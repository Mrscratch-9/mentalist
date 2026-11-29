import { describe, expect, it } from "vitest";
import { MAP_STYLES } from "../state/settings";
import { TERRAIN_MAX_ZOOM, buildStyle, type StyleOptions } from "./mapStyles";

const TERRAIN = "tiles://localhost/terrain/{z}/{x}/{y}.png";
const SAT = "tiles://localhost/satellite/{z}/{x}/{y}.jpg";
const base = (over: Partial<StyleOptions> = {}): StyleOptions => ({
  mapStyle: "realistic", mapMode: "3d", origin: "https://app.test", terrainUrl: TERRAIN, satelliteUrl: SAT,
  sources: [{ id: "california", url: "pmtiles://c" }, { id: "austin", url: "pmtiles://a" }],
  ...over,
});
type Built = ReturnType<typeof buildStyle>;
const types = (s: Built) => s.layers.map((l) => l.type);
const srcOf = (l: Built["layers"][number]) => ("source" in l ? l.source : undefined);

describe("buildStyle", () => {
  it("builds a structurally valid style for every style id and mode", () => {
    for (const mapStyle of MAP_STYLES) for (const mapMode of ["3d", "2d"] as const) {
      const s = buildStyle(base({ mapStyle, mapMode }));
      const ids = s.layers.map((l) => l.id);
      expect(s.version, `${mapStyle}/${mapMode}`).toBe(8);
      expect(new Set(ids).size, `${mapStyle}/${mapMode} unique ids`).toBe(ids.length);
      for (const l of s.layers) {
        const src = srcOf(l);
        if (src) expect(Object.keys(s.sources), `${l.id} source`).toContain(src);
      }
      expect(s.glyphs).toBe("https://app.test/basemap/fonts/{fontstack}/{range}.pbf");
      expect(String(s.sprite)).toMatch(/^https:\/\/app\.test\/basemap\/sprites\/(black|light)$/);
      expect(s.layers[0]?.type).toBe("background");
    }
  });

  it("every style keeps both region sources and their layers", () => {
    for (const mapStyle of MAP_STYLES) {
      const s = buildStyle(base({ mapStyle }));
      expect(s.sources["california"]).toMatchObject({ type: "vector", url: "pmtiles://c" });
      expect(s.sources["austin"]).toMatchObject({ type: "vector", url: "pmtiles://a" });
      for (const r of ["california", "austin"]) expect(s.layers.some((l) => srcOf(l) === r), `${mapStyle}:${r}`).toBe(true);
    }
  });

  it("only includes the regions that answered", () => {
    const s = buildStyle(base({ sources: [{ id: "austin", url: "pmtiles://a" }] }));
    expect(Object.keys(s.sources)).not.toContain("california");
    expect(s.layers.filter((l) => l.type === "background")).toHaveLength(1);
  });

  it("2D has no fill-extrusion and no terrain, in every style", () => {
    for (const mapStyle of MAP_STYLES) {
      const s = buildStyle(base({ mapStyle, mapMode: "2d" }));
      expect(types(s), mapStyle).not.toContain("fill-extrusion");
      expect(s.terrain, mapStyle).toBeUndefined();
      expect(Object.keys(s.sources), mapStyle).not.toContain("terrain");
    }
  });

  it("realistic 3D has terrain and hillshade sources pointing at the terrain URL (terrarium, z10)", () => {
    const s = buildStyle(base());
    expect(s.terrain).toMatchObject({ source: "terrain" });
    for (const id of ["terrain", "terrain-hillshade"]) {
      expect(s.sources[id]).toMatchObject({ type: "raster-dem", tiles: [TERRAIN], encoding: "terrarium", maxzoom: TERRAIN_MAX_ZOOM });
    }
    expect(s.layers.find((l) => l.type === "hillshade")).toMatchObject({ source: "terrain-hillshade" });
    // The 3D mesh reads the 256 px tiles one zoom lower (512): ~4x fewer terrain tiles under a tilted camera.
    expect(s.sources["terrain"]).toMatchObject({ tileSize: 512 });
    expect(s.sources["terrain-hillshade"]).toMatchObject({ tileSize: 256 });
    expect(types(s)).toContain("fill-extrusion");
  });

  it("realistic 2D keeps the hillshade but not the terrain", () => {
    const s = buildStyle(base({ mapMode: "2d" }));
    expect(types(s)).toContain("hillshade");
    expect(s.terrain).toBeUndefined();
  });

  it("draws the hillshade under roads and labels above the 3D buildings", () => {
    const s = buildStyle(base());
    const idx = (f: (l: Built["layers"][number]) => boolean) => s.layers.findIndex(f);
    const hill = idx((l) => l.type === "hillshade");
    expect(hill).toBeGreaterThan(idx((l) => l.type === "background"));
    expect(hill).toBeLessThan(idx((l) => l.type === "line"));
    expect(idx((l) => l.type === "fill-extrusion")).toBeLessThan(idx((l) => l.type === "symbol"));
  });

  it("works without bundled terrain: no terrain, no hillshade, no dem source", () => {
    for (const mapStyle of MAP_STYLES) {
      const s = buildStyle(base({ mapStyle, terrainUrl: null }));
      expect(s.terrain).toBeUndefined();
      expect(types(s)).not.toContain("hillshade");
      expect(Object.values(s.sources).some((x) => x.type === "raster-dem")).toBe(false);
    }
  });

  it("night is the dark style with the black sprite, no hillshade and no terrain", () => {
    const s = buildStyle(base({ mapStyle: "night" }));
    expect(String(s.sprite)).toMatch(/sprites\/black$/);
    expect(s.terrain).toBeUndefined();
    expect(types(s)).not.toContain("hillshade");
    expect(types(s)).toContain("fill-extrusion");
    const bg = s.layers.find((l) => l.type === "background");
    expect(bg && "paint" in bg ? bg.paint?.["background-color"] : null).toBe("#2b2b2b");
  });

  it("realistic and board use the light sprite; board has fewer labels, paper colors and no terrain", () => {
    const real = buildStyle(base());
    const board = buildStyle(base({ mapStyle: "board" }));
    expect(String(real.sprite)).toMatch(/sprites\/light$/);
    expect(String(board.sprite)).toMatch(/sprites\/light$/);
    const labels = (s: Built) => s.layers.filter((l) => l.type === "symbol").length;
    expect(labels(board)).toBeGreaterThan(0);
    expect(labels(board)).toBeLessThan(labels(real));
    expect(board.terrain).toBeUndefined();
    const bg = (s: Built) => s.layers.find((l) => l.type === "background");
    expect(JSON.stringify(bg(board))).not.toBe(JSON.stringify(bg(real)));
  });

  it("satellite puts a raster source over the realistic vector base", () => {
    const s = buildStyle(base({ mapStyle: "satellite" }));
    expect(s.sources["satellite"]).toEqual({
      type: "raster", tiles: [SAT], tileSize: 256, maxzoom: 16, attribution: "Imagery: USGS The National Map",
    });
    expect(s.sources["california"]).toMatchObject({ type: "vector" });
    expect(String(s.sprite)).toMatch(/sprites\/light$/);
    const bg = (st: Built) => JSON.stringify(st.layers.find((l) => l.type === "background"));
    expect(bg(s)).toBe(bg(buildStyle(base())));
  });

  it("satellite draws the imagery above every non-symbol layer and under every label", () => {
    const s = buildStyle(base({ mapStyle: "satellite" }));
    const at = s.layers.findIndex((l) => l.id === "satellite");
    expect(s.layers[at]).toMatchObject({ type: "raster", source: "satellite" });
    const last = (f: (t: string) => boolean) => s.layers.map((l) => f(l.type)).lastIndexOf(true);
    expect(at).toBeGreaterThan(last((t) => t !== "symbol" && t !== "raster"));
    const firstLabel = s.layers.findIndex((l) => l.type === "symbol");
    expect(firstLabel).toBeGreaterThan(at);
    expect(s.layers.slice(at + 1).every((l) => l.type === "symbol")).toBe(true);
  });

  it("satellite has no 3D buildings and no hillshade, in 3D and 2D", () => {
    for (const mapMode of ["3d", "2d"] as const) {
      const s = buildStyle(base({ mapStyle: "satellite", mapMode }));
      expect(types(s), mapMode).not.toContain("fill-extrusion");
      expect(types(s), mapMode).not.toContain("hillshade");
      expect(s.sources["terrain-hillshade"], mapMode).toBeUndefined();
    }
  });

  it("satellite 3D keeps the terrain like realistic; 2D has none", () => {
    const s3 = buildStyle(base({ mapStyle: "satellite" }));
    expect(s3.terrain).toMatchObject({ source: "terrain" });
    expect(s3.sources["terrain"]).toMatchObject({ type: "raster-dem", tiles: [TERRAIN] });
    expect(buildStyle(base({ mapStyle: "satellite", mapMode: "2d" })).terrain).toBeUndefined();
    expect(buildStyle(base({ mapStyle: "satellite", terrainUrl: null })).terrain).toBeUndefined();
  });

  it("satellite keeps the labels of the realistic look", () => {
    const labels = (s: Built) => s.layers.filter((l) => l.type === "symbol").length;
    expect(labels(buildStyle(base({ mapStyle: "satellite" })))).toBe(labels(buildStyle(base())));
  });

  it("without a satellite URL the satellite style is just the realistic vector map (no raster)", () => {
    const s = buildStyle(base({ mapStyle: "satellite", satelliteUrl: null }));
    expect(s.sources["satellite"]).toBeUndefined();
    expect(types(s)).not.toContain("raster");
    expect(s.sources["california"]).toBeDefined();
  });

  it("the other styles never get the satellite raster, even with a URL", () => {
    for (const mapStyle of MAP_STYLES.filter((m) => m !== "satellite")) {
      const s = buildStyle(base({ mapStyle }));
      expect(s.sources["satellite"], mapStyle).toBeUndefined();
      expect(types(s), mapStyle).not.toContain("raster");
    }
  });
});
