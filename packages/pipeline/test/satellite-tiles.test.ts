import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { buildSatelliteTiles, expandTiles, lonLatToTile, type SatelliteTiles } from "../src/satellite.ts";

const canonDir = fileURLToPath(new URL("../../../data/canon/", import.meta.url));

type Cl = { subject: string; predicate: string; value?: string };
const placeCoords = (): Array<[number, number]> => {
  const claims: Cl[] = [];
  for (let n = 1; n <= 7; n++) {
    claims.push(...((parse(readFileSync(`${canonDir}cases-s${n}.yaml`, "utf8")) as { claims?: Cl[] }).claims ?? []));
  }
  const linked = new Set(claims.filter((c) => c.predicate === "part_of_case").map((c) => c.subject));
  return claims
    .filter((c) => c.predicate === "coordinates" && linked.has(c.subject))
    .map((c) => c.value!.split(",").map(Number) as [number, number]);
};

const out: SatelliteTiles = buildSatelliteTiles(canonDir);
const set = (t: SatelliteTiles) => new Set(expandTiles(t).map(([z, x, y]) => `${z}/${x}/${y}`));

describe("satellite tile list", () => {
  it("is neutral: only tile numbers, no canon key, name or text", () => {
    expect(Object.keys(out).sort()).toEqual(["estimatedBytes", "total", "zooms"]);
    const json = JSON.stringify(out);
    const strings = [...json.matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
    expect(strings.filter((s) => !/^\d+$/.test(s))).toEqual(["zooms", "total", "estimatedBytes"]);
    const canon = readFileSync(`${canonDir}cases-s1.yaml`, "utf8");
    const keys = [...canon.matchAll(/key: (\S+)/g)].map((m) => m[1]!);
    expect(keys.length).toBeGreaterThan(10);
    expect(keys.filter((k) => json.includes(k))).toEqual([]);
  });

  it("is deterministic", () => {
    expect(JSON.stringify(buildSatelliteTiles(canonDir))).toBe(JSON.stringify(out));
  });

  it("covers every case place at z11-16 (center tile)", () => {
    const all = set(out);
    const coords = placeCoords();
    expect(coords.length).toBeGreaterThan(20);
    for (const [lat, lon] of coords) {
      for (const z of [11, 16]) {
        const [x, y] = lonLatToTile(lon, lat, z);
        expect(all.has(`${z}/${x}/${y}`)).toBe(true);
      }
    }
  });

  it("includes the region base z0-10 and not region base beyond z10", () => {
    const all = set(out);
    expect(all.has("0/0/0")).toBe(true);
    for (const [lon, lat] of [[-121.49, 38.58], [-97.74, 30.27]] as const) {
      for (let z = 0; z <= 10; z++) {
        const [x, y] = lonLatToTile(lon, lat, z);
        expect(all.has(`${z}/${x}/${y}`)).toBe(true);
      }
    }
    // a far-away point (mid-Pacific) has no tile at z11+
    const [x, y] = lonLatToTile(-150, 0, 12);
    expect(all.has(`12/${x}/${y}`)).toBe(false);
  });

  it("has unique tiles, a matching total and 22 KB per tile", () => {
    const list = expandTiles(out);
    expect(new Set(list.map((t) => t.join("/"))).size).toBe(list.length);
    expect(out.total).toBe(list.length);
    expect(out.estimatedBytes).toBe(list.length * 22 * 1024);
    expect(Object.keys(out.zooms).sort((a, b) => Number(a) - Number(b))).toEqual(Array.from({ length: 17 }, (_, i) => String(i)));
  });

  it("deduplicates overlapping zones", () => {
    const one = buildSatelliteTiles(canonDir, { places: [[38.58, -121.49]] });
    const two = buildSatelliteTiles(canonDir, { places: [[38.58, -121.49], [38.58, -121.49], [38.5805, -121.4905]] });
    expect(two.total).toBeLessThan(one.total * 1.2);
    expect(set(two).size).toBe(two.total);
    expect(two.total).toBeGreaterThanOrEqual(one.total);
  });
});
