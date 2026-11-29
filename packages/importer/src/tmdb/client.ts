import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface TmdbEpisode {
  season: number;
  episode: number;
  name: string;
  overview: string;
  airDate: string | null;
  /** TMDB image path of the episode still (e.g. "/abc.jpg"), null when TMDB has none. */
  stillPath: string | null;
}

/** One credited role of an episode (regular cast or guest star). */
export interface TmdbCredit {
  character: string;
  actor: string;
  /** TMDB profile image path of the actor ("/abc.jpg"); "" when TMDB has none. Absent in caches older than the photos. */
  profile?: string;
  /** TMDB person id; 0 when unknown. */
  personId?: number;
}

export interface TmdbClientOptions {
  apiKey: string | undefined;
  showId: number;
  fetch?: typeof fetch;
  /** Default `data/.cache/tmdb` (relative to cwd). */
  cacheDir?: string;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  /** Never touch the network: a cache miss throws. */
  offline?: boolean;
}

const BASE = "https://api.themoviedb.org/3";
export const MIN_SEASON = 1;
export const MAX_SEASON = 7;
const INVALID_KEY = "TMDB_API_KEY is missing or invalid";

interface RawEpisode {
  season_number?: number;
  episode_number?: number;
  name?: string;
  overview?: string;
  air_date?: string | null;
  still_path?: unknown;
}

function isEpisodeList(v: unknown): v is TmdbEpisode[] {
  return (
    Array.isArray(v) &&
    v.length > 0 &&
    v.every((e) => {
      const o = e as Partial<TmdbEpisode> | null;
      return (
        typeof o === "object" && o !== null && Number.isInteger(o.season) && Number.isInteger(o.episode) &&
        typeof o.name === "string" && typeof o.overview === "string" &&
        (o.airDate === null || typeof o.airDate === "string") &&
        (o.stillPath === null || typeof o.stillPath === "string")
      );
    })
  );
}

const isCreditList = (v: unknown): v is TmdbCredit[] =>
  Array.isArray(v) &&
  v.every((c) => {
    const o = c as Partial<TmdbCredit> | null;
    return typeof o === "object" && o !== null && typeof o.character === "string" && typeof o.actor === "string";
  });

const creditsOf = (list: unknown): TmdbCredit[] =>
  (Array.isArray(list) ? (list as Array<{ character?: unknown; name?: unknown; id?: unknown; profile_path?: unknown }>) : []).flatMap((c) =>
    typeof c?.character === "string" && c.character.trim() !== ""
      ? [{
          character: c.character,
          actor: typeof c.name === "string" ? c.name : "",
          profile: typeof c.profile_path === "string" && c.profile_path.startsWith("/") ? c.profile_path : "",
          personId: typeof c.id === "number" && Number.isInteger(c.id) && c.id > 0 ? c.id : 0,
        }]
      : [],
  );

export class TmdbClient {
  private readonly fetchFn: typeof fetch;
  private readonly cacheDir: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly credential: string | undefined;
  private readonly showId: number;
  private readonly offline: boolean;
  private mode: "bearer" | "query" = "bearer";

  constructor(o: TmdbClientOptions) {
    this.fetchFn = o.fetch ?? globalThis.fetch;
    this.cacheDir = o.cacheDir ?? join("data", ".cache", "tmdb");
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.maxRetries = o.maxRetries ?? 5;
    this.credential = o.apiKey;
    this.showId = o.showId;
    this.offline = o.offline === true;
  }

  /** v3 keys are short hex strings; v4 read tokens are long JWTs. */
  private looksV3(): boolean {
    return this.credential !== undefined && /^[0-9a-f]{32}$/i.test(this.credential);
  }

  async getSeason(season: number, language: string): Promise<TmdbEpisode[]> {
    if (!Number.isInteger(season) || season < MIN_SEASON || season > MAX_SEASON) {
      throw new Error(`season must be an integer between ${MIN_SEASON} and ${MAX_SEASON}`);
    }
    const cacheFile = join(
      this.cacheDir,
      `${this.showId}-s${season}-${language.replace(/[^A-Za-z0-9-]/g, "_")}.json`,
    );
    try {
      const cached: unknown = JSON.parse(readFileSync(cacheFile, "utf8"));
      if (isEpisodeList(cached)) return cached;
    } catch {
      // cache miss or unreadable cache
    }
    if (this.offline) throw new Error("offline: TMDB cache missing");
    if (!this.credential) throw new Error(INVALID_KEY);
    const body = await this.request(
      `${BASE}/tv/${this.showId}/season/${season}?language=${encodeURIComponent(language)}`,
    );
    const raw = (body as { episodes?: unknown }).episodes;
    if (!Array.isArray(raw) || raw.length === 0) throw new Error(`TMDB season ${season} returned no episodes`);
    const eps = (raw as RawEpisode[]).map(
      (e): TmdbEpisode => ({
        season: e.season_number ?? season,
        episode: e.episode_number ?? 0,
        name: e.name ?? "",
        overview: e.overview ?? "",
        airDate: e.air_date ? e.air_date : null,
        stillPath: typeof e.still_path === "string" && e.still_path.startsWith("/") ? e.still_path : null,
      }),
    );
    mkdirSync(this.cacheDir, { recursive: true });
    writeFileSync(cacheFile, JSON.stringify(eps));
    return eps;
  }

  /**
   * Who is credited in one episode: the regular cast then the guest stars, as TMDB lists them (entries without a
   * character name are dropped). Cached per episode and language.
   */
  async getEpisodeCredits(season: number, episode: number, language: string): Promise<TmdbCredit[]> {
    if (!Number.isInteger(season) || season < MIN_SEASON || season > MAX_SEASON) {
      throw new Error(`season must be an integer between ${MIN_SEASON} and ${MAX_SEASON}`);
    }
    if (!Number.isInteger(episode) || episode < 1) throw new Error("episode must be a positive integer");
    const cacheFile = join(
      this.cacheDir,
      `${this.showId}-s${season}e${episode}-credits-${language.replace(/[^A-Za-z0-9-]/g, "_")}.json`,
    );
    try {
      const cached: unknown = JSON.parse(readFileSync(cacheFile, "utf8"));
      // A list written before the photos existed has no profile paths: online it is fetched again, offline it is still served.
      if (isCreditList(cached) && (this.offline || cached.every((c) => c.profile !== undefined))) return cached;
    } catch {
      // cache miss or unreadable cache
    }
    if (this.offline) throw new Error("offline: TMDB cache missing");
    if (!this.credential) throw new Error(INVALID_KEY);
    const body = (await this.request(
      `${BASE}/tv/${this.showId}/season/${season}/episode/${episode}/credits?language=${encodeURIComponent(language)}`,
    )) as { cast?: unknown; guest_stars?: unknown };
    if (!Array.isArray(body.cast) && !Array.isArray(body.guest_stars)) throw new Error("TMDB episode credits returned no cast");
    const credits = [...creditsOf(body.cast), ...creditsOf(body.guest_stars)];
    mkdirSync(this.cacheDir, { recursive: true });
    writeFileSync(cacheFile, JSON.stringify(credits));
    return credits;
  }

  /** Credits of every listed episode, keyed by code (S#E#), sequentially. */
  async getAllCredits(episodes: Array<{ season: number; episode: number }>, language: string): Promise<Map<string, TmdbCredit[]>> {
    const out = new Map<string, TmdbCredit[]>();
    for (const e of episodes) out.set(`S${e.season}E${e.episode}`, await this.getEpisodeCredits(e.season, e.episode, language));
    return out;
  }

  /** Seasons 1..7 sequentially (season 0 / specials skipped). */
  async getAllSeasons(language: string): Promise<TmdbEpisode[]> {
    const out: TmdbEpisode[] = [];
    for (let s = MIN_SEASON; s <= MAX_SEASON; s++) out.push(...(await this.getSeason(s, language)));
    return out;
  }

  private async send(url: string): Promise<Response> {
    const secret = this.credential as string;
    const headers: Record<string, string> = { Accept: "application/json" };
    let target = url;
    if (this.mode === "bearer") headers.Authorization = `Bearer ${secret}`;
    else target = `${url}&api_key=${encodeURIComponent(secret)}`;
    try {
      return await this.fetchFn(target, { headers });
    } catch {
      // network errors may embed the URL; never surface it
      throw new Error("TMDB request failed (network error)");
    }
  }

  private async request(url: string): Promise<unknown> {
    let fellBack = false;
    for (let attempt = 0; ; attempt++) {
      const res = await this.send(url);
      if (res.status === 401) {
        if (this.mode === "bearer" && !fellBack && this.looksV3()) {
          this.mode = "query";
          fellBack = true;
          continue;
        }
        throw new Error(INVALID_KEY);
      }
      if (res.status === 429) {
        if (attempt >= this.maxRetries) throw new Error("TMDB rate limit (429): retries exhausted");
        const header = res.headers.get("Retry-After");
        const ra = header !== null && header.trim() !== "" ? Number(header) : NaN;
        await this.sleep(Number.isFinite(ra) && ra >= 0 ? ra * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      if (!res.ok) throw new Error(`TMDB request failed (HTTP ${res.status})`);
      return await res.json();
    }
  }
}
