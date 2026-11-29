import type { TmdbCredit } from "../tmdb/client.ts";
import { compareCodes, parseCode, tmdbSrcKey, type OutClaim } from "./common.ts";

/** A canon person as the appearances generator needs it: the name its credits are matched on. */
export interface NamedPerson {
  key: string;
  introduced: string;
  name: string;
}

export interface AppearancesResult {
  claims: OutClaim[];
  stats: {
    claims: number;
    /** Credits whose character name matches no person. */
    unmatched: number;
    /** Distinct normalized names behind `unmatched`, sorted. */
    unmatchedNames: string[];
    /** Credits whose name matches several persons (never guessed). */
    ambiguous: number;
    beforeIntroduction: number;
    /** Appearances already present (`have`), e.g. from the wiki credits. */
    alreadyKnown: number;
  };
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Leading titles dropped before comparing ("Dr. Linus Wagner" is the character "Linus Wagner"); a bare title stays. */
const TITLE = /^(?:dr\.?|doctor|detective|sheriff|brother|mr\.?|mrs\.?|ms\.?)\s+(?=\S)/;

/** Comparable character names of a credit: lowercase ASCII, notes in parentheses, quoted nicknames and leading titles dropped, `a / b` split. */
export function normCharacter(raw: string): string[] {
  return raw
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\([^)]*\)/g, " ")
    .split("/")
    .map((p) => p.replace(/(^|\s)(['"])[^'"]+\2(?=\s)/g, " ").replace(/\s+/g, " ").trim().toLowerCase())
    .map((p) => p.replace(TITLE, ""))
    .filter((p) => p !== "");
}

/**
 * `appears_in` claims from per-episode TMDB credits: subject = the person whose name equals the credited character,
 * value = episode code, revealed at that same episode. Only exact (normalized) name matches count; unknown and
 * ambiguous names are counted, never invented. `have` holds claim keys that already exist (not re-emitted).
 */
export function generateAppearances(
  credits: Map<string, TmdbCredit[]>,
  people: NamedPerson[],
  opts: { tmdbShowId: number; have: ReadonlySet<string> },
): AppearancesResult {
  const byName = new Map<string, Map<string, NamedPerson>>();
  for (const p of people) {
    const n = normCharacter(p.name)[0];
    if (n === undefined) continue;
    const m = byName.get(n) ?? new Map<string, NamedPerson>();
    m.set(p.key, p);
    byName.set(n, m);
  }
  const claims = new Map<string, OutClaim>();
  const unmatchedNames = new Set<string>();
  const stats = { claims: 0, unmatched: 0, ambiguous: 0, beforeIntroduction: 0, alreadyKnown: 0 };
  for (const code of [...credits.keys()].sort(compareCodes)) {
    const at = parseCode(code);
    if (!at) continue;
    const note = `https://www.themoviedb.org/tv/${opts.tmdbShowId}/season/${at.season}/episode/${at.episode}`;
    const seen = new Set<string>();
    for (const credit of credits.get(code)!) {
      for (const name of normCharacter(credit.character)) {
        const found = byName.get(name);
        if (!found) {
          stats.unmatched++;
          unmatchedNames.add(name);
          continue;
        }
        if (found.size > 1) {
          stats.ambiguous++;
          continue;
        }
        const person = [...found.values()][0]!;
        if (seen.has(person.key)) continue;
        seen.add(person.key);
        if (compareCodes(code, person.introduced) < 0) {
          stats.beforeIntroduction++;
          continue;
        }
        const claimKey = `c-${person.key}-appears-${code.toLowerCase()}`;
        if (opts.have.has(claimKey)) {
          stats.alreadyKnown++;
          continue;
        }
        claims.set(claimKey, { key: claimKey, subject: person.key, predicate: "appears_in", value: code, revealed: code, source: tmdbSrcKey(code), note });
      }
    }
  }
  const out = [...claims.values()].sort((a, b) => cmp(a.subject, b.subject) || compareCodes(a.value, b.value));
  stats.claims = out.length;
  return { claims: out, stats: { ...stats, unmatchedNames: [...unmatchedNames].sort(cmp) } };
}
