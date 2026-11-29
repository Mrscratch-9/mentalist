import { describe, expect, it } from "vitest";
import { imageUrlFor } from "./images";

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
