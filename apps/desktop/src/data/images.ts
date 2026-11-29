import { convertFileSrc } from "@tauri-apps/api/core";

/**
 * Bundled images (never in git): `public/images/<set>/<file>` in the browser, `tiles://localhost/images/<set>/<file>`
 * in the desktop app (served by src-tauri/src/tiles.rs, which accepts the same sets and plain `.jpg` names).
 * Character photos (T4) add their set here and in tiles.rs.
 */
export type ImageSet = "stills";

/** Plain file name only: the server resolves it by name, so anything else is refused here too. */
const FILE_RE = /^[A-Za-z0-9_-]+\.jpg$/;

export interface ImageEnv {
  tauri: boolean;
  /** Tauri's `convertFileSrc(path, protocol)`. */
  convert: (path: string, protocol: string) => string;
  /** Page URL the browser resolves against. */
  origin: string;
}

/** URL of one bundled image, or null when `file` is empty or not a plain name. */
export function imageUrlFor(set: ImageSet, file: string, env: ImageEnv): string | null {
  if (!FILE_RE.test(file)) return null;
  // convertFileSrc percent-encodes "/", so convert the root once and append the segments (same as the terrain template).
  return env.tauri ? `${env.convert("images", "tiles")}/${set}/${file}` : new URL(`/images/${set}/${file}`, env.origin).href;
}

const inTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const imageUrl = (set: ImageSet, file: string): string | null =>
  imageUrlFor(set, file, { tauri: inTauri(), convert: convertFileSrc, origin: window.location.href });
