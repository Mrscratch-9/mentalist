import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

/** Neutral tile list: tile numbers only. `zooms[z]` = rows `[y, x0, x1, x0, x1, ...]` (inclusive x ranges, sorted). */
export interface SatelliteTiles {
  zooms: Record<string, number[][]>;
  total: number;
  estimatedBytes: number;
}

const RADIUS_M = 2000;
const ZONE_MIN_Z = 11;
const MAX_Z = 16;
const BASE_MAX_Z = 10;
const BYTES_PER_TILE = 22 * 1024;
/** [west, south, east, north]: California and Austin, the same boxes as the basemap extracts. */
const REGIONS: Array<[number, number, number, number]> = [
  [-124.5, 32.5, -114.1, 42.1],
  [-98.1, 30.05, -97.45, 30.55],
];

const clampLat = (lat: number) => Math.max(-85.0511287798, Math.min(85.0511287798, lat));

/** Slippy-map tile containing a point. */
export function lonLatToTile(lon: number, lat: number, z: number): [number, number] {
  const n = 2 ** z;
  const rad = (clampLat(lat) * Math.PI) / 180;
  const x = Math.floor(((lon + 180) / 360) * n);
  const y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
  return [Math.max(0, Math.min(n - 1, x)), Math.max(0, Math.min(n - 1, y))];
}

const tileLon = (x: number, z: number) => (x / 2 ** z) * 360 - 180;
const tileLat = (y: number, z: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;

/** Tiles of zoom `z` whose square touches the circle of `RADIUS_M` around a point. */
function zoneTiles(lat: number, lon: number, z: number, add: (z: number, x: number, y: number) => void): void {
  const mLat = 111320;
  const mLon = 111320 * Math.cos((lat * Math.PI) / 180);
  const dLat = RADIUS_M / mLat;
  const dLon = RADIUS_M / mLon;
  const [x0, y1] = lonLatToTile(lon - dLon, lat - dLat, z);
  const [x1, y0] = lonLatToTile(lon + dLon, lat + dLat, z);
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) {
      const west = (tileLon(x, z) - lon) * mLon;
      const east = (tileLon(x + 1, z) - lon) * mLon;
      const north = (tileLat(y, z) - lat) * mLat;
      const south = (tileLat(y + 1, z) - lat) * mLat;
      const cx = Math.max(west, Math.min(0, east));
      const cy = Math.max(south, Math.min(0, north));
      if (cx * cx + cy * cy <= RADIUS_M * RADIUS_M) add(z, x, y);
    }
  }
}

/** Coordinates (`lat,lon`) of every canon place that has `coordinates` and a `part_of_case` link. */
export function casePlaces(canonDir: string): Array<[number, number]> {
  const claims: Array<{ subject: string; predicate: string; value?: string }> = [];
  for (let n = 1; /* until the seasons run out */ ; n++) {
    let text: string;
    try { text = readFileSync(join(canonDir, `cases-s${n}.yaml`), "utf8"); } catch { break; }
    claims.push(...((parse(text) as { claims?: typeof claims } | null)?.claims ?? []));
  }
  const linked = new Set(claims.filter((c) => c.predicate === "part_of_case").map((c) => c.subject));
  const out: Array<[number, number]> = [];
  for (const c of claims) {
    if (c.predicate !== "coordinates" || !linked.has(c.subject) || typeof c.value !== "string") continue;
    const [lat, lon] = c.value.split(",").map(Number);
    if (Number.isFinite(lat) && Number.isFinite(lon)) out.push([lat!, lon!]);
  }
  return out;
}

/** Builds the list. `opts.places` (lat, lon pairs) replaces the canon places. Deterministic and deduplicated. */
export function buildSatelliteTiles(canonDir: string, opts: { places?: Array<[number, number]> } = {}): SatelliteTiles {
  const perZoom: Array<Map<number, Set<number>>> = Array.from({ length: MAX_Z + 1 }, () => new Map());
  const add = (z: number, x: number, y: number) => {
    const row = perZoom[z]!.get(y) ?? new Set<number>();
    row.add(x);
    perZoom[z]!.set(y, row);
  };
  for (const [w, s, e, n] of REGIONS) {
    for (let z = 0; z <= BASE_MAX_Z; z++) {
      const [x0, y0] = lonLatToTile(w, n, z);
      const [x1, y1] = lonLatToTile(e, s, z);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) add(z, x, y);
    }
  }
  for (const [lat, lon] of opts.places ?? casePlaces(canonDir)) {
    for (let z = ZONE_MIN_Z; z <= MAX_Z; z++) zoneTiles(lat, lon, z, add);
  }
  const zooms: Record<string, number[][]> = {};
  let total = 0;
  perZoom.forEach((rows, z) => {
    zooms[String(z)] = [...rows.keys()].sort((a, b) => a - b).map((y) => {
      const xs = [...rows.get(y)!].sort((a, b) => a - b);
      total += xs.length;
      const row = [y];
      let start = xs[0]!;
      let prev = start;
      for (const x of xs.slice(1)) {
        if (x !== prev + 1) { row.push(start, prev); start = x; }
        prev = x;
      }
      row.push(start, prev);
      return row;
    });
  });
  return { zooms, total, estimatedBytes: total * BYTES_PER_TILE };
}

/** Every `[z, x, y]` of a list. */
export function expandTiles(t: SatelliteTiles): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = [];
  for (const [z, rows] of Object.entries(t.zooms)) {
    for (const [y, ...ranges] of rows) {
      for (let i = 0; i < ranges.length; i += 2) for (let x = ranges[i]!; x <= ranges[i + 1]!; x++) out.push([Number(z), x, y!]);
    }
  }
  return out;
}
