import { describe, expect, it } from "vitest";
import { imageUrlFor, shownImage } from "./images";

describe("imageUrlFor", () => {
  it("builds the desktop protocol URL under tiles://localhost/images/<set>/<file>", () => {
    const convert = (file: string, protocol: string) => `${protocol}://localhost/${encodeURIComponent(file)}`;
    expect(imageUrlFor("stills", "S1E1.jpg", { tauri: true, convert, origin: "http://localhost:1420/" })).toBe("tiles://localhost/images/stills/S1E1.jpg");
  });
  it("serves from the dev/static server in a browser", () => {
    const convert = () => { throw new Error("not used"); };
    expect(imageUrlFor("stills", "S1E1.jpg", { tauri: false, convert, origin: "http://localhost:1420/" })).toBe("http://localhost:1420/images/stills/S1E1.jpg");
  });
  it("is null for an empty file or one that is not a plain name", () => {
    const o = { tauri: false, convert: () => "", origin: "http://x/" };
    for (const bad of ["", "../S1E1.jpg", "a/b.jpg", "S1E1.jpg?x", "S1E1.png"]) expect(imageUrlFor("stills", bad, o), bad).toBeNull();
  });
});

describe("character photos", () => {
  it("the characters set is served like the stills", () => {
    const convert = (file: string, protocol: string) => `${protocol}://localhost/${encodeURIComponent(file)}`;
    expect(imageUrlFor("characters", "p-patrick-jane-t.jpg", { tauri: true, convert, origin: "http://localhost:1420/" })).toBe("tiles://localhost/images/characters/p-patrick-jane-t.jpg");
    expect(imageUrlFor("characters", "p-patrick-jane-t.jpg", { tauri: false, convert, origin: "http://localhost:1420/" })).toBe("http://localhost:1420/images/characters/p-patrick-jane-t.jpg");
  });
});

describe("shownImage: a photo, or null so the monogram stays (no broken image)", () => {
  const urlOf = (set: string, file: string) => `/images/${set}/${file}`;
  it("is the URL when there is a photo that has not failed", () => {
    expect(shownImage("characters", "p-a-f.jpg", false, urlOf)).toBe("/images/characters/p-a-f.jpg");
  });
  it("is null when there is no photo, it failed to load, or the URL helper refuses the name", () => {
    expect(shownImage("characters", null, false, urlOf)).toBeNull();
    expect(shownImage("characters", "", false, urlOf)).toBeNull();
    expect(shownImage("characters", "p-a-f.jpg", true, urlOf)).toBeNull();
    expect(shownImage("characters", "../x.jpg", false, () => null)).toBeNull();
  });
});
