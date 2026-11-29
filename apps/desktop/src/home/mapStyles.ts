// Pure style building for the map (no DOM, no maplibre runtime): one function per (style id, mode) so RedMap can
// switch live with setStyle and the logic is unit-testable. Vector layers come from @protomaps/basemaps with a
// flavor per style; the realistic style adds hillshade and (3D only) terrain from bundled Terrarium tiles.
import { BLACK, LIGHT, layers as baseLayers } from "@protomaps/basemaps";
import type { Flavor } from "@protomaps/basemaps";
import type { LayerSpecification, StyleSpecification } from "maplibre-gl";
import type { MapMode, MapStyleId } from "../state/settings";

export interface VectorSource { id: string; url: string }

export interface StyleOptions {
  mapStyle: MapStyleId;
  mapMode: MapMode;
  /** Regions whose PMTiles answered; each is one vector source and one set of layers. */
  sources: VectorSource[];
  /** Same-origin base for glyphs and sprites, e.g. `https://host` (no trailing slash). */
  origin: string;
  /** `.../{z}/{x}/{y}.png` Terrarium template; null when the bundled terrain is absent (hillshade and terrain are then left out). */
  terrainUrl: string | null;
  /** `.../{z}/{x}/{y}.jpg` template of the downloaded USGS imagery; null outside the desktop app (satellite is then just the realistic map). */
  satelliteUrl: string | null;
}

export const TERRAIN_MAX_ZOOM = 10;
export const TERRAIN_EXAGGERATION = 1.4;
export const SATELLITE_MAX_ZOOM = 16;
const ATTRIBUTION = "© OpenStreetMap, Protomaps";
const TERRAIN_ATTRIBUTION = "Terrain: Mapzen, AWS Terrain Tiles";
const SATELLITE_ATTRIBUTION = "Imagery: USGS The National Map";

// Vendored protomaps font stacks live in directories without spaces (see public/basemap/README.md).
const FONT_DIRS: Record<string, string> = {
  "Noto Sans Regular": "NotoSans-Regular",
  "Noto Sans Medium": "NotoSans-Medium",
  "Noto Sans Italic": "NotoSans-Italic",
};
const renameFonts = <T,>(v: T): T =>
  JSON.parse(JSON.stringify(v), (_k, x) => (typeof x === "string" && FONT_DIRS[x] ? FONT_DIRS[x] : x)) as T;

// Red is reserved for Red John: no style uses it for the basemap.
const NIGHT: Flavor = { ...BLACK, water: "#0e1a23", earth: "#121110", buildings: "#1a1715", ocean_label: "#8fa6b2",
  // The "black" flavor's greys are too dim on the night map: lighter labels, dark halos stay.
  roads_label_minor: "#a39b90", roads_label_major: "#bdb4a7", address_label: "#8a8279",
  subplace_label: "#9b9387", city_label: "#d6cdc0", state_label: "#8a8279", country_label: "#a39b90",
};

// Realistic: the protomaps light flavor, with a warmer land and a softer blue water.
const REALISTIC: Flavor = { ...LIGHT, background: "#cfe2ee", earth: "#ece8df", water: "#a8cde3", buildings: "#d9d3c7" };

// Board: investigation-board paper (warm paper, dark ink roads, muted water); labels are reduced to places and water.
const INK = "#2a2118";
const PAPER = "#e7dcc3";
const BOARD: Flavor = {
  ...LIGHT,
  background: "#b9a98a", earth: PAPER, water: "#b7c4bd", buildings: "#cdbf9f", park_a: "#d3d3a9", park_b: "#cfcfa4", wood_a: "#cdcc9f", wood_b: "#c9c89b",
  scrub_a: "#d7d2a8", scrub_b: "#d3cea3", hospital: "#e1cfb4", industrial: "#ddd0b0", school: "#e0d2b3", pedestrian: "#e3d6bb",
  sand: "#e9ddb5", beach: "#eadfb8", glacier: "#efe9d8", aerodrome: "#ddd2b8", runway: "#bfb08f", zoo: "#d3d3a9", military: "#d9c9ae",
  other: "#f1e7cf", minor_service: "#f1e7cf", minor_a: "#f4ebd5", minor_b: "#f4ebd5", link: "#d8c7a0", major: "#cdb98c", highway: "#a9895a",
  minor_service_casing: "#8a7a62", minor_casing: "#7a6a52", link_casing: "#5a4a38", major_casing_early: "#4a3a2a", major_casing_late: "#4a3a2a",
  highway_casing_early: INK, highway_casing_late: INK, railway: "#5a4a38", boundaries: "#6b4f3a",
  roads_label_minor: "#4a3a2a", roads_label_minor_halo: PAPER, roads_label_major: INK, roads_label_major_halo: PAPER,
  ocean_label: "#4f6a66", subplace_label: "#5a4a38", subplace_label_halo: PAPER, city_label: INK, city_label_halo: PAPER,
  state_label: "#6b4f3a", state_label_halo: PAPER, country_label: "#6b4f3a", address_label: "#6b5b45", address_label_halo: PAPER,
};

const BUILDING_COLORS: Record<"night" | "light" | "board", [string, string, string]> = {
  night: ["#2c2825", "#3b3531", "#4d453e"],
  light: ["#cfc8bb", "#bdb5a6", "#a9a191"],
  board: ["#cbbd9b", "#b9a985", "#a39470"],
};

type Look = "night" | "light" | "board";
const lookOf = (id: MapStyleId): Look => (id === "night" ? "night" : id === "board" ? "board" : "light");
const flavorOf = (look: Look): Flavor => (look === "night" ? NIGHT : look === "board" ? BOARD : REALISTIC);
/** The board keeps only place names and water names; the other looks keep every label layer. */
const keepLabel = (look: Look, id: string) => look !== "board" || /(^|:)(places_|water_label)/.test(id);

function buildings3d(id: string, look: Look): LayerSpecification {
  const [a, b, c] = BUILDING_COLORS[look];
  return {
    id: `${id}:buildings-3d`,
    type: "fill-extrusion",
    source: id,
    "source-layer": "buildings",
    paint: {
      "fill-extrusion-color": ["interpolate", ["linear"], ["coalesce", ["get", "height"], 8], 0, a, 40, b, 120, c],
      "fill-extrusion-height": ["coalesce", ["get", "height"], 8],
      "fill-extrusion-base": ["coalesce", ["get", "min_height"], 0],
      "fill-extrusion-opacity": look === "night" ? 0.92 : 0.88,
    },
  };
}

/** Protomaps layers of one region with ids prefixed by the source; one shared background (first region only). */
function regionLayers(id: string, first: boolean, look: Look): LayerSpecification[] {
  return baseLayers(id, flavorOf(look), { lang: "en" })
    .filter((l) => l.type !== "background" || first)
    .map((l) => renameFonts({ ...l, id: `${id}:${l.id}` }) as LayerSpecification);
}

function hillshade(source: string, look: Look): LayerSpecification {
  return {
    id: "terrain-hillshade",
    type: "hillshade",
    source,
    paint: {
      "hillshade-exaggeration": look === "board" ? 0.25 : 0.5,
      "hillshade-shadow-color": look === "board" ? "#6b5a3e" : "#4a463d",
      "hillshade-highlight-color": "#ffffff",
      "hillshade-accent-color": look === "board" ? "#8a7650" : "#6e6a60",
    },
  };
}

/**
 * Full style. Draw order: background, fills of every region, hillshade, roads and other lines, 3D buildings (3D only),
 * labels (above the extrusions, below the deck.gl overlay that is added on top). Every style keeps the region sources.
 * Satellite is the realistic vector map with the downloaded USGS raster drawn above every non-symbol layer (so it covers
 * the downloaded zones and the realistic map still shows elsewhere); it has no 3D buildings and no hillshade, keeps the
 * 3D terrain and the labels on top.
 */
export function buildStyle(o: StyleOptions): StyleSpecification {
  const look = lookOf(o.mapStyle);
  const satellite = o.mapStyle === "satellite";
  const parts = o.sources.map((s, i) => {
    const all = regionLayers(s.id, i === 0, look).filter((l) => l.type !== "symbol" || keepLabel(look, l.id));
    const labels = all.filter((l) => l.type === "symbol");
    const rest = all.filter((l) => l.type !== "symbol");
    const split = rest.findIndex((l) => l.type === "line");
    const cut = split === -1 ? rest.length : split;
    return { head: rest.slice(0, cut), tail: rest.slice(cut), labels, ext: buildings3d(s.id, look) };
  });

  const withTerrain = o.mapStyle !== "night" && o.mapStyle !== "board" && o.terrainUrl !== null;
  const withHillshade = o.mapStyle !== "night" && !satellite && o.terrainUrl !== null;
  // The Terrarium tiles are 256 px. Declaring the terrain DEM as 512 makes the 3D mesh read them one zoom lower:
  // ~4x fewer DEM tiles and terrain tiles under a tilted camera (each render-to-texture target is 4x larger, so the
  // saving is the DEM tiles and per-tile overhead). Measured with apps/desktop/scripts/smoke-installed.ps1 -MapStyle.
  const dem = (url: string, tileSize: 256 | 512) => ({
    type: "raster-dem" as const, tiles: [url], tileSize, maxzoom: TERRAIN_MAX_ZOOM, encoding: "terrarium" as const, attribution: TERRAIN_ATTRIBUTION,
  });

  const sources: StyleSpecification["sources"] = Object.fromEntries(
    o.sources.map((s) => [s.id, { type: "vector" as const, url: s.url, attribution: ATTRIBUTION }]),
  );
  if (o.terrainUrl !== null && (withTerrain || withHillshade)) {
    // Two sources over the same tiles: the DEM that raises the terrain is never shared with the hillshade layer.
    if (withTerrain && o.mapMode === "3d") sources["terrain"] = dem(o.terrainUrl, 512);
    if (withHillshade) sources["terrain-hillshade"] = dem(o.terrainUrl, 256);
  }

  if (satellite && o.satelliteUrl !== null) {
    sources["satellite"] = {
      type: "raster", tiles: [o.satelliteUrl], tileSize: 256, maxzoom: SATELLITE_MAX_ZOOM, attribution: SATELLITE_ATTRIBUTION,
    };
  }

  const layers: LayerSpecification[] = [
    ...parts.flatMap((p) => p.head),
    ...(withHillshade ? [hillshade("terrain-hillshade", look)] : []),
    ...parts.flatMap((p) => p.tail),
    ...(o.mapMode === "3d" && !satellite ? parts.map((p) => p.ext) : []),
    ...(satellite && o.satelliteUrl !== null ? [{ id: "satellite", type: "raster" as const, source: "satellite" }] : []),
    ...parts.flatMap((p) => p.labels),
  ];

  const style: StyleSpecification = {
    version: 8,
    glyphs: `${o.origin}/basemap/fonts/{fontstack}/{range}.pbf`,
    sprite: `${o.origin}/basemap/sprites/${look === "night" ? "black" : "light"}`,
    sources,
    layers,
  };
  if (withTerrain && o.mapMode === "3d") style.terrain = { source: "terrain", exaggeration: TERRAIN_EXAGGERATION };
  return style;
}
