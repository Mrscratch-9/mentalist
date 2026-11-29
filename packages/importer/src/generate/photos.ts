import type { PageImage } from "../fandom/client.ts";
import type { CharacterRecord } from "../fandom/characters.ts";
import { downloadImages } from "../tmdb/stills.ts";
import type { TmdbCredit } from "../tmdb/client.ts";
import { normCharacter } from "./appearances.ts";
import { MYSTERY_IDENTITIES, personName } from "./characters.ts";
import type { PersonRef } from "./links.ts";
import { compareCodes, normTitle, slug, wikiSrcKey, type OutClaim } from "./common.ts";

const TMDB_PROFILE_BASE = "https://image.tmdb.org/t/p/w185";
/** Plain names only: they are served by name from the tiles protocol (see apps/desktop/src-tauri/src/tiles.rs). */
const PHOTO_FILE_RE = /^[A-Za-z0-9_-]{1,60}\.jpg$/;

export type PhotoSource = "fandom" | "tmdb";

/** One image that may become a character's photo. */
export interface PhotoCandidate {
  source: PhotoSource;
  /** File name in the characters image set: `p-<slug>-f.jpg` (Fandom) or `p-<slug>-t.jpg` (TMDB). */
  file: string;
  /** Where to download it from. */
  url: string;
  /** Fandom file page or TMDB person page: where the image comes from. */
  attribution: string;
  /** TMDB only: the episode whose credit lists this actor for the character (the photo is not shown before it). */
  revealAt?: string;
}

export interface TmdbProfile {
  /** TMDB profile path ("/abc.jpg"). */
  path: string;
  personId: number;
  /** Episode code of the credit the profile was taken from. */
  code: string;
}

/**
 * Candidate photos of a character in preference order: the first Fandom image of the character page, else the TMDB
 * profile photo of the credited actor. Only JPEGs are candidates (the downloader validates JPEG only), so a PNG such as
 * the Red John smiley is not a photo. No candidate when the title gives no plain file name.
 */
export function photoCandidates(
  title: string,
  from: { fandom: PageImage | null; tmdb: TmdbProfile | null },
  o: { wikiBase: string },
): PhotoCandidate[] {
  const base = slug(title);
  if (base === "") return [];
  const out: PhotoCandidate[] = [];
  const ffile = `p-${base}-f.jpg`;
  if (from.fandom && /\.jpe?g$/i.test(from.fandom.file) && PHOTO_FILE_RE.test(ffile)) {
    out.push({ source: "fandom", file: ffile, url: from.fandom.url, attribution: `${o.wikiBase}File:${encodeURIComponent(from.fandom.file)}` });
  }
  const tfile = `p-${base}-t.jpg`;
  if (from.tmdb && from.tmdb.path.startsWith("/") && !from.tmdb.path.includes("..") && PHOTO_FILE_RE.test(tfile)) {
    out.push({
      source: "tmdb",
      file: tfile,
      url: `${TMDB_PROFILE_BASE}${from.tmdb.path}`,
      attribution: from.tmdb.personId > 0 ? `https://www.themoviedb.org/person/${from.tmdb.personId}` : "https://www.themoviedb.org",
      revealAt: from.tmdb.code,
    });
  }
  return out;
}

/**
 * TMDB profile of the actor credited for each character: the first non-empty profile (episode order) among the credits
 * whose normalized character name equals the character's name. A name shared by several records is skipped (never
 * guessed). Keyed by normalized page title. `code` is the episode of that credit.
 */
export function tmdbProfiles(credits: Map<string, TmdbCredit[]>, records: CharacterRecord[]): Map<string, TmdbProfile> {
  const byName = new Map<string, CharacterRecord[]>();
  for (const r of records) {
    const n = normCharacter(personName(r.pageTitle))[0];
    if (n !== undefined) byName.set(n, [...(byName.get(n) ?? []), r]);
  }
  const out = new Map<string, TmdbProfile>();
  for (const code of [...credits.keys()].sort(compareCodes)) {
    for (const credit of credits.get(code)!) {
      if (!credit.profile) continue;
      for (const name of normCharacter(credit.character)) {
        const found = byName.get(name);
        const rec = found?.length === 1 ? found[0]! : undefined;
        if (rec && !out.has(normTitle(rec.pageTitle))) out.set(normTitle(rec.pageTitle), { path: credit.profile, personId: credit.personId ?? 0, code });
      }
    }
  }
  return out;
}

export interface ResolveOptions {
  dir: string;
  fetch?: typeof fetch;
  offline?: boolean;
  timeoutMs?: number;
}

export interface ResolveResult {
  /** The candidate whose file is on disk, per key; absent when none could be fetched. */
  picks: Map<string, PhotoCandidate>;
  downloaded: number;
  skipped: number;
  failed: number;
  bytes: number;
}

/**
 * Tries each character's candidates in order (all first candidates, then all second ones) and keeps the first whose
 * file is on disk after the download (an existing valid file counts, also offline). A failed Fandom download (blocked,
 * not a JPEG) therefore falls back to TMDB.
 */
export async function resolvePhotos(cands: Map<string, PhotoCandidate[]>, o: ResolveOptions): Promise<ResolveResult> {
  const res: ResolveResult = { picks: new Map(), downloaded: 0, skipped: 0, failed: 0, bytes: 0 };
  for (let i = 0; i < 2; i++) {
    const todo = [...cands].filter(([key, list]) => !res.picks.has(key) && list[i] !== undefined);
    if (todo.length === 0) continue;
    const r = await downloadImages(
      todo.map(([, list]) => ({ file: list[i]!.file, url: list[i]!.url })),
      { dir: o.dir, filePattern: PHOTO_FILE_RE, ...(o.fetch ? { fetch: o.fetch } : {}), ...(o.offline ? { offline: true } : {}), ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) },
    );
    res.downloaded += r.downloaded;
    res.skipped += r.skipped;
    res.failed += r.failed;
    res.bytes += r.bytes;
    for (const [key, list] of todo) if (r.present.has(list[i]!.file)) res.picks.set(key, list[i]!);
  }
  return res;
}

export interface PhotoClaimsResult {
  claims: OutClaim[];
  stats: { fandom: number; tmdb: number; /** Picked but with no episode to reveal it at (no actor claim): not emitted. */ held: number };
}

/**
 * One `photo` claim per picked character (subject = the person, value = file name, note = attribution URL).
 * Gating: a Fandom photo is revealed with the character; a TMDB photo is the credited actor's face, so it is revealed
 * at the episode whose credit it came from (and never before the character, nor before the character's `actor`
 * claim when there is one). A mystery identity's photo of either source is held to its actor claim (not emitted
 * without one), since an image can show who the identity turned out to be.
 */
export function generatePhotoClaims(
  records: CharacterRecord[],
  persons: Map<string, PersonRef>,
  claims: OutClaim[],
  picks: Map<string, PhotoCandidate>,
): PhotoClaimsResult {
  const actorAt = new Map(claims.filter((c) => c.predicate === "actor").map((c) => [c.subject, c.revealed]));
  const out: OutClaim[] = [];
  const stats = { fandom: 0, tmdb: 0, held: 0 };
  for (const r of records) {
    const person = persons.get(normTitle(r.pageTitle));
    const pick = picks.get(normTitle(r.pageTitle));
    if (!person || !pick) continue;
    const mystery = MYSTERY_IDENTITIES.has(normTitle(personName(r.pageTitle)));
    const actor = actorAt.get(person.key);
    const known = [person.introduced, ...(pick.source === "tmdb" && pick.revealAt ? [pick.revealAt] : []), ...(actor ? [actor] : [])];
    const at = mystery && actor === undefined ? undefined : known.reduce((a, b) => (compareCodes(a, b) >= 0 ? a : b));
    if (at === undefined) {
      stats.held++;
      continue;
    }
    stats[pick.source]++;
    out.push({
      key: `c-${person.key}-photo`, subject: person.key, predicate: "photo", value: pick.file,
      revealed: at, source: wikiSrcKey(at), note: pick.attribution,
    });
  }
  out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { claims: out, stats };
}
