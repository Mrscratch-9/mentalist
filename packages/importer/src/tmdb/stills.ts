import { existsSync, mkdirSync, renameSync, statSync, writeFileSync, openSync, readSync, closeSync, rmSync } from "node:fs";
import { join } from "node:path";

const IMAGE_BASE = "https://image.tmdb.org/t/p/w300";
const CONCURRENCY = 4;
/** `S1E1.jpg`: the only file names written (the name is later served by path, so it must be plain). */
const FILE_RE = /^S\d{1,2}E\d{1,3}\.jpg$/;

export interface StillJob {
  /** Target file name inside `dir`, e.g. `S1E1.jpg`. */
  file: string;
  /** TMDB image path, e.g. `/abc.jpg`. */
  path: string;
}

export interface StillsOptions {
  dir: string;
  fetch?: typeof fetch;
  /** Never touch the network. */
  offline?: boolean;
  /** Per-request limit; a stalled request is aborted and counted as failed (default 20 s). */
  timeoutMs?: number;
}

export interface StillsResult { downloaded: number; skipped: number; failed: number; bytes: number }

export const stillUrl = (path: string): string => `${IMAGE_BASE}${path}`;

/** JPEG start-of-image marker followed by a marker byte, and more than just the header. */
export function isJpeg(b: Uint8Array): boolean {
  return b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

function validExisting(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    const fd = openSync(file, "r");
    try {
      const head = Buffer.alloc(8);
      const n = readSync(fd, head, 0, 8, 0);
      return isJpeg(head.subarray(0, n));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Downloads TMDB w300 stills into `dir` (resumable: existing valid JPEGs are skipped; every file is written to a
 * temp name and renamed). Failures are counted, never thrown: a missing still only means no thumbnail.
 */
export async function downloadStills(jobs: StillJob[], o: StillsOptions): Promise<StillsResult> {
  const res: StillsResult = { downloaded: 0, skipped: 0, failed: 0, bytes: 0 };
  if (o.offline) return res;
  const fetchFn = o.fetch ?? globalThis.fetch;
  let next = 0;
  const one = async (job: StillJob): Promise<void> => {
    if (!FILE_RE.test(job.file) || !job.path.startsWith("/") || job.path.includes("..")) {
      res.failed++;
      return;
    }
    const target = join(o.dir, job.file);
    if (validExisting(target)) {
      res.skipped++;
      return;
    }
    try {
      const r = await fetchFn(stillUrl(job.path), { signal: AbortSignal.timeout(o.timeoutMs ?? 20_000) });
      if (!r.ok) throw new Error("http");
      const body = new Uint8Array(await r.arrayBuffer());
      if (!isJpeg(body)) throw new Error("not a jpeg");
      mkdirSync(o.dir, { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      try {
        writeFileSync(tmp, body);
        renameSync(tmp, target);
      } finally {
        if (existsSync(tmp)) rmSync(tmp, { force: true });
      }
      res.downloaded++;
      res.bytes += body.length;
    } catch {
      res.failed++;
    }
  };
  const worker = async (): Promise<void> => {
    while (next < jobs.length) await one(jobs[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker));
  return res;
}
