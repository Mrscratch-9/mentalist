import type { CharacterRecord } from "../fandom/characters.ts";
import type { FandomPage } from "../fandom/client.ts";
import type { EpisodeRecord } from "../fandom/episodes.ts";
import { extractLinks } from "../fandom/wikitext.ts";
import type { TmdbCredit, TmdbEpisode } from "../tmdb/client.ts";
import { generateAppearances } from "./appearances.ts";
import { generateCharacters } from "./characters.ts";
import { codeOf, compareCodes, normTitle } from "./common.ts";
import { generateEpisodes } from "./episodes.ts";
import { buildPhrases, generateFans, triviaText, type FanPage } from "./fans.ts";
import { generateGuests } from "./guests.ts";
import { createLinkResolver } from "./links.ts";
import { generatePhotoClaims, type PhotoCandidate } from "./photos.ts";

export interface AssembleInput {
  episodes: EpisodeRecord[];
  characters: CharacterRecord[];
  /** Episode and character pages whose Trivia section feeds the fans section. */
  pages: Array<{ page: FandomPage; kind: "episode" | "character" }>;
  redirects?: Map<string, string>;
  tmdb?: TmdbEpisode[] | undefined;
  /** TMDB credits per episode code (S#E#): who appears in each episode, main cast included. */
  credits?: Map<string, TmdbCredit[]> | undefined;
  tmdbShowId?: number;
  /** The photo (downloaded file + attribution) of each character, by normalized page title; see resolvePhotos. */
  photos?: Map<string, PhotoCandidate> | undefined;
  wikiBase: string;
}

/** Counts only: nothing here carries canon text. */
export interface Report {
  episodes: number;
  missingSynopsis: number;
  duplicateEpisodes: number;
  persons: number;
  recurring: number;
  skippedNoFirst: number;
  skippedUnresolved: number;
  keyCollisions: number;
  actorsKept: number;
  actorsMoved: number;
  actorsDropped: number;
  guestClaims: number;
  guestUnlinked: number;
  guestUnknownPerson: number;
  guestBeforeIntroduction: number;
  creditClaims: number;
  creditUnmatched: number;
  creditAmbiguous: number;
  creditBeforeIntroduction: number;
  photosFandom: number;
  photosTmdb: number;
  /** Photos downloaded but not emitted: no actor claim to reveal them at. */
  photosHeld: number;
  fans: number;
  fansBySeason: Record<number, number>;
  fanUnresolvedLinkItems: number;
  fanNoOwnEpisodeItems: number;
}

export interface Assembled {
  docs: Record<string, Record<string, unknown>>;
  report: Report;
}

/** Link targets (not already page titles we hold) whose redirects the caller should resolve first. */
export function collectLinkTargets(input: AssembleInput): string[] {
  const known = new Set<string>();
  for (const e of input.episodes) known.add(normTitle(e.pageTitle));
  for (const c of input.characters) known.add(normTitle(c.pageTitle));
  const out = new Map<string, string>();
  const add = (t: string | null | undefined): void => {
    if (t && !known.has(normTitle(t)) && !out.has(normTitle(t))) out.set(normTitle(t), t);
  };
  for (const c of input.characters) add(c.first);
  for (const e of input.episodes) for (const cr of [...e.guests, ...e.recurring]) add(cr.characterPage);
  for (const p of input.pages) {
    for (const l of extractLinks(triviaText(p.page.wikitext))) add(l.target);
  }
  return [...out.values()];
}

export function assemble(input: AssembleInput): Assembled {
  const opts = { wikiBase: input.wikiBase };
  const eps = generateEpisodes(input.episodes, input.tmdb, {
    ...opts,
    ...(input.tmdbShowId !== undefined ? { tmdbShowId: input.tmdbShowId } : {}),
  });
  const base = createLinkResolver({ episodes: input.episodes, ...(input.redirects ? { redirects: input.redirects } : {}) });
  const chars = generateCharacters(input.characters, base, { ...opts, episodes: input.episodes });
  const photos = generatePhotoClaims(input.characters, chars.personsByTitle, chars.claims, input.photos ?? new Map());
  const charClaims = [...chars.claims, ...photos.claims].sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  const resolver = createLinkResolver({
    episodes: input.episodes,
    ...(input.redirects ? { redirects: input.redirects } : {}),
    persons: chars.personsByTitle,
  });
  const guests = generateGuests(input.episodes, resolver, opts);
  // Credits only for episodes that have a TMDB source claim to cite.
  const tmdbCodes = new Set((input.tmdb ?? []).map((t) => codeOf(t.season, t.episode)));
  const credits = new Map([...(input.credits ?? [])].filter(([code]) => input.tmdbShowId !== undefined && tmdbCodes.has(code)));
  const names = new Map(chars.claims.filter((c) => c.predicate === "name").map((c) => [c.subject, c.value]));
  const appearances = generateAppearances(
    credits,
    chars.entities.flatMap((ent) => (names.has(ent.key) ? [{ key: ent.key, introduced: ent.introduced, name: names.get(ent.key)! }] : [])),
    { tmdbShowId: input.tmdbShowId ?? 0, have: new Set(guests.claims.map((c) => c.key)) },
  );
  const appearsClaims = [...guests.claims, ...appearances.claims].sort(
    (a, b) => (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0) || compareCodes(a.value, b.value),
  );

  const fanPages: FanPage[] = input.pages.map(({ page, kind }) => ({
    page,
    kind,
    own: kind === "episode" ? (resolver.episode(page.title)?.last ?? null) : (resolver.person(page.title)?.introduced ?? null),
    last: kind === "character" ? (chars.lastByTitle.get(normTitle(page.title)) ?? null) : null,
  }));
  const fans = generateFans(fanPages, resolver, { ...opts, phrases: buildPhrases(input.episodes, input.characters, chars.personsByTitle) });

  return {
    docs: {
      "episodes.yaml": { episodes: eps.episodes, sources: eps.sources },
      "characters.yaml": { entities: chars.entities, claims: charClaims },
      "guests.yaml": { claims: appearsClaims },
      "fans.yaml": { theories: fans.theories },
    },
    report: {
      episodes: eps.stats.total,
      missingSynopsis: eps.stats.missingSynopsis,
      duplicateEpisodes: eps.stats.duplicates,
      persons: chars.stats.persons,
      recurring: chars.stats.recurring,
      skippedNoFirst: chars.stats.skippedNoFirst,
      skippedUnresolved: chars.stats.skippedUnresolved,
      keyCollisions: chars.stats.keyCollisions,
      actorsKept: chars.stats.actorsKept,
      actorsMoved: chars.stats.actorsMoved,
      actorsDropped: chars.stats.actorsDropped,
      guestClaims: guests.stats.claims,
      guestUnlinked: guests.stats.unlinked,
      guestUnknownPerson: guests.stats.unknownPerson,
      guestBeforeIntroduction: guests.stats.beforeIntroduction,
      creditClaims: appearances.stats.claims,
      creditUnmatched: appearances.stats.unmatched,
      creditAmbiguous: appearances.stats.ambiguous,
      creditBeforeIntroduction: appearances.stats.beforeIntroduction,
      photosFandom: photos.stats.fandom,
      photosTmdb: photos.stats.tmdb,
      photosHeld: photos.stats.held,
      fans: fans.stats.items,
      fansBySeason: fans.stats.bySeason,
      fanUnresolvedLinkItems: fans.stats.unresolvedLinkItems,
      fanNoOwnEpisodeItems: fans.stats.noOwnEpisodeItems,
    },
  };
}
