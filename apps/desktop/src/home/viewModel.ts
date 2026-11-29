/**
 * Pure view models for the Red room home. Everything here is derived from
 * KnowledgeEngine views at one Progress value: nothing reads tables directly
 * and nothing is invented. Counts are lengths of the visible rows (L6), pins
 * come from getMap (L9). Missing data gives empty lists, never placeholders.
 *
 * Claim conventions the home reads (all gated by the engine like any claim):
 *   name / description / role      value claims on any visible entity
 *   coordinates                    pins (core predicate)
 *   red_john_smiley                marks a pin as a Red John smiley
 *   part_of_case                   pin -> case link (object = case entity)
 *   role_in_case                   case file roles (core predicate)
 *   recurring                      "true" on a person puts them in the characters strip
 *   actor                          the credited actor (cast section only, never the strip; never the Fandom job)
 *   photo                          file name in the characters image set (T4), shown on the strip and in the cast section
 *   team_base                      "true" on a location marks the team's current base (map camera, see currentBase)
 *
 * Language (T1a): every builder takes an optional `lang` (default DEFAULT_LANG = "es") and reads the engine through
 * `inLanguage(engine, lang)`, so texts are the translation when one exists and English otherwise. The engine passed
 * in is never changed. Gating is the engine's: a translation is exactly as visible as the item it translates.
 */
import {
  NotFoundError, inLanguage, peek,
  type Lang, type ClaimView, type EntityId, type EntityView, type KnowledgeEngine, type Progress as CoreProgress,
  type SqlDriver,
} from "@mentalist/core";
import { listBySeason, toCoreProgress, type SeasonGroup } from "../state/coreProgress";
import type { Progress } from "../state/progress";
import { DEFAULT_UI_LANG, t, type UiLang } from "../i18n/strings";
import { buildCaseMap, type CaseMapModel } from "./caseMap";

/** Canon language -> UI language (placeholder texts); anything but Spanish reads as English. */
const uiOf = (lang: Lang): UiLang => (lang === "es" ? "es" : lang === "en" ? "en" : DEFAULT_UI_LANG);

/** Language of the app texts read from the canon unless the caller says otherwise (owner decision S2: Spanish). */
export const DEFAULT_LANG: Lang = "es";

export type PinKind = "smiley" | "landmark";
export type Silhouette = "jane" | "cbi";

export interface PinModel {
  id: string;
  label: string;
  kind: PinKind;
  /** [lon, lat] */
  position: [number, number];
  caseId: string | null;
  description: string;
}

export interface CaseModel {
  id: string;
  /** Episode code where the case is introduced, e.g. "1x02". */
  code: string;
  title: string;
  solved: boolean;
  silhouette: Silhouette;
}

export interface CharacterModel {
  id: string;
  name: string;
  role: string | null;
  /** Visible actor credit (gated like any claim); shown in the cast section only, never on the strip. */
  actor: string | null;
  initials: string;
  /** Watched episodes the character appears in (engine, gated); null when no appearance is on file. */
  episodes: number | null;
  /** Photo file name (gated: only once its claim is revealed, so never before the character); null keeps the monogram. */
  photo: string | null;
}

/** One row of the cast section: a character with the photo, the actor and the number of watched episodes. */
export type CastRow = Pick<CharacterModel, "id" | "name" | "actor" | "episodes" | "photo" | "initials">;

/** Most episodes first (unknown count last), then by name. */
export function buildCastRows(characters: CharacterModel[]): CastRow[] {
  return characters
    .map(({ id, name, actor, episodes, photo, initials }) => ({ id, name, actor, episodes, photo, initials }))
    .sort((a, b) => (b.episodes ?? -1) - (a.episodes ?? -1) || a.name.localeCompare(b.name));
}

export type PhotoSource = "fandom" | "tmdb";

/** Where the photos shown come from, once each, by the file-name suffix the importer writes (-f Fandom, -t TMDB). For the credits. */
export function photoSources(characters: Array<Pick<CharacterModel, "photo">>): PhotoSource[] {
  const kinds = new Set(characters.map((c) => /-([ft])\.jpg$/.exec(c.photo ?? "")?.[1]));
  return [...(kinds.has("f") ? (["fandom"] as const) : []), ...(kinds.has("t") ? (["tmdb"] as const) : [])];
}

export type LegendKind = "smiley" | "landmark" | "linked" | "hover";
export interface LegendItem { kind: LegendKind }

export interface HomeModel {
  pins: PinModel[];
  cases: CaseModel[];
  characters: CharacterModel[];
  legend: LegendItem[];
  watchedEpisodes: number;
  totalEpisodes: number;
  /** Language the texts were requested in (an individual text falls back to English when it has no translation). */
  lang: Lang;
}

const byIntro = (a: EntityView, b: EntityView) =>
  a.introducedIn - b.introducedIn || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Current (not discarded) visible value claims, first per subject and predicate. */
export function valueIndex(claims: ClaimView[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of claims) {
    if (c.state !== "current" || c.value === null) continue;
    const key = `${c.subject}\u0000${c.predicate}`;
    if (!out.has(key)) out.set(key, c.value);
  }
  return out;
}

const initialsOf = (name: string): string =>
  name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => [...w][0]?.toUpperCase() ?? "").join("");

export function episodeCode(season: number, number: number): string {
  return `${season}x${String(number).padStart(2, "0")}`;
}

export function buildHomeModel(base: KnowledgeEngine, p: CoreProgress, lang: Lang = DEFAULT_LANG): HomeModel {
  const engine = inLanguage(base, lang);
  const episodes = engine.listEpisodes(p);
  const claims = engine.listClaims(p);
  const values = valueIndex(claims);
  const entities = engine.listEntities(p);
  const intro = new Map(entities.map((e) => [e.id as string, e]));
  const val = (id: EntityId, predicate: string) => values.get(`${id}\u0000${predicate}`) ?? null;

  const smileyEntities = new Set(
    claims.filter((c) => c.predicate === "red_john_smiley" && c.state === "current").map((c) => c.subject as string),
  );
  const pinCase = new Map<string, string>();
  const visibleCases = new Set(entities.filter((e) => e.kind === "case").map((e) => e.id as string));
  for (const c of claims) {
    if (c.predicate === "part_of_case" && c.state === "current" && c.object && visibleCases.has(c.object)) {
      if (!pinCase.has(c.subject)) pinCase.set(c.subject, c.object);
    }
  }

  const pins: PinModel[] = engine
    .getMap(p).pins
    .map((pin) => ({ pin, e: intro.get(pin.entityId) }))
    .filter((x): x is { pin: (typeof x)["pin"]; e: EntityView } => x.e !== undefined)
    .sort((a, b) => byIntro(a.e, b.e))
    .map(({ pin }) => ({
      id: pin.entityId,
      label: val(pin.entityId, "name") ?? t(uiOf(lang), "pin.unnamed"),
      kind: smileyEntities.has(pin.entityId) ? ("smiley" as const) : ("landmark" as const),
      position: [pin.lon, pin.lat] as [number, number],
      caseId: pinCase.get(pin.entityId) ?? null,
      description: val(pin.entityId, "description") ?? "",
    }));

  const cases: CaseModel[] = entities
    .filter((e) => e.kind === "case")
    .sort(byIntro)
    .map((e) => {
      const file = engine.getCaseFile(p, e.id);
      const current = file.roles.filter((r) => r.state === "current");
      const ep = episodes[e.introducedIn - 1];
      return {
        id: e.id,
        code: ep ? episodeCode(ep.season, ep.number) : "",
        title: val(e.id, "name") ?? t(uiOf(lang), "cases.unnamed"),
        // A case is solved only when the show confirms who did it, not on a suspicion.
        solved: current.some((r) => r.role === "perpetrator" && r.status === "confirmed"),
        silhouette: current.filter((r) => r.role === "investigator").length >= 2 ? "cbi" : "jane",
      };
    });

  const appearances = engine.appearanceCounts(p);
  const characters: CharacterModel[] = entities
    .filter((e) => e.kind === "person" && val(e.id, "recurring") === "true")
    .sort(byIntro)
    .map((e) => {
      const name = val(e.id, "name") ?? t(uiOf(lang), "cast.unnamed");
      return { id: e.id, name, role: val(e.id, "role"), actor: val(e.id, "actor"), initials: initialsOf(name), episodes: appearances.get(e.id) ?? null, photo: val(e.id, "photo") };
    });

  const legend: LegendItem[] = [];
  if (pins.some((x) => x.kind === "smiley")) legend.push({ kind: "smiley" });
  if (pins.some((x) => x.kind === "landmark")) legend.push({ kind: "landmark" });
  if (pins.some((x) => x.caseId !== null)) legend.push({ kind: "linked" });
  if (pins.length > 0) legend.push({ kind: "hover" });

  return {
    pins, cases, characters, legend,
    watchedEpisodes: episodes.filter((e) => e.watched).length,
    totalEpisodes: episodes.length,
    lang,
  };
}

export interface CaseEpisodeModel {
  /** e.g. "1x02" */
  code: string;
  /** Always the English title (S9). */
  title: string;
  /** The full TMDB overview in the app language (English when there is no translation). */
  synopsis: string;
  /** Still file name, null when the episode has none. */
  still: string | null;
}

/**
 * The episode a visible case belongs to (the one that introduces it) for the info panel (S8). Null when the case is
 * unknown or not visible at `p`, so nothing of a later episode is ever read.
 */
export function caseEpisode(base: KnowledgeEngine, p: CoreProgress, caseId: string | null, lang: Lang = DEFAULT_LANG): CaseEpisodeModel | null {
  if (caseId === null) return null;
  const c = inLanguage(base, lang).listEntities(p).find((e) => e.kind === "case" && e.id === caseId);
  if (!c) return null;
  const own = inLanguage(base, lang).listEpisodes(p)[c.introducedIn - 1];
  const english = inLanguage(base, "en").listEpisodes(p)[c.introducedIn - 1];
  if (!own || !english) return null;
  return { code: episodeCode(own.season, own.number), title: english.title, synopsis: own.synopsis, still: own.still === "" ? null : own.still };
}

export const FANS_AUTHOR = "Fandom contributors";
export const FANS_LICENCE = "CC BY-SA 3.0 — adapted from The Mentalist Wiki";

export interface FanNote {
  id: string;
  title: string;
  body: string;
  /** Page and revision URL, shown as text. */
  sourceUrl: string;
  author: string;
  licence: string;
  /** Episode code of the last episode the note discusses, e.g. "1x04". */
  code: string;
  tags: string[];
  /** Fan notes are never canon. */
  canon: false;
}

export interface FansModel {
  notes: FanNote[];
  /** Length of the visible rows. */
  count: number;
}

/** Non-canon fan notes visible at `p` (the engine gates by spoils_up_to), ordered by spoils_up_to then title. */
export function buildFansModel(base: KnowledgeEngine, p: CoreProgress, lang: Lang = DEFAULT_LANG): FansModel {
  const engine = inLanguage(base, lang);
  const eps = engine.listEpisodes(p);
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  // Copy before sorting: never reorder an array the engine may share.
  const notes: FanNote[] = [...engine.listTheories(p)]
    .sort((a, b) => a.spoilsUpTo - b.spoilsUpTo || cmp(a.title, b.title) || cmp(a.id, b.id))
    .map((t) => {
      // listEpisodes returns every episode in broadcast order (watched or not), so index = ep_index - 1.
      const ep = eps[t.spoilsUpTo - 1];
      return {
        id: t.id, title: t.title, body: t.body, sourceUrl: t.sourceUrl,
        author: FANS_AUTHOR, licence: FANS_LICENCE,
        code: ep ? episodeCode(ep.season, ep.number) : "", tags: t.tags, canon: false as const,
      };
    });
  return { notes, count: notes.length };
}

export interface BaseModel {
  id: string;
  /** [lon, lat] */
  position: [number, number];
}

/**
 * The team's current base at progress `p`: the visible location with a current `team_base` claim
 * (value "true") and valid coordinates. A superseded base claim does not count. With several, the most
 * recently revealed wins. Null when there is none (the map falls back to Sacramento).
 */
export function currentBase(engine: KnowledgeEngine, p: CoreProgress): BaseModel | null {
  const kinds = new Map(engine.listEntities(p).map((e) => [e.id as string, e.kind]));
  const pins = new Map(engine.getMap(p).pins.map((x) => [x.entityId as string, x]));
  const bases = engine
    .listClaims(p, { predicate: "team_base" })
    .filter((c) => c.state === "current" && c.value === "true" && kinds.get(c.subject) === "location" && pins.has(c.subject))
    .sort((a, b) => b.revealedIn - a.revealedIn || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const top = bases[0];
  const pin = top && pins.get(top.subject);
  return top && pin ? { id: top.subject, position: [pin.lon, pin.lat] } : null;
}

export interface GateModel {
  /** Label of the owner's persisted progress, e.g. "6x09". */
  label: string;
  peeking: boolean;
  canPeek: boolean;
  /** Label of the peeked episode while peeking. */
  peekLabel: string | null;
}

export type HomeResult =
  | { kind: "ok"; model: HomeModel; caseEpisodeOf: (caseId: string | null) => CaseEpisodeModel | null; gate: GateModel; groups: SeasonGroup[]; base: BaseModel | null; fans: FansModel; caseMap: CaseMapModel }
  | { kind: "not-found" }
  | { kind: "error" };

function labelAt(engine: KnowledgeEngine, p: CoreProgress, lang: Lang): string {
  const ep = engine.listEpisodes(p)[p.epIndex - 1];
  return ep && ep.watched ? episodeCode(ep.season, ep.number) : t(uiOf(lang), "gate.nothingYet");
}

/**
 * Resolve the stored progress, optionally peek (p+1, held by the caller and
 * never persisted here), and build everything the home needs from that one value.
 */
export function resolveHome(
  canon: { db: SqlDriver; engine: KnowledgeEngine },
  stored: Progress,
  wantPeek: boolean,
  lang: Lang = DEFAULT_LANG,
): HomeResult {
  try {
    const engine = inLanguage(canon.engine, lang);
    const base = toCoreProgress(canon.db, stored);
    const total = engine.listEpisodes(base).length;
    const canPeek = base.epIndex < total;
    const peeking = wantPeek && canPeek;
    const eff = peeking ? peek(base) : base;
    return {
      kind: "ok",
      model: buildHomeModel(engine, eff, lang),
      caseEpisodeOf: (caseId) => caseEpisode(engine, eff, caseId, lang),
      groups: listBySeason(engine, eff),
      base: currentBase(engine, eff),
      fans: buildFansModel(engine, eff, lang),
      caseMap: buildCaseMap(engine, eff, lang),
      gate: {
        label: labelAt(engine, base, lang),
        peeking,
        canPeek,
        peekLabel: peeking ? labelAt(engine, eff, lang) : null,
      },
    };
  } catch (e) {
    if (e instanceof NotFoundError) return { kind: "not-found" };
    console.error("Series data query failed:", e instanceof Error ? e.name : "unknown error");
    return { kind: "error" };
  }
}

/** Second line of a character card: the current curated role in the series, else nothing (never the actor). */
export function characterSubtitle(c: Pick<CharacterModel, "role" | "actor">, _lang: Lang = DEFAULT_LANG): string | null {
  return c.role;
}
