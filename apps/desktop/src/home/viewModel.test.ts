/// <reference types="node" />
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  KnowledgeEngine, inLanguage, loadDataset, peek, progress,
  type Claim, type Dataset, type Entity, type EntityKind, type SqlDriver, type SqlValue,
} from "@mentalist/core";
import { createProgressStore, memoryStorage, PROGRESS_KEY } from "../state/progress";
import { caseEpisode, characterSubtitle, buildCastRows, photoSources, buildFansModel, buildHomeModel, currentBase, DEFAULT_LANG, resolveHome } from "./viewModel";

function nodeDriver(): SqlDriver {
  const raw = new DatabaseSync(":memory:");
  return {
    all: <T>(sql: string, p?: SqlValue[]) => raw.prepare(sql).all(...(p ?? [])) as T[],
    get: <T>(sql: string, p?: SqlValue[]) => raw.prepare(sql).get(...(p ?? [])) as T | undefined,
    exec: (sql, p) => {
      if (p && p.length) raw.prepare(sql).run(...p);
      else raw.exec(sql);
    },
  };
}

// Synthetic data only. Every revealed string carries a CANARY_EP_n token.
const episodes = [1, 2, 3, 4, 5].map((n) => ({
  epIndex: n, season: 1, number: n, title: `Title ${n}`, synopsis: `Synopsis ${n}`, details: `CANARY_EP_${n} details`,
  ...(n === 5 ? {} : { still: `S1E${n}.jpg` }),
}));
const ent = (id: string, kind: EntityKind, introducedIn: number): Entity =>
  ({ id, kind, introducedIn }) as Entity;
const clm = (
  id: string, subject: string, predicate: string, revealedIn: number,
  f: { object?: string; value?: string } = {},
): Claim =>
  ({
    id, subject, predicate, object: f.object ?? null, value: f.value ?? null, revealedIn,
    supersededIn: null, supersededBy: null, status: "confirmed", sourceId: "src", note: "",
  }) as unknown as Claim;

function synthetic(): Dataset {
  return {
    episodes,
    entities: [
      ent("p_a", "person", 1), ent("p_b", "person", 3),
      ent("case_a", "case", 2), ent("case_b", "case", 4),
      ent("loc_a", "location", 2), ent("loc_b", "location", 4),
      ent("evt_a", "event", 3),
    ],
    claims: [
      clm("n_pa", "p_a", "name", 1, { value: "Person CANARY_EP_1" }),
      clm("r_pa", "p_a", "role", 1, { value: "Consultant CANARY_EP_1" }),
      clm("rec_pa", "p_a", "recurring", 1, { value: "true" }),
      clm("rec_pb", "p_b", "recurring", 3, { value: "true" }),
      clm("n_pb", "p_b", "name", 3, { value: "Mara Quill CANARY_EP_3" }),
      clm("a_pb", "p_b", "actor", 3, { value: "Actor CANARY_EP_3" }),
      clm("n_ca", "case_a", "name", 2, { value: "Case A CANARY_EP_2" }),
      clm("n_cb", "case_b", "name", 4, { value: "Case B CANARY_EP_4" }),
      clm("n_la", "loc_a", "name", 2, { value: "Dock CANARY_EP_2" }),
      clm("c_la", "loc_a", "coordinates", 2, { value: "38.5,-121.5" }),
      clm("d_la", "loc_a", "description", 2, { value: "A quiet dock CANARY_EP_2" }),
      clm("n_lb", "loc_b", "name", 4, { value: "Tower CANARY_EP_4" }),
      clm("c_lb", "loc_b", "coordinates", 4, { value: "38.6,-121.4" }),
      clm("n_ea", "evt_a", "name", 3, { value: "Mark CANARY_EP_3" }),
      clm("c_ea", "evt_a", "coordinates", 3, { value: "38.55,-121.45" }),
      clm("s_ea", "evt_a", "red_john_smiley", 3, { value: "yes" }),
      clm("k_ea", "evt_a", "part_of_case", 3, { object: "case_a" }),
      clm("ro_pb", "p_b", "role_in_case", 3, { object: "case_a", value: "perpetrator" }),
    ],
    arcItems: [], theories: [],
  };
}

function setup(data: Dataset = synthetic()) {
  const db = nodeDriver();
  loadDataset(db, data);
  return { db, engine: new KnowledgeEngine(db) };
}
const empty = (): Dataset => ({ episodes, entities: [], claims: [], arcItems: [], theories: [] });
const dump = (x: unknown) => JSON.stringify(x);

describe("buildHomeModel: empty canon", () => {
  it("gives empty pins, cases, characters and legend", () => {
    const { engine } = setup(empty());
    const m = buildHomeModel(engine, progress(3));
    expect(m.pins).toEqual([]);
    expect(m.cases).toEqual([]);
    expect(m.characters).toEqual([]);
    expect(m.legend).toEqual([]);
    expect(m.watchedEpisodes).toBe(3);
    expect(m.totalEpisodes).toBe(5);
  });
});

describe("buildHomeModel: synthetic dataset", () => {
  it("shows nothing before the first reveal", () => {
    const { engine } = setup();
    const m = buildHomeModel(engine, progress(0));
    expect([m.pins.length, m.cases.length, m.characters.length]).toEqual([0, 0, 0]);
  });

  it("p=1: only the first character", () => {
    const { engine } = setup();
    const m = buildHomeModel(engine, progress(1));
    expect(m.characters).toEqual([{ id: "p_a", name: "Person CANARY_EP_1", role: "Consultant CANARY_EP_1", actor: null, initials: "PC", episodes: null, photo: null }]);
    expect(m.cases).toEqual([]);
    expect(m.pins).toEqual([]);
  });

  it("p=2: open case and a landmark pin, nothing later", () => {
    const { engine } = setup();
    const m = buildHomeModel(engine, progress(2));
    expect(m.cases).toEqual([
      { id: "case_a", code: "1x02", title: "Case A CANARY_EP_2", solved: false, silhouette: "jane" },
    ]);
    expect(m.pins).toEqual([
      {
        id: "loc_a", label: "Dock CANARY_EP_2", kind: "landmark", position: [-121.5, 38.5],
        caseId: null, description: "A quiet dock CANARY_EP_2",
      },
    ]);
    expect(m.legend.map((l) => l.kind)).toEqual(["landmark", "hover"]);
    expect(dump(m)).not.toMatch(/CANARY_EP_[3-5]/);
  });

  it("p=3: smiley pin linked to its case, case solved, new character", () => {
    const { engine } = setup();
    const m = buildHomeModel(engine, progress(3));
    expect(m.pins.map((x) => [x.id, x.kind, x.caseId])).toEqual([
      ["loc_a", "landmark", null],
      ["evt_a", "smiley", "case_a"],
    ]);
    expect(m.cases[0]?.solved).toBe(true);
    expect(m.characters.map((c) => c.id)).toEqual(["p_a", "p_b"]);
    expect(m.legend.map((l) => l.kind)).toEqual(["smiley", "landmark", "linked", "hover"]);
    expect(dump(m)).not.toMatch(/CANARY_EP_[45]/);
  });

  it("p=4 adds the second case and pin; counts follow visible rows only", () => {
    const { engine } = setup();
    const m = buildHomeModel(engine, progress(4));
    expect(m.cases.map((c) => c.id)).toEqual(["case_a", "case_b"]);
    expect(m.pins).toHaveLength(3);
    expect(dump(m)).not.toMatch(/CANARY_EP_5/);
  });
});

describe("resolveHome", () => {
  const canon = () => setup();

  it("stored progress resolves to the gate and model", () => {
    const r = resolveHome(canon(), { season: 1, episode: 2 }, false);
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.gate).toEqual({ label: "1x02", peeking: false, canPeek: true, peekLabel: null });
    expect(r.model.cases.map((c) => c.id)).toEqual(["case_a"]);
  });

  it("peek shows p+1 and labels it", () => {
    const r = resolveHome(canon(), { season: 1, episode: 2 }, true);
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.gate).toEqual({ label: "1x02", peeking: true, canPeek: true, peekLabel: "1x03" });
    expect(r.model.pins.map((p) => p.kind)).toContain("smiley");
    expect(r.model.watchedEpisodes).toBe(3);
  });

  it("peek never persists anything", () => {
    const storage = memoryStorage();
    const store = createProgressStore(storage, { season: 1, episode: 2 });
    const r = resolveHome(canon(), store.get(), true);
    expect(r.kind).toBe("ok");
    expect(storage.getItem(PROGRESS_KEY)).toBeNull();
    expect(store.get()).toEqual({ season: 1, episode: 2 });
  });

  it("at the last episode peek is not possible and is ignored", () => {
    const r = resolveHome(canon(), { season: 1, episode: 5 }, true);
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.gate).toEqual({ label: "1x05", peeking: false, canPeek: false, peekLabel: null });
    expect(r.model.watchedEpisodes).toBe(5);
  });

  it("end-of-season progress is labelled by its last episode", () => {
    const r = resolveHome(canon(), { season: 1, episode: "end" }, false);
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.gate.label).toBe("1x05");
  });

  it("an unknown season/episode is not-found; nothing leaks", () => {
    expect(resolveHome(canon(), { season: 9, episode: 1 }, false)).toEqual({ kind: "not-found" });
  });
});

// ---- Discarded / fallback / error cases (state !== current etc.) ----
const sup = (c: Claim, supersededIn: number, supersededBy: string | null = null): Claim =>
  ({ ...c, supersededIn, supersededBy }) as Claim;

describe("buildHomeModel: superseded and discarded claims", () => {
  const data = (): Dataset => ({
    episodes,
    entities: [
      ent("p_a", "person", 1), ent("p_b", "person", 1),
      ent("case_a", "case", 1), ent("case_late", "case", 5),
      ent("loc_a", "location", 1), ent("loc_b", "location", 1),
    ],
    claims: [
      // name replaced at 3
      sup(clm("n_pa_old", "p_a", "name", 1, { value: "Old Name" }), 3, "n_pa_new"),
      clm("n_pa_new", "p_a", "name", 3, { value: "New Name" }),
      // role discarded at 2 with no replacement
      sup(clm("r_pa", "p_a", "role", 1, { value: "Old Role" }), 2),
      // names discarded at 2 with no replacement -> fallbacks
      sup(clm("n_pb", "p_b", "name", 1, { value: "Gone Name" }), 2),
      sup(clm("n_ca", "case_a", "name", 1, { value: "Gone Case" }), 2),
      sup(clm("n_la", "loc_a", "name", 1, { value: "Gone Place" }), 2),
      clm("rec_pa", "p_a", "recurring", 1, { value: "true" }),
      clm("rec_pb", "p_b", "recurring", 1, { value: "true" }),
      clm("c_la", "loc_a", "coordinates", 1, { value: "38.5,-121.5" }),
      sup(clm("d_la", "loc_a", "description", 1, { value: "Gone description" }), 2),
      // smiley and part_of_case discarded at 3
      sup(clm("s_la", "loc_a", "red_john_smiley", 1, { value: "yes" }), 3),
      sup(clm("k_la", "loc_a", "part_of_case", 1, { object: "case_a" }), 3),
      // pin pointing at a case that is not visible yet
      clm("n_lb", "loc_b", "name", 1, { value: "Second" }),
      clm("c_lb", "loc_b", "coordinates", 1, { value: "38.6,-121.4" }),
      clm("k_lb", "loc_b", "part_of_case", 1, { object: "case_late" }),
      // roles: perpetrator discarded at 4; one of two investigators discarded at 4
      sup(clm("ro_perp", "p_a", "role_in_case", 1, { object: "case_a", value: "perpetrator" }), 4),
      clm("ro_i1", "p_a", "role_in_case", 1, { object: "case_a", value: "investigator" }),
      sup(clm("ro_i2", "p_b", "role_in_case", 1, { object: "case_a", value: "investigator" }), 4),
    ],
    arcItems: [], theories: [],
  });
  const at = (n: number, d: Dataset = data(), lang?: string) => buildHomeModel(setup(d).engine, progress(n), lang);

  it("before the supersession the old claims drive values", () => {
    const m = at(1);
    expect(m.characters.map((c) => [c.name, c.role])).toEqual([["Old Name", "Old Role"], ["Gone Name", null]]);
    expect(m.cases[0]).toMatchObject({ title: "Gone Case", solved: true, silhouette: "cbi" });
    expect(m.pins[0]).toMatchObject({ id: "loc_a", label: "Gone Place", kind: "smiley", caseId: "case_a", description: "Gone description" });
  });

  it("a replaced name gives way to its replacement; a discarded one never drives the value", () => {
    const m = at(3);
    expect(m.characters[0]).toMatchObject({ name: "New Name", role: null, initials: "NN" });
    expect(dump(m)).not.toContain("Old Name");
    expect(dump(m)).not.toContain("Old Role");
  });

  it("discarded names fall back to the placeholders", () => {
    const es = at(2);
    expect(es.characters[1]).toMatchObject({ name: "Sin nombre" });
    expect(es.cases[0]?.title).toBe("Caso sin título");
    expect(es.pins[0]?.label).toBe("Lugar sin nombre");
    const m = at(2, data(), "en");
    expect(m.characters[1]).toMatchObject({ id: "p_b", name: "Unnamed", initials: "U" });
    expect(m.cases[0]?.title).toBe("Untitled case");
    expect(m.pins[0]?.label).toBe("Unnamed place");
    expect(m.pins[0]?.description).toBe("");
    expect(dump(m)).not.toMatch(/Gone/);
  });

  it("a discarded smiley and part_of_case no longer mark or link the pin", () => {
    const m = at(3);
    expect(m.pins.find((x) => x.id === "loc_a")).toMatchObject({ kind: "landmark", caseId: null });
    expect(m.legend.map((l) => l.kind)).toEqual(["landmark", "hover"]);
  });

  it("a part_of_case pointing at a case that is not visible leaves the pin unlinked", () => {
    const m = at(2);
    expect(m.pins.find((x) => x.id === "loc_b")?.caseId).toBeNull();
    expect(dump(m)).not.toContain("case_late");
  });

  it("discarded roles do not solve the case nor count toward the cbi silhouette", () => {
    expect(at(3).cases[0]).toMatchObject({ solved: true, silhouette: "cbi" });
    expect(at(4).cases[0]).toMatchObject({ solved: false, silhouette: "jane" });
  });

  it("one current investigator is jane, two are cbi", () => {
    const d = data();
    d.claims = d.claims.filter((c) => c.id !== "ro_i2");
    expect(at(1, d).cases[0]?.silhouette).toBe("jane");
  });
});

describe("buildHomeModel: characters are recurring persons only", () => {
  const chars = (d: Dataset, n: number) => buildHomeModel(setup(d).engine, progress(n)).characters.map((c) => c.id);
  const base = (claims: Claim[]): Dataset => ({
    episodes,
    entities: [ent("p_a", "person", 1), ent("p_one", "person", 1)],
    claims: [clm("n_a", "p_a", "name", 1, { value: "A" }), clm("n_o", "p_one", "name", 1, { value: "One" }), ...claims],
    arcItems: [], theories: [],
  });

  it("a person without a recurring claim is excluded", () => {
    expect(chars(base([clm("rec", "p_a", "recurring", 1, { value: "true" })]), 3)).toEqual(["p_a"]);
    expect(chars(base([]), 3)).toEqual([]);
  });

  it("a recurring value other than true does not count", () => {
    expect(chars(base([clm("rec", "p_a", "recurring", 1, { value: "false" })]), 3)).toEqual([]);
  });

  it("a recurring claim revealed later shows the person only from that episode", () => {
    const d = base([clm("rec", "p_a", "recurring", 3, { value: "true" })]);
    expect(chars(d, 2)).toEqual([]);
    expect(chars(d, 3)).toEqual(["p_a"]);
  });

  it("a superseded or discarded recurring claim does not count", () => {
    const d = base([sup(clm("rec", "p_a", "recurring", 1, { value: "true" }), 3)]);
    expect(chars(d, 2)).toEqual(["p_a"]);
    expect(chars(d, 3)).toEqual([]);
  });
});

describe("resolveHome: error branch", () => {
  it("an unexpected engine failure gives kind=error without leaking details", () => {
    const { db, engine } = setup();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Derived from the engine already in the default language, so resolveHome uses it as is.
      const boom = Object.create(inLanguage(engine, DEFAULT_LANG), {
        listEpisodes: { value: () => { throw new Error("CANARY_EP_9 secret"); } },
      }) as KnowledgeEngine;
      expect(resolveHome({ db, engine: boom }, { season: 1, episode: 2 }, false)).toEqual({ kind: "error" });
      expect(dump(spy.mock.calls)).not.toContain("CANARY_EP_9");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("solved cases", () => {
  it("a perpetrator held only as an in-show suspicion does not mark the case solved", () => {
    const data = synthetic();
    data.claims = data.claims.map((c) =>
      (c.id as string) === "ro_pb" ? ({ ...c, status: "in_show_suspicion" } as Claim) : c,
    );
    const { engine } = setup(data);
    expect(buildHomeModel(engine, progress(3)).cases[0]?.solved).toBe(false);
  });
});

describe("currentBase: camera follows the current team_base claim", () => {
  const base = (extra: Claim[] = [], supersede = true): Dataset => ({
    episodes,
    entities: [ent("loc_old", "location", 1), ent("loc_new", "location", 4), ent("loc_x", "location", 1)],
    claims: [
      clm("n_old", "loc_old", "name", 1, { value: "Old HQ CANARY_EP_1" }),
      clm("c_old", "loc_old", "coordinates", 1, { value: "38.5,-121.5" }),
      supersede
        ? sup(clm("tb_old", "loc_old", "team_base", 1, { value: "true" }), 4, "tb_new")
        : clm("tb_old", "loc_old", "team_base", 1, { value: "true" }),
      clm("n_new", "loc_new", "name", 4, { value: "New HQ CANARY_EP_4" }),
      clm("c_new", "loc_new", "coordinates", 4, { value: "30.27,-97.74" }),
      clm("tb_new", "loc_new", "team_base", 4, { value: "true" }),
      clm("c_x", "loc_x", "coordinates", 1, { value: "40,-100" }), // a place that is not a base
      ...extra,
    ],
    arcItems: [], theories: [],
  });
  const at = (data: Dataset, n: number) => {
    const { engine } = setup(data);
    return currentBase(engine, progress(n));
  };

  it("before the move: the old base", () => {
    expect(at(base(), 3)).toEqual({ id: "loc_old", position: [-121.5, 38.5] });
  });
  it("after the move: the new base, not the superseded one", () => {
    expect(at(base(), 4)).toEqual({ id: "loc_new", position: [-97.74, 30.27] });
    expect(at(base(), 5)?.id).toBe("loc_new");
  });
  it("peek across the move follows the same rule, without persisting", () => {
    const { engine } = setup(base());
    expect(currentBase(engine, peek(progress(3)))?.id).toBe("loc_new");
    expect(currentBase(engine, progress(3))?.id).toBe("loc_old");
  });
  it("no team_base claim visible: null", () => {
    expect(at(base(), 0)).toBeNull();
    expect(at(empty(), 3)).toBeNull();
  });
  it("a base without valid coordinates is not a base", () => {
    const d = base();
    d.claims = d.claims.map((c) => (c.id === "c_old" ? ({ ...c, value: "north,west" } as Claim) : c));
    expect(at(d, 3)).toBeNull();
  });
  it("without a current team_base claim after the move: null", () => {
    expect(at(base([], true), 4)?.id).toBe("loc_new");
    const d = base();
    d.claims = d.claims.filter((c) => c.id !== "tb_new");
    expect(at(d, 4)).toBeNull();
  });
});

describe("buildHomeModel: character subtitle data", () => {
  it("exposes the actor next to the current curated role (the strip shows only the role)", () => {
    const m = buildHomeModel(setup().engine, progress(3));
    expect(m.characters.map((c) => [c.id, c.role, c.actor])).toEqual([
      ["p_a", "Consultant CANARY_EP_1", null],
      ["p_b", null, "Actor CANARY_EP_3"],
    ]);
  });
  it("never shows the actor before its reveal episode", () => {
    const m = buildHomeModel(setup().engine, progress(1));
    expect(JSON.stringify(m)).not.toContain("Actor CANARY_EP_3");
  });
});

describe("characterSubtitle", () => {
  it("is the current role only; never the actor, even without a role", () => {
    expect(characterSubtitle({ role: "R", actor: "A" })).toBe("R");
    expect(characterSubtitle({ role: null, actor: "A" })).toBeNull();
    expect(characterSubtitle({ role: null, actor: "A" }, "en")).toBeNull();
    expect(characterSubtitle({ role: null, actor: null })).toBeNull();
  });
});

describe("cast section: character, actor, watched-episode count", () => {
  const withAppearances = (): Dataset => {
    const d = synthetic();
    d.claims.push(
      clm("ap_a1", "p_a", "appears_in", 1, { value: "S1E1" }),
      clm("ap_a2", "p_a", "appears_in", 2, { value: "S1E2" }),
      clm("ap_a4", "p_a", "appears_in", 4, { value: "S1E4" }),
      clm("ap_b3", "p_b", "appears_in", 3, { value: "S1E3" }),
    );
    return d;
  };
  it("counts only watched episodes: appearances before the progress, not the later one", () => {
    const m = buildHomeModel(setup(withAppearances()).engine, progress(3));
    expect(m.characters.map((c) => [c.id, c.episodes])).toEqual([["p_a", 2], ["p_b", 1]]);
    expect(JSON.stringify(m)).not.toContain("S1E4");
  });
  it("a character with no appearance on file has no count (not 0)", () => {
    const m = buildHomeModel(setup().engine, progress(3));
    expect(m.characters.map((c) => c.episodes)).toEqual([null, null]);
  });
  it("hides the actor while its credit is gated", () => {
    const m = buildHomeModel(setup(withAppearances()).engine, progress(2));
    expect(m.characters.map((c) => c.id)).toEqual(["p_a"]);
    expect(JSON.stringify(buildCastRows(m.characters))).not.toContain("Actor CANARY_EP_3");
    const later = buildCastRows(buildHomeModel(setup(withAppearances()).engine, progress(3)).characters);
    expect(later.find((r) => r.id === "p_b")?.actor).toBe("Actor CANARY_EP_3");
  });
  it("sorts by episode count descending (unknown last), then by name", () => {
    const row = (id: string, name: string, episodes: number | null) =>
      ({ id, name, role: null, actor: null, initials: "", episodes, photo: null });
    const rows = buildCastRows([row("1", "Zed", 2), row("2", "Amy", 2), row("3", "Bo", null), row("4", "Cy", 5), row("5", "Al", null)]);
    expect(rows.map((r) => r.name)).toEqual(["Cy", "Amy", "Zed", "Al", "Bo"]);
  });
});

describe("T1a: language passes through (default Spanish, English fallback)", () => {
  const tr = (targetId: string, field: "value" | "title" | "synopsis" | "body", text: string) =>
    ({ targetId, field, lang: "es", text }) as const;
  const withTr = (): Dataset => ({
    ...synthetic(),
    translations: [
      tr("n_ca", "value", "Caso A CANARY_EP_2"),
      tr("n_cb", "value", "Caso B CANARY_EP_4"), // revealed at 4: hidden at p=2
      tr("d_la", "value", "Un muelle tranquilo CANARY_EP_2"),
      tr("r_pa", "value", "Consultor CANARY_EP_1"),
      tr("2", "title", "Titulo 2"),
      tr("4", "title", "Titulo 4"),
    ],
  });

  it("buildHomeModel defaults to es: translated where present, English elsewhere", () => {
    const { engine } = setup(withTr());
    const m = buildHomeModel(engine, progress(2));
    expect(m.cases.map((c) => c.title)).toEqual(["Caso A CANARY_EP_2"]);
    expect(m.characters[0]!.role).toBe("Consultor CANARY_EP_1");
    expect(m.characters[0]!.name).toBe("Person CANARY_EP_1"); // no translation: English fallback
    expect(m.pins[0]!.description).toBe("Un muelle tranquilo CANARY_EP_2");
    expect(m.pins[0]!.label).toBe("Dock CANARY_EP_2");
    expect(m.lang).toBe("es");
  });

  it("an explicit en returns the English texts", () => {
    const { engine } = setup(withTr());
    const m = buildHomeModel(engine, progress(2), "en");
    expect(m.cases.map((c) => c.title)).toEqual(["Case A CANARY_EP_2"]);
    expect(m.lang).toBe("en");
  });

  it("the engine passed in is never changed (its own language stays)", () => {
    const { engine } = setup(withTr());
    buildHomeModel(engine, progress(2), "es");
    expect(engine.lang).toBe("en");
    expect(buildHomeModel(engine, progress(2), "en").cases[0]!.title).toBe("Case A CANARY_EP_2");
  });

  it("translations of hidden items are never part of the model", () => {
    const { engine } = setup(withTr());
    expect(dump(buildHomeModel(engine, progress(2)))).not.toContain("CANARY_EP_4");
    expect(dump(buildHomeModel(engine, progress(2)))).not.toContain("Titulo 4 ");
  });

  it("resolveHome: es by default, en on request; episode titles follow the language", () => {
    const { db, engine } = setup(withTr());
    const es = resolveHome({ db, engine }, { season: 1, episode: 2 }, false);
    if (es.kind !== "ok") throw new Error("expected ok");
    expect(es.model.cases[0]!.title).toBe("Caso A CANARY_EP_2");
    expect(es.groups[0]!.episodes.map((e) => e.title)).toEqual(["Title 1", "Titulo 2", "Title 3", "Title 4", "Title 5"].map((t, i) => (i === 3 ? "Titulo 4" : t)));
    const en = resolveHome({ db, engine }, { season: 1, episode: 2 }, false, "en");
    if (en.kind !== "ok") throw new Error("expected ok");
    expect(en.model.cases[0]!.title).toBe("Case A CANARY_EP_2");
    expect(en.groups[0]!.episodes[1]!.title).toBe("Title 2");
  });

  it("fan notes follow the language", () => {
    const d: Dataset = {
      ...synthetic(),
      theories: [{ id: "t1", title: "Theory", body: "Body", sourceUrl: "https://x.example/t", authorHandle: null, spoilsUpTo: 1, tags: [] } as never],
      translations: [tr("t1", "title", "Teoria")],
    };
    const { engine } = setup(d);
    const n = buildFansModel(engine, progress(1)).notes[0]!;
    expect([n.title, n.body]).toEqual(["Teoria", "Body"]);
    expect(buildFansModel(engine, progress(1), "en").notes[0]!.title).toBe("Theory");
  });
});

describe("T9: the selected case shows its episode (thumbnail, English title, full synopsis in the app language)", () => {
  const tr = (targetId: string, field: "title" | "synopsis", text: string) => ({ targetId, field, lang: "es", text }) as const;
  const withTr = (): Dataset => ({
    ...synthetic(),
    translations: [tr("2", "synopsis", "Sinopsis completa 2"), tr("2", "title", "Titulo 2"), tr("4", "synopsis", "Sinopsis 4")],
  });

  it("is the episode where the case is introduced: code, title, synopsis, still", () => {
    const { engine } = setup();
    expect(caseEpisode(engine, progress(2), "case_a", "en")).toEqual({
      code: "1x02", title: "Title 2", synopsis: "Synopsis 2", still: "S1E2.jpg",
    });
  });

  it("the synopsis follows the app language (English fallback); the title is always English", () => {
    const { engine } = setup(withTr());
    expect(caseEpisode(engine, progress(2), "case_a", "es")).toMatchObject({ title: "Title 2", synopsis: "Sinopsis completa 2" });
    expect(caseEpisode(engine, progress(2), "case_a", "en")).toMatchObject({ title: "Title 2", synopsis: "Synopsis 2" });
    expect(caseEpisode(setup().engine, progress(2), "case_a", "es")).toMatchObject({ synopsis: "Synopsis 2" });
  });

  it("an episode without a still has still null (no broken image)", () => {
    const d = synthetic();
    delete d.episodes[1]!.still;
    expect(caseEpisode(setup(d).engine, progress(2), "case_a", "en")!.still).toBeNull();
  });

  it("a case that is not visible yet, or unknown, gives null and leaks nothing", () => {
    const { engine } = setup(withTr());
    expect(caseEpisode(engine, progress(3), "case_b", "es")).toBeNull();
    expect(caseEpisode(engine, progress(2), "nope", "es")).toBeNull();
    expect(caseEpisode(engine, progress(2), null, "es")).toBeNull();
    expect(dump(caseEpisode(engine, progress(2), "case_a", "es"))).not.toContain("CANARY_EP");
  });
});

describe("T4: character photos are gated like the character", () => {
  const withPhotos = (): Dataset => {
    const d = synthetic();
    d.claims.push(
      clm("ph_a", "p_a", "photo", 1, { value: "p-a-f.jpg" }),
      clm("ph_b", "p_b", "photo", 4, { value: "CANARY_PHOTO_P_B.jpg" }), // the person shows at 3, the photo only at 4
    );
    return d;
  };
  const photos = (n: number) => buildHomeModel(setup(withPhotos()).engine, progress(n)).characters.map((c) => [c.id, c.photo]);

  it("a visible character with a revealed photo exposes its file name", () => {
    expect(photos(1)).toEqual([["p_a", "p-a-f.jpg"]]);
  });
  it("a visible character whose photo is revealed later has no photo yet (monogram), and the file name is not in the model", () => {
    expect(photos(3)).toEqual([["p_a", "p-a-f.jpg"], ["p_b", null]]);
    expect(JSON.stringify(buildHomeModel(setup(withPhotos()).engine, progress(3)))).not.toContain("CANARY_PHOTO_P_B");
  });
  it("the photo appears once its claim is revealed", () => {
    expect(photos(4)).toEqual([["p_a", "p-a-f.jpg"], ["p_b", "CANARY_PHOTO_P_B.jpg"]]);
  });
  it("a character without any photo claim has none", () => {
    expect(buildHomeModel(setup().engine, progress(3)).characters.map((c) => c.photo)).toEqual([null, null]);
  });
  it("the photo of a character not yet introduced is never exposed, even if its claim was revealed earlier", () => {
    const d = synthetic();
    d.claims.push(clm("ph_early", "p_b", "photo", 1, { value: "CANARY_EARLY_PHOTO.jpg" }));
    const m = buildHomeModel(setup(d).engine, progress(2));
    expect(m.characters.map((c) => c.id)).toEqual(["p_a"]);
    expect(JSON.stringify(m)).not.toContain("CANARY_EARLY_PHOTO");
  });
  it("a superseded photo does not count", () => {
    const d = synthetic();
    d.claims.push(sup(clm("ph_old", "p_a", "photo", 1, { value: "p-a-old.jpg" }), 2));
    expect(buildHomeModel(setup(d).engine, progress(3)).characters[0]!.photo).toBeNull();
  });
  it("the cast rows carry the photo too", () => {
    const rows = buildCastRows(buildHomeModel(setup(withPhotos()).engine, progress(4)).characters);
    expect(rows.map((r) => [r.id, r.photo]).sort()).toEqual([["p_a", "p-a-f.jpg"], ["p_b", "CANARY_PHOTO_P_B.jpg"]]);
  });
});

describe("T4: attribution kinds of the photos shown", () => {
  const c = (photo: string | null) => ({ photo });
  it("lists each source kind once, from the file name (-f Fandom, -t TMDB), in a fixed order", () => {
    expect(photoSources([c("p-a-t.jpg"), c("p-b-f.jpg"), c("p-c-t.jpg")])).toEqual(["fandom", "tmdb"]);
    expect(photoSources([c("p-a-t.jpg")])).toEqual(["tmdb"]);
  });
  it("is empty when no visible character has a photo (and ignores unknown names)", () => {
    expect(photoSources([c(null), c("whatever.jpg")])).toEqual([]);
    expect(photoSources([])).toEqual([]);
  });
});
