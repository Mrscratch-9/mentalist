import { describe, expect, it } from "vitest";
import { KnowledgeEngine, entityId, progress, type Dataset } from "../src/index.ts";
import { dbWith } from "./helpers.ts";
import { clm, ent } from "./helpers.ts";

/** 4 episodes (S1E1-E4). Orla appears in S1E1, S1E2 and S1E4; Bram is introduced in S1E3 and appears in S1E3 and S1E4. */
function world(): Dataset {
  return {
    episodes: [1, 2, 3, 4].map((n) => ({
      epIndex: n, season: 1, number: n, title: `T${n}`, synopsis: `S${n}`, details: "", still: "",
    })),
    entities: [ent("p_orla", "person", 1), ent("p_bram", "person", 3), ent("p_cara", "person", 1)],
    claims: [
      clm("n_orla", "p_orla", "name", 1, { value: "Orla" }),
      clm("n_bram", "p_bram", "name", 3, { value: "Bram" }),
      clm("a_o1", "p_orla", "appears_in", 1, { value: "S1E1" }),
      clm("a_o2", "p_orla", "appears_in", 2, { value: "S1E2" }),
      clm("a_o4", "p_orla", "appears_in", 4, { value: "S1E4" }),
      clm("a_b3", "p_bram", "appears_in", 3, { value: "S1E3" }),
      clm("a_b4", "p_bram", "appears_in", 4, { value: "S1E4" }),
    ],
    arcItems: [], theories: [],
  };
}
const e = () => new KnowledgeEngine(dbWith(world()));

describe("appearanceCounts: watched episodes only", () => {
  it("counts only the episodes up to the progress, never later ones", () => {
    expect(e().appearanceCounts(progress(3)).get(entityId("p_orla"))).toBe(2);
    expect(e().appearanceCounts(progress(2)).get(entityId("p_orla"))).toBe(2);
    expect(e().appearanceCounts(progress(1)).get(entityId("p_orla"))).toBe(1);
    expect(e().appearanceCounts(progress(4)).get(entityId("p_orla"))).toBe(3);
  });
  it("omits characters that are not yet introduced or have no appearance on file", () => {
    const at2 = e().appearanceCounts(progress(2));
    expect(at2.has(entityId("p_bram"))).toBe(false);
    expect(at2.has(entityId("p_cara"))).toBe(false);
    expect(e().appearanceCounts(progress(0)).size).toBe(0);
  });
  it("does not let an appearance value that names a later episode count, and exposes nothing later", () => {
    const d = world();
    d.claims.push(clm("a_leak", "p_orla", "appears_in", 1, { value: "S1E4" }));
    const counts = new KnowledgeEngine(dbWith(d)).appearanceCounts(progress(1));
    expect(counts.get(entityId("p_orla"))).toBe(1);
    expect(JSON.stringify([...counts])).not.toContain("p_bram");
  });
});
