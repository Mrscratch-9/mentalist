# @mentalist/desktop

Tauri 2 + React + Vite shell. The home is the "Red room" (`design/mentalist-home/02-red-room.html`):
a 3D map (realistic by default) of California and Austin (opening on the team's current base), the progress gate, a case rail, a legend and a characters strip. The
episode list is under the **Episodes** tab.

- `pnpm dev` / `pnpm tauri dev`: run the app (`pnpm canon` compiles `public/canon.sqlite` first)
- `pnpm test`: Vitest (progress store, canon loading, home view models)
- App icon: source `assets/icon.svg` (original red smiley, also `public/favicon.svg`); rasterize to a 1024 PNG and run `pnpm tauri icon <png>` to regenerate `src-tauri/icons/*`.
- Fonts (Inter 300/400/500/600, Courier Prime) are bundled via @fontsource, no network.
- Progress lives in `src/state/progress.ts` (owner configured: season 6, episode 12). Peek (`core.peek()`,
  p+1) is React state only and is never written to storage.

## Data flow (no UI code touches tables)

`src/home/viewModel.ts` turns `KnowledgeEngine` views at one `Progress` into the rail, legend, pin and
character models. Map pins come from `getMap(p)`, cases from `getCaseFile(p, …)`, characters from visible
`person` entities with a current `recurring` claim; counts are lengths of visible rows. With no entities or claims the surfaces render
designed empty states. Claim conventions the home reads: `name`, `description`, `role` (value claims),
`actor` (shown as "Actor: …" on the card when the person has no current `role`), `coordinates`, `red_john_smiley` (marks a Red John pin), `part_of_case` (pin → case), `role_in_case`
(a visible `perpetrator` marks a case solved), `recurring` (value `"true"` on a person lists them in the characters strip; one-off victims and suspects stay case people),
`team_base` (value `"true"` on a `location`: the team's base; the camera opens on the visible location whose `team_base` claim is current and that has valid `coordinates`, and moves when progress or peek changes it. A move is a new `team_base` claim that supersedes the old one, never an edit; with no base the camera opens on Sacramento. Implemented by `currentBase` in `viewModel.ts`). Smileys and solved-case silhouettes appear only when backed by visible claims.

## Offline basemap

The 3D map is MapLibre + deck.gl over two local PMTiles extracts, California (z0-z13, about 267 MB) and the Austin metro area (z0-z13, about 8.5 MB), rendered with the same night style (one vector source per file, layer ids prefixed by the source). The files are
**never loaded whole**: pmtiles reads it with HTTP `Range` requests (`FetchSource`).

- Browser / `pnpm dev`: Vite serves `/tiles/california.pmtiles` and `/tiles/austin.pmtiles` (static server, honors `Range`).
- Tauri: the file is a bundled resource (`bundle.resources` -> `tiles/`) served by the
  `tiles://` custom protocol in `src-tauri/src/tiles.rs` (`http://tiles.localhost/...` on Windows). It answers
  `206` with `Content-Range`, reads only the requested bytes (seek + read, 4 MiB cap per response: enough for the PMTiles header, directories and any z0-z13 tile; a larger request gets a shorter `206`), answers `416`
  for missing/bad ranges, and serves only plain file names inside the bundled `tiles` directory (no traversal).
  Requests run on a fixed pool of 8 worker threads (peak response memory 8 x 4 MiB = 32 MiB), not a thread per request.
  In release builds only the bundled `tiles` resource is read; debug builds fall back to `public/tiles` in the checkout.
  The Tauri asset protocol was not used because it ignores `Range`. `cargo test` covers range parsing and the path check.
- `vite build` removes `dist/tiles` so the extract is not also embedded in the executable.

Camera: opens on the team's current base (3D tilt; downtown Sacramento before the move to Austin, Austin after it, Sacramento when there is no `team_base` claim) and flies to the new base when progress or peek changes it; zoom out (min 4.5) to frame California and Austin together; `maxBounds` is the union of both extracts plus a margin (so both regions fit in a 1440x900 window); the user can pan a little past the
extracts (dark background, no tiles). Past z13 the tiles overzoom.

Street and place labels are on, fully offline. The style's `glyphs` is `<origin>/basemap/fonts/{fontstack}/{range}.pbf` and its `sprite` is `<origin>/basemap/sprites/black`, both vendored in `public/basemap/` (about 1.3 MB: Noto Sans Regular/Medium/Italic, ranges 0-255, 256-511, 512-767, 768-1023 and 8192-8447, plus the protomaps v4 "black" sprite at 1x and 2x for road shields, one-way arrows and place dots). Fonts are SIL OFL 1.1 (`public/basemap/fonts/OFL.txt`); the sprite derives from MIT tangrams/icons (licence next to it). Vite serves them in the browser; in Tauri they are ordinary `dist` assets on the app's own origin (the same origin as the page), so no remote host is involved and the CSP needs no change (`connect-src 'self'` and `img-src 'self'`). `RedMap.tsx` renames the protomaps font stacks (`Noto Sans Regular` -> `NotoSans-Regular`) so the directories have no spaces, builds the URLs from `window.location.origin` (`new URL()` would escape the `{fontstack}` braces), and draws the labels above the 3D buildings and below the deck.gl pins. Labels use `lang: "en"`; a glyph range that is not vendored (non-Latin scripts) is a failed glyph request that MapLibre ignores: those characters are not drawn and the map keeps working (verified with a corrupt range). Pin labels are drawn by deck.gl on a canvas,
and pin icons are passed to deck.gl as a pre-decoded canvas atlas (not data: URLs).

`public/tiles/*.pmtiles` is gitignored. Each extract is bundled through its own glob (`public/tiles/california.*`, `public/tiles/austin.*`); when one is missing, `build.rs` writes a placeholder
`public/tiles/<name>.missing` (removed again once the extract exists) so `cargo check`, `tauri dev` and `tauri build` still work. Each extract is checked on its own: a missing one only leaves its region without tiles, and the basemap notice shows only when both fail. Regenerate the extract with the
[go-pmtiles](https://github.com/protomaps/go-pmtiles) CLI (pick a recent build date from https://maps.protomaps.com/builds/):

```bash
pmtiles extract https://build.protomaps.com/<YYYYMMDD>.pmtiles apps/desktop/public/tiles/california.pmtiles   --bbox=-124.5,32.5,-114.1,42.1 --maxzoom=13
pmtiles extract https://build.protomaps.com/<YYYYMMDD>.pmtiles apps/desktop/public/tiles/austin.pmtiles       --bbox=-98.1,30.05,-97.45,30.55 --maxzoom=13
```

Austin (build 20261123, z13): 338 tiles, 8.5 MB.

Size by `--maxzoom` (build 20261123): z12 = 102 MB, z13 = 267 MB (used), z14 = 636 MB (over budget).

The first ranged read is checked for the `PMTiles` magic bytes, so a dev server answering a missing file with `index.html` (200) counts as missing, and a MapLibre error on the basemap source shows the same notice.
Without the file the app still works: the map shows a notice and the legend panel lists the pins.
`maplibre-gl` is pinned to 5.24.1 on purpose: deck.gl 9.4 breaks on MapLibre 6.

## Map options and terrain (T3)

- Settings tab: **View** (3D default / 2D) and **Map style** (`realistic` default, `night`, `board`; `satellite` is in the type and listed but disabled until the satellite download exists). Stored with the language in `mentalist.settings.v1` (`mapMode`, `mapStyle`; invalid or unreadable values give the defaults).
- `src/home/mapStyles.ts` builds the MapLibre style (pure, unit-tested in `mapStyles.test.ts`): `realistic` = protomaps light flavor + hillshade + (3D only) `terrain` from a raster-dem source (Terrarium encoding, maxzoom 10); `night` = the previous dark style, unchanged; `board` = paper/ink "investigation board" flavor with only place and water labels. 2D never has `fill-extrusion` or `terrain`.
- `RedMap.tsx` switches style and mode live on the same map (`setStyle` with diff; 2D = `easeTo` pitch 0 and rotate/pitch gestures off, 3D = pitch 58 with buildings). The deck.gl overlay re-resolves its layers on `styledata`, so pins, chronology and red string persist.
- Sprites: `public/basemap/sprites/black*` (night) and `light*` (realistic, board; protomaps v4 light sprite, same MIT-derived icons, downloaded from https://protomaps.github.io/basemaps-assets/sprites/v4/ on 2026-11-28).
- **Terrain data** (`public/tiles/terrain/{z}/{x}/{y}.png`, 1563 tiles z0-10 over the California and Austin boxes, about 111 MiB, gitignored): run once with network, resumable (existing valid PNGs are skipped, temp file + rename, 4 concurrent):

```bash
pnpm --filter @mentalist/desktop terrain   # node scripts/fetch-terrain.mjs, source: AWS Terrain Tiles (Terrarium)
```

  Tiles URL contract: Tauri `tiles://localhost/terrain/{z}/{x}/{y}.png` (`http://tiles.localhost/terrain/...` on Windows, built from `convertFileSrc("terrain", "tiles")` plus the placeholders), browser `/tiles/terrain/{z}/{x}/{y}.png`. The Rust protocol serves it from the bundled `tiles/terrain` resource. `RedMap` probes `terrain/0/0/0.png` (PNG magic) and builds the style without terrain and hillshade when it is absent. `vite build` removes all of `dist/tiles` (terrain included). `tauri.conf.json` bundles the directory (`"../public/tiles/terrain": "tiles/terrain/"`); `build.rs` creates it when missing (an empty directory contributes no files and does not fail the build).

## Satellite imagery (T5, T6)

The satellite style is the realistic vector map with a raster layer of USGS "Imagery Only" tiles (public domain, max z16) drawn above it and under the labels, so anything outside the downloaded zones still shows the realistic map. It has no 3D buildings and no hillshade; in 3D it keeps the terrain. The imagery is **not** in the installer (NSIS limit ~2 GB): the app downloads it after install, and only for the case zones (about 5,900 tiles, ~130 MB).

- **Tile list**: `src-tauri/resources/satellite-tiles.json` (tile numbers only, embedded at compile time). Regenerate it with `pnpm data:satellite` (pipeline `satellite-tiles`, from the case places plus a light regional base).
- **Download**: Settings > Map style > Satellite shows a panel with the internet notice (about N MB), then Download / Resume / Cancel and a progress bar. Choosing the style never starts a download by itself. The Rust commands `satellite_status`, `satellite_start`, `satellite_cancel` and the `satellite-progress` event (`src-tauri/src/satellite.rs`) fetch 4 tiles at a time, resumable (valid files are skipped), atomic (temp file + rename), validated (JPEG magic, < 1 MB). The service answers 404 or a PNG where it has no imagery: that tile gets an empty `<z>/<x>/<y>.none` marker and counts as settled, so the set completes (`present + no_imagery == total`). After 8 failed tiles in a row the job stops with the `offline` error (resume when the connection is back). A start right after a cancel restarts the job.
- **Files**: `<LocalAppData>/<app identifier>/satellite/{z}/{x}/{y}.jpg` (Tauri `app_local_data_dir`, `satellite` subfolder).
- **`tiles://` protocol paths**: `tiles://localhost/satellite/{z}/{x}/{y}.jpg` (`http://tiles.localhost/satellite/...` on Windows, from `convertFileSrc("satellite", "tiles")` plus the placeholders), served from that folder as `image/jpeg`; a missing tile (or an unknown data dir) is an immediate empty 404. Terrain keeps `tiles/terrain/{z}/{x}/{y}.png` from the bundled resource. In the browser there is no downloader: the style falls back to the realistic map and Settings says the download is only available in the desktop app.

## CSP (`src-tauri/tauri.conf.json`)

Strict by default; the only additions over the plain app policy:

- `script-src 'self' 'wasm-unsafe-eval'`: SQLite WASM compiles its module at runtime.
  Verified in headless Chromium: without it the canon database cannot be loaded (`script-src wasm-eval`).
- `connect-src ... http://tiles.localhost tiles://localhost`: the ranged `tiles://` protocol that serves the local
  PMTiles file (`http://tiles.localhost` is the Windows/Android form, `tiles://localhost` macOS/Linux). Local app protocol only, no remote host.
- `worker-src 'self' blob:`: MapLibre starts its tile-decoding worker from a blob URL.
  Verified in headless Chromium: without it the worker is blocked (`worker-src blob`).

`img-src data:` was already there (inline SVG). 

## Build the Windows installer

Prerequisites: both map extracts present in `public/tiles/` and the terrain tiles (`pnpm terrain`) (`california.pmtiles`, `austin.pmtiles`; they are gitignored), Rust, and the Windows toolchain. The Tauri CLI downloads the NSIS tool into its own cache on first use.

```
pnpm --filter @mentalist/desktop tauri build
```

`prebuild` compiles the canon first. The only target is NSIS (no MSI): the output is `src-tauri/target/release/bundle/nsis/The Mentalist Archive_0.1.0_x64-setup.exe` (about 268 MB before the terrain, about 380 MB with it: it carries the app, both map extracts and `tiles/terrain` as the `tiles` resource; run `pnpm terrain` first). Copy that single file to the gitignored top-level `release/`; that is the only thing to hand out. The bare `mentalist.exe` does not run correctly without the `tiles/` folder next to it, so it is not distributed.

What the installer does (Spanish UI, per-user, no admin; config in `tauri.conf.json` `bundle.windows.nsis`):

1. Welcome page.
2. "Qué se instalará" page: the Tauri `licenseFile` page showing `src-tauri/installer/que-se-instala.txt` (contents with sizes, the credits and licences: Fandom CC BY-SA, TMDB notice, OpenStreetMap/Protomaps, OFL fonts). Edit that file when the contents change. It is the license page, so the button reads "Acepto".
3. Folder page (shows the required disk space). Default `%LOCALAPPDATA%\The Mentalist Archive`.
4. Copy files, then a start-menu shortcut "The Mentalist Archive" and an uninstaller (registered in Windows "Apps" with the icon and publisher "The Mentalist Archive").
5. Finish page with two checkboxes: create a desktop shortcut, and launch the app.

`/S /D=<dir>` installs silently (this also creates the desktop shortcut, since there is no finish page; interactively it is the finish-page checkbox). Branding bitmaps `src-tauri/installer/sidebar.bmp` (164x314) and `header.bmp` (150x57) are generated from `assets/icon.svg` by `node scripts/make-installer-images.mjs` (headless Chromium, no npm deps) and committed. `scripts/smoke-installed.ps1` installs silently into a temp dir, checks the files, shortcut and "Apps" entry, launches the app, samples RAM, uninstalls and verifies the cleanup.

## Geek / Fans and About / Credits

- **Geek / Fans** tab: non-canon theories and trivia from `engine.listTheories(p)` (gated by `spoils_up_to`, peek applies, never persisted). Each note shows its source page/revision URL, "Fandom contributors" and the CC BY-SA 3.0 line. View model: `buildFansModel` in `src/home/viewModel.ts`.
- **About / Credits** tab (`src/home/Credits.tsx`): Fandom (CC BY-SA 3.0), TMDB notice and logo, OpenStreetMap/Protomaps, fonts. The TMDB logo (`public/credits/tmdb-logo.svg`, "blue short" from https://www.themoviedb.org/about/logos-attribution) is bundled locally; no runtime network.

## Characters strip

Each recurring person is a fixed-width card (124px): the name on one line with an ellipsis (the full name is in the `title` tooltip), then the current visible curated `role`, else `Actor: <actor>` (`characterSubtitle` in `viewModel.ts`). The strip scrolls horizontally when there are more cards than fit; cards never shrink or overlap. A `role` is never imported: it is a curated, dated claim in `data/canon/core.yaml` that supersedes the previous one per episode.

## Language and Settings (T1c)

- UI strings live in `src/i18n/strings.ts`: a typed catalogue with `es` (Latin American Spanish, default) and `en`; `en` defines the keys and `es` must have the same ones (type + `i18n.test.ts`, which also scans `RedRoom.tsx` and `Credits.tsx` for hard-coded UI text; proper names are allow-listed). Placeholders are `{name}`; use `t(lang, key, params)` or `translator(lang)`. No i18n library.
- **Settings** tab ("Configuración"): language selector (Español / English). Stored in `localStorage` under `mentalist.settings.v1` (`src/state/settings.ts`, separate from progress; an invalid or corrupt value gives the default, Spanish). The change is immediate: UI strings and canon texts (`inLanguage`, translation when it exists, English otherwise) and `<html lang>`. Phase 3 map options (2D/3D, style) go in the same tab.
- Numbers and dates use the selected locale (es-MX / en-US): `src/i18n/format.ts`.
- The progress form accepts `fin` as well as `end` for the end of a season.
- Map labels (vector tiles) stay in the tile language; the map's accessible name is translated.
- The episode title/synopsis translations come from the TMDB secondary-language import (`data/canon/i18n/es/episodes.yaml`, see `packages/importer/README.md`).

## Case map, chronology and red string (T2b)

- **Progress pickers**: season and episode `<select>`s (episode shows `N · title` in the UI language, plus "End of season"); `pickerModel` in `src/home/navigation.ts`. Apply with **Change** as before.
- **Case list → place**: click or Enter on a case selects it and flies the camera to its place (`flyTarget` in `src/home/caseMap.ts`). The place is the location linked by a current `part_of_case` that has `case_site: "true"` and `coordinates`, else the first linked location with coordinates. A case without a place keeps the selection, does not move the camera and shows "No place on the map".
- **Keyboard**: Tab reaches the pickers, buttons, the case list (one tab stop, roving) and the chronology list; arrow keys, Home and End move inside a list (`moveIndex`), Enter activates; focus is always outlined.
- **Chronology** (map tools): a timeline over the visible (watched) cases in episode order; stepping flies the camera case to case and draws a cream path through the places up to the current step (`chronologyPath`).
- **Red string** (map tools, independent of chronology and of any basemap style): a red thread through the case places in chronological order plus red links between cases that share a person (current `role_in_case`) or an arc (arc item pointing at the case). In chronology mode it only reaches the current step (`redString`). Everything is built from engine views at the current progress, so hidden claims produce no thread or link; links to cases without a place are not drawn.

## Episode stills (T9)

- `public/images/stills/<SxEy>.jpg` (151 TMDB w300 stills, about 2.3 MiB, gitignored) are written by `pnpm data:import` (online; `--offline` downloads nothing, existing valid JPEGs are skipped, 20 s per-request timeout).
- Served by the tiles protocol at `tiles://localhost/images/stills/<name>.jpg` (`http://tiles.localhost/...` on Windows; plain `[A-Za-z0-9_-]+.jpg` names only), browser `/images/stills/...`. `tauri.conf.json` bundles the directory; `build.rs` creates it when missing (no files = no thumbnails, the build still works); `vite build` drops `dist/images` so the stills are not embedded twice.

## Character photos (T4)

- `public/images/characters/p-<slug>-f.jpg` (Fandom) or `-t.jpg` (TMDB w185 actor profile) are written by `pnpm data:import` (gitignored, shipped only in the installer; same JPEG validation, atomic write, skip existing, offline and timeout rules as the stills). Rule: the first Fandom image of the character page (MediaWiki `pageimages`, JPEG only), else the TMDB profile photo of the actor credited for that character. The Fandom image CDN (`static.wikia.nocookie.net`) answers non-browser clients with a Cloudflare challenge, which the importer does not work around: those downloads fail and the TMDB photo is used.
- Canon: one `photo` claim per character (value = file name, note = attribution URL: Fandom file page or TMDB person page), gated like any claim: a TMDB photo is revealed at the episode whose credit it came from, a mystery identity (Red John) only with its actor claim. The home reads it as `CharacterModel.photo`; the strip and the Cast tab show it and keep the initials monogram when there is none or it fails to load. The Credits tab lists one line per source kind shown.
- Served by the tiles protocol at `tiles://localhost/images/characters/<name>.jpg` (same name guard as the stills, `tiles.rs` `ImageSet::Characters`).
