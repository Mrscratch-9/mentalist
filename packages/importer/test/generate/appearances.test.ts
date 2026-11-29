import { describe, expect, it } from "vitest";
import { generateAppearances, normCharacter } from "../../src/generate/appearances.ts";
import type { TmdbCredit } from "../../src/tmdb/client.ts";

const people = [
  { key: "p-patrick-jane", introduced: "S1E1", name: "Patrick Jane" },
  { key: "p-teresa-lisbon", introduced: "S1E1", name: "Teresa Lisbon" },
  { key: "p-late", introduced: "S1E3", name: "Late One" },
  { key: "p-twin-a", introduced: "S1E1", name: "Twin" },
  { key: "p-twin-b", introduced: "S1E1", name: "Twin" },
];
const c = (character: string, actor = "Someone"): TmdbCredit => ({ character, actor });
const credits = new Map<string, TmdbCredit[]>([
  ["S1E2", [c("Teresa Lisbon"), c("Patrick Jane"), c("Patrick Jane", "Second Credit"), c("Nobody Known"), c("Twin")]],
  ["S1E1", [c("Patrick Jane"), c("Late One (uncredited)")]],
  ["S1E3", [c("Late One"), c("Nobody Known")]],
]);
const opts = { tmdbShowId: 5920, have: new Set<string>() };
const url = (n: number) => `https://www.themoviedb.org/tv/5920/season/1/episode/${n}`;

describe("normCharacter", () => {
  it("lowercases, drops diacritics, parenthetical notes and splits alternatives", () => {
    expect(normCharacter("Patrick  Jane (uncredited)")).toEqual(["patrick jane"]);
    expect(normCharacter("Tomás Ñ / Sam (voice)")).toEqual(["tomas n", "sam"]);
    expect(normCharacter("  ")).toEqual([]);
  });
  it("drops a leading title and a quoted nickname so the credit compares with the plain name", () => {
    expect(normCharacter("Dr. Linus Wagner")).toEqual(["linus wagner"]);
    expect(normCharacter("Sheriff Thomas McAllister")).toEqual(["thomas mcallister"]);
    expect(normCharacter("Robert 'Bob' Kirkland")).toEqual(["robert kirkland"]);
    expect(normCharacter("Craig O'Laughlin")).toEqual(["craig o'laughlin"]);
    expect(normCharacter("Dr.")).toEqual(["dr."]);
  });
});

describe("generateAppearances", () => {
  const r = generateAppearances(credits, people, opts);
  const rows = r.claims.map((x) => [x.subject, x.predicate, x.value, x.revealed, x.source, x.note]);

  it("emits one sorted appears_in per matched character and credited episode, revealed there, sourced to TMDB", () => {
    expect(rows).toEqual([
      ["p-late", "appears_in", "S1E3", "S1E3", "src-tmdb-s1e3", url(3)],
      ["p-patrick-jane", "appears_in", "S1E1", "S1E1", "src-tmdb-s1e1", url(1)],
      ["p-patrick-jane", "appears_in", "S1E2", "S1E2", "src-tmdb-s1e2", url(2)],
      ["p-teresa-lisbon", "appears_in", "S1E2", "S1E2", "src-tmdb-s1e2", url(2)],
    ]);
    expect(r.claims[0]!.key).toBe("c-p-late-appears-s1e3");
  });
  it("emits no claim for an episode where the character is not credited", () => {
    expect(r.claims.some((x) => x.subject === "p-teresa-lisbon" && x.value === "S1E1")).toBe(false);
    expect(r.claims.some((x) => x.subject === "p-late" && x.value === "S1E2")).toBe(false);
  });
  it("skips credits before the character's introduction, counted", () => {
    expect(r.claims.some((x) => x.subject === "p-late" && x.value === "S1E1")).toBe(false);
    expect(r.stats.beforeIntroduction).toBe(1);
  });
  it("reports unmatched and ambiguous names instead of guessing", () => {
    expect(r.stats.unmatchedNames).toEqual(["nobody known"]);
    expect(r.stats.unmatched).toBe(2);
    expect(r.stats.ambiguous).toBe(1);
    expect(r.claims.some((x) => x.subject.startsWith("p-twin"))).toBe(false);
  });
  it("skips claims whose key already exists", () => {
    const k = generateAppearances(credits, people, { ...opts, have: new Set(["c-p-patrick-jane-appears-s1e1"]) });
    expect(k.claims.map((x) => x.key)).not.toContain("c-p-patrick-jane-appears-s1e1");
    expect(k.claims).toHaveLength(3);
    expect(k.stats.alreadyKnown).toBe(1);
  });
  it("is deterministic regardless of input order", () => {
    const rev = new Map([...credits].reverse());
    expect(generateAppearances(rev, [...people].reverse(), opts)).toEqual(r);
  });
  it("counts claims", () => {
    expect(r.stats.claims).toBe(4);
  });
});
