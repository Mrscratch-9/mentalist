// Downloads the AWS Terrain Tiles (Terrarium, Mapzen/AWS, no key) for z0-10 over the California and Austin
// extracts into public/tiles/terrain/{z}/{x}/{y}.png. Resumable: existing valid PNGs are skipped. Each file is
// written to a temp name and renamed, so an interrupted run never leaves a half file. Max 4 concurrent requests.
//   node scripts/fetch-terrain.mjs
import { mkdir, readFile, rename, stat, writeFile, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const BASE = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium";
const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "tiles", "terrain");
const BBOXES = [
  [-124.5, 32.5, -114.1, 42.1], // California
  [-98.1, 30.05, -97.45, 30.55], // Austin
];
const MAX_Z = 10;
const CONCURRENCY = 4;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export const isPng = (b) => b.length >= PNG_MAGIC.length && PNG_MAGIC.every((v, i) => b[i] === v);

const lon2x = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
const lat2y = (lat, z) => {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
};

export function tileList() {
  const seen = new Set();
  for (let z = 0; z <= MAX_Z; z++) {
    const max = 2 ** z - 1;
    for (const [w, s, e, n] of BBOXES) {
      const x0 = Math.max(0, lon2x(w, z)), x1 = Math.min(max, lon2x(e, z));
      const y0 = Math.max(0, lat2y(n, z)), y1 = Math.min(max, lat2y(s, z));
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) seen.add(`${z}/${x}/${y}`);
    }
  }
  return [...seen];
}

async function validExisting(file) {
  try {
    const st = await stat(file);
    if (!st.isFile() || st.size < 16) return false;
    const fh = await open(file, "r");
    try {
      const buf = Buffer.alloc(8);
      await fh.read(buf, 0, 8, 0);
      return isPng(buf);
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

async function fetchTile(key) {
  const file = join(OUT, `${key}.png`);
  if (await validExisting(file)) return "skipped";
  await mkdir(dirname(file), { recursive: true });
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`${BASE}/${key}.png`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!isPng(bytes)) throw new Error("not a PNG");
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, bytes);
      await rename(tmp, file);
      return "downloaded";
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
  throw new Error(`${key}: ${lastErr?.message ?? "failed"}`);
}

async function main() {
  const keys = tileList();
  console.log(`${keys.length} terrain tiles (z0-${MAX_Z}) -> ${OUT}`);
  let next = 0, downloaded = 0, skipped = 0;
  const failed = [];
  const worker = async () => {
    while (next < keys.length) {
      const key = keys[next++];
      try {
        if ((await fetchTile(key)) === "skipped") skipped++;
        else downloaded++;
      } catch (e) {
        failed.push(e.message);
      }
      const done = downloaded + skipped + failed.length;
      if (done % 100 === 0) console.log(`${done}/${keys.length}`);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log(`done: ${downloaded} downloaded, ${skipped} already present, ${failed.length} failed`);
  if (failed.length) {
    console.error(failed.slice(0, 10).join("\n"));
    process.exit(1);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
