use std::path::Path;

/// Bundled basemap extracts (`public/tiles/<name>.pmtiles`, gitignored). When one is absent, write a small
/// non-pmtiles placeholder `<name>.missing` next to it so its resource glob (`<name>.*`) still matches and the
/// build works; the app then answers 404 for that extract. The map keeps working with the other extract and
/// shows its "basemap could not be loaded" notice only when every extract is missing.
const EXTRACTS: [&str; 2] = ["california", "austin"];

fn main() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../public/tiles");
    println!("cargo:rerun-if-changed={}", dir.display());
    let _ = std::fs::create_dir_all(&dir);
    // Terrain tiles (`public/tiles/terrain/{z}/{x}/{y}.png`, gitignored, see scripts/fetch-terrain.mjs) are bundled as a
    // directory resource. An empty directory contributes no files and does not fail the build, so only the directory
    // has to exist; without tiles the map simply has no relief.
    let terrain = dir.join("terrain");
    println!("cargo:rerun-if-changed={}", terrain.display());
    let _ = std::fs::create_dir_all(&terrain);
    // Episode stills and other images (`public/images/<set>/`, gitignored, written by `pnpm data:import`) are bundled
    // the same way: only the directory has to exist; without files the app shows no thumbnails.
    let images = Path::new(env!("CARGO_MANIFEST_DIR")).join("../public/images");
    println!("cargo:rerun-if-changed={}", images.display());
    let _ = std::fs::create_dir_all(&images);
    for name in EXTRACTS {
        let extract = dir.join(format!("{name}.pmtiles"));
        println!("cargo:rerun-if-changed={}", extract.display());
        let placeholder = dir.join(format!("{name}.missing"));
        if extract.exists() {
            let _ = std::fs::remove_file(&placeholder); // never bundle a stale placeholder
        } else {
            let note = format!("Placeholder: {name}.pmtiles is missing (see apps/desktop/README.md, Offline basemap).\n");
            let _ = std::fs::write(&placeholder, note);
        }
    }
    tauri_build::build()
}
