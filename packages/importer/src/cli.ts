import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { EnvError, formatError, loadDir, UsageError, validate } from "@mentalist/pipeline";
import { FandomCache } from "./fandom/cache.ts";
import { parseCharacterPage, type CharacterRecord } from "./fandom/characters.ts";
import { FandomClient, type FandomPage, type PageImage } from "./fandom/client.ts";
import { parseEpisodePage, type EpisodeRecord } from "./fandom/episodes.ts";
import { assemble, collectLinkTargets, type Report } from "./generate/assemble.ts";
import { codeOf, DEFAULT_WIKI_BASE } from "./generate/common.ts";
import { stillFile, type OutEpisode } from "./generate/episodes.ts";
import { downloadStills, type StillJob } from "./tmdb/stills.ts";
import { photoCandidates, resolvePhotos, tmdbProfiles, type PhotoCandidate, type ResolveResult, type TmdbProfile } from "./generate/photos.ts";
import { normTitle } from "./generate/common.ts";
import { fetchEpisodeTranslations, type EpisodeTranslations } from "./generate/translations.ts";
import { FILE_NAMES, renderYaml, writeGenerated } from "./generate/write.ts";
import { loadSettings } from "./settings.ts";
import { MAX_SEASON, MIN_SEASON, TmdbClient, type TmdbCredit, type TmdbEpisode } from "./tmdb/client.ts";

const USAGE = "Usage: pnpm data:import [--skip-tmdb] [--offline] [--cache-dir <dir>]";
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
/** Bundled thumbnails: served as tiles://localhost/images/stills/<file> (see apps/desktop/src-tauri/src/tiles.rs). */
const STILLS_DIR = join(ROOT, "apps", "desktop", "public", "images", "stills");
/** Bundled character photos: served as tiles://localhost/images/characters/<file> (same protocol route as the stills). */
const PHOTOS_DIR = join(ROOT, "apps", "desktop", "public", "images", "characters");
const CHARACTER_CATEGORIES = ["Characters", "Main characters", "Recurring characters", "Minor Characters", "Side Characters"];

export interface CliArgs {
  skipTmdb: boolean;
  offline: boolean;
  /** Root of the caches (`fandom/` and `tmdb/` inside); default `data/.cache`. */
  cacheDir: string | undefined;
}

export function parseCliArgs(argv: string[]): CliArgs {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      "skip-tmdb": { type: "boolean" },
      offline: { type: "boolean" },
      "cache-dir": { type: "string" },
    },
  });
  return { skipTmdb: !!values["skip-tmdb"], offline: !!values.offline, cacheDir: values["cache-dir"] };
}

function wikiBaseOf(api: string): string {
  return api.endsWith("/api.php") ? `${api.slice(0, -"api.php".length)}wiki/` : DEFAULT_WIKI_BASE;
}

function printReport(r: Report, tmdbUsed: boolean, tr: (EpisodeTranslations & { lang: string }) | undefined): void {
  const line = (k: string, v: unknown): void => console.log(`${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  line("episodes", r.episodes);
  line("episodes without synopsis", `${r.missingSynopsis}${tmdbUsed ? "" : " (TMDB skipped)"}`);
  line("duplicate episode codes dropped", r.duplicateEpisodes);
  line("persons", r.persons);
  line("recurring", r.recurring);
  line("characters skipped (no first)", r.skippedNoFirst);
  line("characters skipped (first unresolved)", r.skippedUnresolved);
  line("person key collisions", r.keyCollisions);
  line("actor claims at introduction", r.actorsKept);
  line("actor claims moved to a later credit", r.actorsMoved);
  line("actor claims dropped (never credited)", r.actorsDropped);
  line("guest appears_in claims", r.guestClaims);
  line("guest credits without page", r.guestUnlinked);
  line("guest credits unknown person", r.guestUnknownPerson);
  line("guest credits before introduction", r.guestBeforeIntroduction);
  line("credit appears_in claims added", r.creditClaims);
  line("credit names unmatched / ambiguous / before introduction", `${r.creditUnmatched} / ${r.creditAmbiguous} / ${r.creditBeforeIntroduction}`);
  line("character photos (Fandom / TMDB / held back)", `${r.photosFandom} / ${r.photosTmdb} / ${r.photosHeld}`);
  line("fans items", r.fans);
  line("fans spoils_up_to per season", r.fansBySeason);
  line("fans items with unresolved links", r.fanUnresolvedLinkItems);
  line("fans items without own episode", r.fanNoOwnEpisodeItems);
  if (tr) line(`episode translations (${tr.lang}): synopses/missing`, `${tr.stats.synopses}/${tr.stats.missing}`);
  else if (tmdbUsed) line("episode translations", "skipped (no secondary-language data)");
}

/**
 * Photos of the characters on the strip (main and recurring): the first Fandom image of the page, else the TMDB profile
 * of the credited actor. Offline without a cached image lookup: only the files already on disk are kept.
 */
async function loadPhotos(
  client: FandomClient,
  characters: CharacterRecord[],
  credits: Map<string, TmdbCredit[]> | undefined,
  wikiBase: string,
  offline: boolean,
): Promise<ResolveResult> {
  const strip = characters.filter((c) => c.first && c.categories.some((x) => /^(main|recurring) characters$/i.test(x)));
  let fandom = new Map<string, PageImage>();
  try {
    fandom = await client.getPageImages(strip.map((c) => c.pageTitle));
  } catch (e) {
    if (!offline) throw e;
    console.log("character images: lookup skipped (offline, no cache)");
  }
  const profiles = credits ? tmdbProfiles(credits, strip.filter((c) => c.actor)) : new Map<string, TmdbProfile>();
  const cands = new Map<string, PhotoCandidate[]>(
    strip.map((c) => [normTitle(c.pageTitle), photoCandidates(c.pageTitle, { fandom: fandom.get(c.pageTitle) ?? null, tmdb: profiles.get(normTitle(c.pageTitle)) ?? null }, { wikiBase })]),
  );
  return resolvePhotos(cands, { dir: PHOTOS_DIR, offline });
}

async function run(args: CliArgs): Promise<number> {
  const settings = loadSettings(undefined, { tmdb: !args.skipTmdb });
  if (!args.skipTmdb && !args.offline && !settings.tmdbApiKey) {
    throw new EnvError("TMDB_API_KEY is not set in data-sources.txt (use --skip-tmdb to import without TMDB)");
  }
  const cacheRoot = args.cacheDir ?? join(ROOT, "data", ".cache");
  const client = new FandomClient({
    baseUrl: settings.fandomApi,
    cache: new FandomCache({ dir: join(cacheRoot, "fandom"), offline: args.offline }),
  });

  const episodes: EpisodeRecord[] = [];
  const pages: Array<{ page: FandomPage; kind: "episode" | "character" }> = [];
  for (let s = MIN_SEASON; s <= MAX_SEASON; s++) {
    for (const page of await client.getCategoryPages(`Season ${s} episodes`, { namespace: 0 })) {
      const recs = parseEpisodePage(page);
      if (recs.length === 0) continue;
      episodes.push(...recs);
      pages.push({ page, kind: "episode" });
    }
  }

  const characters: CharacterRecord[] = [];
  const seen = new Set<string>();
  for (const cat of CHARACTER_CATEGORIES) {
    for (const page of await client.getCategoryPages(cat, { namespace: 0 })) {
      if (seen.has(page.title)) continue;
      seen.add(page.title);
      const rec = parseCharacterPage(page);
      if (!rec) continue;
      characters.push(rec);
      pages.push({ page, kind: "character" });
    }
  }

  const wikiBase = wikiBaseOf(settings.fandomApi);
  const base = { episodes, characters, pages, wikiBase, tmdbShowId: settings.tmdbShowId };
  const targets = collectLinkTargets(base);
  const redirects = new Map<string, string>();
  for (const [from, to] of await client.resolveRedirects(targets)) if (from !== to) redirects.set(from, to);

  let tmdb: TmdbEpisode[] | undefined;
  let translations: (EpisodeTranslations & { lang: string }) | undefined;
  let photoRun: ResolveResult | undefined;
  const { docs, report } = await (async () => {
    if (args.skipTmdb) {
      photoRun = await loadPhotos(client, characters, undefined, wikiBase, args.offline);
      return assemble({ ...base, redirects, tmdb, photos: photoRun.picks });
    }
    const t = new TmdbClient({ apiKey: settings.tmdbApiKey, showId: settings.tmdbShowId, cacheDir: join(cacheRoot, "tmdb"), offline: args.offline });
    tmdb = await t.getAllSeasons(settings.tmdbLanguage);
    // Per-episode credits (main cast included). Offline without that cache: skipped, like the translations.
    let credits: Awaited<ReturnType<TmdbClient["getAllCredits"]>> | undefined;
    try {
      credits = await t.getAllCredits(tmdb, settings.tmdbLanguage);
    } catch (e) {
      if (!args.offline) throw e;
      console.log("episode credits: skipped (offline, no cache)");
    }
    photoRun = await loadPhotos(client, characters, credits, wikiBase, args.offline);
    const out = assemble({ ...base, redirects, tmdb, credits, photos: photoRun.picks });
    // Second language: hashes are of the English episodes just generated. Offline without its cache: skipped.
    translations = await fetchEpisodeTranslations(t, out.docs["episodes.yaml"]!["episodes"] as OutEpisode[], settings.tmdbLanguageSecondary, settings.tmdbLanguage);
    return out;
  })();
  const files: Record<string, string> = {};
  for (const name of FILE_NAMES) files[name] = renderYaml(docs[name]!);
  const i18nFiles = translations ? { "episodes.yaml": renderYaml(translations.doc) } : undefined;

  const tmp = mkdtempSync(join(tmpdir(), "mentalist-import-"));
  try {
    writeGenerated(tmp, files);
    if (i18nFiles && translations) writeGenerated(join(tmp, "i18n", translations.lang), i18nFiles);
    const { docs: loaded, i18n, errors: loadErrors } = loadDir(tmp);
    const errors = loadErrors.length ? loadErrors : validate(loaded, i18n);
    if (errors.length) {
      for (const e of errors.slice(0, 50)) console.error(formatError(e));
      console.error(`${errors.length} error(s); nothing written`);
      return 1;
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  writeGenerated(join(ROOT, "data", "canon", "generated"), files);
  if (i18nFiles && translations) writeGenerated(join(ROOT, "data", "canon", "i18n", translations.lang), i18nFiles);
  printReport(report, tmdb !== undefined, translations);
  if (tmdb) {
    // Thumbnails ship with the app but never in git (gitignored); offline runs keep what is already there.
    const wanted = new Set((docs["episodes.yaml"]!["episodes"] as OutEpisode[]).filter((e) => e.still).map((e) => e.code));
    const jobs: StillJob[] = tmdb
      .filter((e) => e.stillPath && wanted.has(codeOf(e.season, e.episode)))
      .map((e) => ({ file: stillFile(codeOf(e.season, e.episode)), path: e.stillPath as string }));
    const st = await downloadStills(jobs, { dir: STILLS_DIR, offline: args.offline });
    console.log(`episode stills: ${st.downloaded} downloaded, ${st.skipped} already present, ${st.failed} failed (${(st.bytes / 1024).toFixed(0)} KiB)${args.offline ? " (offline: nothing downloaded)" : ""}`);
  }
  if (photoRun) {
    const pr = photoRun as ResolveResult;
    console.log(`character photos: ${pr.downloaded} downloaded, ${pr.skipped} already present, ${pr.failed} candidate downloads failed (${(pr.bytes / 1024).toFixed(0)} KiB)${args.offline ? " (offline: nothing downloaded)" : ""}`);
  }
  console.log(`wrote ${FILE_NAMES.length} files to data/canon/generated`);
  if (translations) console.log(`wrote episodes.yaml to data/canon/i18n/${translations.lang}`);
  return 0;
}

/** Messages may carry page titles (canon text): print only a short generic form for non-usage errors. */
function safeMessage(e: unknown): string {
  const m = e instanceof Error ? e.message : "";
  if (/^offline mode/.test(m)) return "offline mode: cache miss";
  if (m === "offline: TMDB cache missing") return m;
  if (/^(gave up after|HTTP|api error|TMDB|Settings file)/.test(m)) return m.slice(0, 160);
  return "unexpected error";
}

export async function main(argv: string[]): Promise<number> {
  try {
    return await run(parseCliArgs(argv));
  } catch (e) {
    const argError = (e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
    if (argError) {
      console.error(`${(e as Error).message}\n${USAGE}`);
      return 2;
    }
    if (e instanceof UsageError) {
      console.error(e.showUsage ? `${e.message}\n${USAGE}` : e.message);
      return 2;
    }
    console.error(`import failed: ${safeMessage(e)}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
