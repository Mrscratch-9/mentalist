import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { photoCandidates, resolvePhotos, tmdbProfiles, type PhotoCandidate } from "../../src/generate/photos.ts";
import { BASE, ch } from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "imp-photos-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const dir = () => join(root, `d${n++}`);

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
function fake(handler: (url: string) => Response) {
  const urls: string[] = [];
  const f = (async (input: unknown) => {
    urls.push(String(input));
    return handler(String(input));
  }) as unknown as typeof fetch;
  return { f, urls };
}
const ok = () => new Response(new Uint8Array(JPEG), { status: 200 });

const FANDOM = { file: "Patrick_Jane12.jpg", url: "https://img.test/pj.jpg" };
const TMDB = { path: "/sb.jpg", personId: 11, code: "S1E3" };

describe("photoCandidates (selection rule)", () => {
  it("Fandom image first, TMDB profile as the fallback, with a plain file name per source and the attribution URL", () => {
    const c = photoCandidates("Patrick Jane", { fandom: FANDOM, tmdb: TMDB }, { wikiBase: BASE });
    expect(c).toEqual([
      { source: "fandom", file: "p-patrick-jane-f.jpg", url: "https://img.test/pj.jpg", attribution: `${BASE}File:Patrick_Jane12.jpg` },
      { source: "tmdb", file: "p-patrick-jane-t.jpg", url: "https://image.tmdb.org/t/p/w185/sb.jpg", attribution: "https://www.themoviedb.org/person/11", revealAt: "S1E3" },
    ]);
  });

  it("only TMDB when there is no Fandom image, only Fandom when there is no profile, none when neither", () => {
    expect(photoCandidates("A B", { fandom: null, tmdb: TMDB }, { wikiBase: BASE }).map((x) => x.source)).toEqual(["tmdb"]);
    expect(photoCandidates("A B", { fandom: FANDOM, tmdb: null }, { wikiBase: BASE }).map((x) => x.source)).toEqual(["fandom"]);
    expect(photoCandidates("A B", { fandom: null, tmdb: null }, { wikiBase: BASE })).toEqual([]);
  });

  it("a Fandom image that is not a JPEG (smiley PNG, SVG, WebP) is not a candidate", () => {
    for (const file of ["Smiley.png", "x.svg", "x.webp", "x.gif"]) {
      expect(photoCandidates("A B", { fandom: { file, url: "https://img.test/x" }, tmdb: TMDB }, { wikiBase: BASE }).map((x) => x.source)).toEqual(["tmdb"]);
    }
    expect(photoCandidates("A B", { fandom: { file: "X.JPEG", url: "https://img.test/x" }, tmdb: null }, { wikiBase: BASE })).toHaveLength(1);
  });

  it("no candidate when the title gives no plain file name or the name is too long", () => {
    expect(photoCandidates("???", { fandom: FANDOM, tmdb: TMDB }, { wikiBase: BASE })).toEqual([]);
    expect(photoCandidates("a".repeat(70), { fandom: FANDOM, tmdb: TMDB }, { wikiBase: BASE })).toEqual([]);
  });

  it("a TMDB person without an id still attributes to TMDB", () => {
    const [c] = photoCandidates("A B", { fandom: null, tmdb: { path: "/x.jpg", personId: 0, code: "S1E1" } }, { wikiBase: BASE });
    expect(c!.attribution).toBe("https://www.themoviedb.org");
  });
});

describe("tmdbProfiles", () => {
  const cred = (character: string, profile: string, personId = 5) => ({ character, actor: "Act", profile, personId });
  const credits = new Map([
    ["S1E2", [cred("Pat Person", "/late.jpg", 2)]],
    ["S1E1", [cred("Pat Person", "", 1), cred("Twin", "/t.jpg"), cred("Dr. Pat Person", "/first.jpg", 3)]],
  ]);
  it("first non-empty profile in episode order (and the episode of that credit) for the character whose name equals the credited character; ambiguous names are skipped", () => {
    const m = tmdbProfiles(credits, [ch("Pat Person"), ch("Twin"), ch("Twin (character)")]);
    expect(m.get("pat person")).toEqual({ path: "/first.jpg", personId: 3, code: "S1E1" });
    expect(m.has("twin")).toBe(false);
  });
  it("characters never credited get nothing", () => {
    expect(tmdbProfiles(new Map(), [ch("Pat Person")]).size).toBe(0);
  });
});

describe("resolvePhotos", () => {
  const cands = (t: string): PhotoCandidate[] => photoCandidates(t, { fandom: FANDOM, tmdb: TMDB }, { wikiBase: BASE });

  it("picks the Fandom file when it downloads, without touching TMDB", async () => {
    const d = dir();
    const { f, urls } = fake(ok);
    const r = await resolvePhotos(new Map([["patrick jane", cands("Patrick Jane")]]), { dir: d, fetch: f });
    expect(r.picks.get("patrick jane")?.source).toBe("fandom");
    expect(urls).toEqual(["https://img.test/pj.jpg"]);
    expect(readdirSync(d)).toEqual(["p-patrick-jane-f.jpg"]);
  });

  it("falls back to TMDB when the Fandom download fails (blocked, not a JPEG)", async () => {
    const d = dir();
    const { f } = fake((u) => (u.startsWith("https://img.test") ? new Response("<html>challenge</html>", { status: 200 }) : ok()));
    const r = await resolvePhotos(new Map([["patrick jane", cands("Patrick Jane")]]), { dir: d, fetch: f });
    expect(r.picks.get("patrick jane")).toMatchObject({ source: "tmdb", file: "p-patrick-jane-t.jpg" });
    expect(readdirSync(d)).toEqual(["p-patrick-jane-t.jpg"]);
    expect(r).toMatchObject({ downloaded: 1, failed: 1 });
  });

  it("no pick when every candidate fails or there are none; nothing is written", async () => {
    const d = dir();
    const { f } = fake(() => new Response("", { status: 404 }));
    const r = await resolvePhotos(new Map([["a b", cands("A B")], ["c d", []]]), { dir: d, fetch: f });
    expect(r.picks.size).toBe(0);
    expect(existsSync(d) ? readdirSync(d) : []).toEqual([]);
  });

  it("offline keeps the picks whose file is already on disk and picks nothing else", async () => {
    const d = dir();
    await resolvePhotos(new Map([["patrick jane", cands("Patrick Jane")]]), { dir: d, fetch: fake(ok).f });
    const never = (async () => {
      throw new Error("fetch must not be called");
    }) as unknown as typeof fetch;
    const r = await resolvePhotos(new Map([["patrick jane", cands("Patrick Jane")], ["a b", cands("A B")]]), { dir: d, fetch: never, offline: true });
    expect([...r.picks.keys()]).toEqual(["patrick jane"]);
    expect(r.picks.get("patrick jane")?.source).toBe("fandom");
  });
});
