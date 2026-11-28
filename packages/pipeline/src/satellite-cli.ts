import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { buildSatelliteTiles } from "./satellite.ts";

const [canonDir, out] = process.argv.slice(2);
if (!canonDir || !out || process.argv.length !== 4) {
  console.error("Usage: node src/satellite-cli.ts <canon-dir> <out.json>");
  process.exit(2);
}
const tiles = buildSatelliteTiles(canonDir);
mkdirSync(dirname(out), { recursive: true });
const tmp = `${out}.tmp-${process.pid}`;
writeFileSync(tmp, JSON.stringify(tiles) + "\n");
renameSync(tmp, out);
console.log(`wrote ${out}: ${tiles.total} tiles, ~${Math.round(tiles.estimatedBytes / 1048576)} MB`);
