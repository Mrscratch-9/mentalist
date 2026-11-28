//! Satellite tile downloader (USGS Imagery Only, public domain) for the case zones.
//!
//! The tile list is a neutral asset (`resources/satellite-tiles.json`, tile numbers only) embedded at compile time.
//! Tiles go to `<app local data>/satellite/{z}/{x}/{y}.jpg` and are served by the `tiles://` protocol (`tiles.rs`).
//! The job is resumable (valid files are skipped), atomic (temp file + rename), runs 4 downloads at once on plain
//! threads, and stops promptly on cancel.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{Emitter, Manager};

use crate::tiles::MAX_ZOOM;

const TILE_LIST: &str = include_str!("../resources/satellite-tiles.json");
const USER_AGENT: &str = "TheMentalistArchive/0.1";
const CONCURRENCY: usize = 4;
/// Retries after the first attempt, for network errors and 5xx answers.
const RETRIES: u32 = 2;
const MAX_TILE_BYTES: usize = 1024 * 1024;
const EMIT_EVERY: Duration = Duration::from_millis(250);
pub const PROGRESS_EVENT: &str = "satellite-progress";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tile {
    pub z: u32,
    pub x: u32,
    pub y: u32,
}

/// Parses the tile list asset: `{"zooms": {"<z>": [[y, x0, x1, x0, x1, ...], ...]}, ...}` (inclusive x ranges).
pub fn parse_tile_list(json: &str) -> Result<Vec<Tile>, String> {
    let v: serde_json::Value = serde_json::from_str(json).map_err(|e| format!("tile list: {e}"))?;
    let zooms = v.get("zooms").and_then(|z| z.as_object()).ok_or("tile list: missing zooms")?;
    let num = |n: &serde_json::Value| n.as_u64().and_then(|n| u32::try_from(n).ok()).ok_or("tile list: bad number");
    let mut out = Vec::new();
    for (z, rows) in zooms {
        let z: u32 = z.parse().map_err(|_| "tile list: bad zoom")?;
        if z > MAX_ZOOM {
            return Err("tile list: zoom out of range".into());
        }
        let side = 1u32 << z;
        for row in rows.as_array().ok_or("tile list: bad rows")? {
            let row = row.as_array().ok_or("tile list: bad row")?;
            let y = num(row.first().ok_or("tile list: empty row")?)?;
            let ranges = &row[1..];
            if y >= side || ranges.len() % 2 != 0 {
                return Err("tile list: bad row".into());
            }
            for pair in ranges.chunks(2) {
                let (x0, x1) = (num(&pair[0])?, num(&pair[1])?);
                if x0 > x1 || x1 >= side {
                    return Err("tile list: bad range".into());
                }
                out.extend((x0..=x1).map(|x| Tile { z, x, y }));
            }
        }
    }
    out.sort_by_key(|t| (t.z, t.y, t.x));
    Ok(out)
}

fn tiles() -> Result<&'static [Tile], String> {
    static LIST: OnceLock<Result<Vec<Tile>, String>> = OnceLock::new();
    LIST.get_or_init(|| parse_tile_list(TILE_LIST)).as_ref().map(|v| v.as_slice()).map_err(|e| e.clone())
}

/// `<root>/<z>/<x>/<y>.jpg`
pub fn target_path(root: &Path, t: Tile) -> PathBuf {
    root.join(t.z.to_string()).join(t.x.to_string()).join(format!("{}.jpg", t.y))
}

/// USGS order is `{z}/{y}/{x}`.
pub fn tile_url(t: Tile) -> String {
    format!("https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{}/{}/{}", t.z, t.y, t.x)
}

/// A JPEG (`FF D8` magic) under 1 MB.
pub fn is_valid_jpeg(bytes: &[u8]) -> bool {
    bytes.len() >= 4 && bytes.len() < MAX_TILE_BYTES && bytes[0] == 0xFF && bytes[1] == 0xD8
}

/// PNG signature: how the service says "no JPEG imagery here" with a 200.
fn is_png(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A])
}

/// Size of an existing valid tile file, else `None` (missing, empty, too big or not a JPEG).
fn existing_size(path: &Path) -> Option<u64> {
    let len = std::fs::metadata(path).ok()?.len();
    if len < 4 || len >= MAX_TILE_BYTES as u64 {
        return None;
    }
    let mut magic = [0u8; 2];
    std::fs::File::open(path).ok()?.read_exact(&mut magic).ok()?;
    (magic == [0xFF, 0xD8]).then_some(len)
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Status {
    pub total: u64,
    pub present: u64,
    pub bytes_on_disk: u64,
    pub running: bool,
    pub last_error: Option<String>,
    /// Tiles the service has no imagery for (404) in the current run.
    pub no_imagery: u64,
    /// Tiles that failed after their retries in the current run.
    pub failed: u64,
}

#[derive(Default)]
struct Inner {
    running: AtomicBool,
    cancel: AtomicBool,
    present: AtomicU64,
    bytes: AtomicU64,
    no_imagery: AtomicU64,
    failed: AtomicU64,
    last_error: Mutex<Option<String>>,
}

/// Managed Tauri state.
#[derive(Clone, Default)]
pub struct SatelliteState(Arc<Inner>);

impl Inner {
    fn status(&self, total: u64) -> Status {
        Status {
            total,
            present: self.present.load(SeqCst),
            bytes_on_disk: self.bytes.load(SeqCst),
            running: self.running.load(SeqCst),
            last_error: self.last_error.lock().ok().and_then(|e| e.clone()),
            no_imagery: self.no_imagery.load(SeqCst),
            failed: self.failed.load(SeqCst),
        }
    }

    fn set_error(&self, msg: String) {
        if let Ok(mut e) = self.last_error.lock() {
            *e = Some(msg);
        }
    }
}

/// Counts valid files already on disk: `(present, bytes)`.
fn scan(root: &Path, list: &[Tile]) -> (u64, u64) {
    list.iter().filter_map(|t| existing_size(&target_path(root, *t))).fold((0, 0), |(n, b), len| (n + 1, b + len))
}

enum Fetch {
    Done(Vec<u8>),
    NoImagery,
    Failed(String),
    Cancelled,
}

/// Sleeps `d`, waking early on cancel.
fn sleep_unless_cancelled(inner: &Inner, d: Duration) {
    let end = Instant::now() + d;
    while Instant::now() < end && !inner.cancel.load(SeqCst) {
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// `Ok(Ok(bytes))` = tile, `Ok(Err(()))` = 404, `Err((message, retryable))` = failure.
fn fetch_once(client: &reqwest::blocking::Client, t: Tile) -> Result<Result<Vec<u8>, ()>, (String, bool)> {
    let resp = client.get(tile_url(t)).send().map_err(|e| (format!("network: {}", e.without_url()), true))?;
    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Ok(Err(()));
    }
    if !status.is_success() {
        return Err((format!("http {}", status.as_u16()), status.is_server_error()));
    }
    let mut body = Vec::new();
    resp.take(MAX_TILE_BYTES as u64 + 1).read_to_end(&mut body).map_err(|e| (format!("network: {e}"), true))?;
    if is_png(&body) {
        // The service answers 200 with a PNG (a blank "no data" tile or an alpha edge tile) where it has no JPEG imagery.
        return Ok(Err(()));
    }
    if !is_valid_jpeg(&body) {
        return Err(("not a valid jpeg".into(), true));
    }
    Ok(Ok(body))
}

fn fetch(inner: &Inner, client: &reqwest::blocking::Client, t: Tile) -> Fetch {
    let mut attempt = 0;
    loop {
        if inner.cancel.load(SeqCst) {
            return Fetch::Cancelled;
        }
        match fetch_once(client, t) {
            Ok(Ok(body)) => return Fetch::Done(body),
            Ok(Err(())) => return Fetch::NoImagery,
            Err((msg, retryable)) => {
                if !retryable || attempt >= RETRIES {
                    return Fetch::Failed(msg);
                }
                sleep_unless_cancelled(inner, Duration::from_millis(500 << attempt));
                attempt += 1;
            }
        }
    }
}

/// Temp file + rename in the same directory.
fn write_atomic(path: &Path, body: &[u8]) -> std::io::Result<()> {
    std::fs::create_dir_all(path.parent().expect("tile path has a parent"))?;
    let tmp = path.with_extension("jpg.tmp");
    std::fs::write(&tmp, body)?;
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

/// Runs the job on the calling thread (plus 4 workers). `emit` gets the status, throttled to ~4 per second.
fn run_job(inner: &Inner, root: &Path, list: &[Tile], emit: &(dyn Fn(Status) + Sync)) {
    let total = list.len() as u64;
    let (present, bytes) = scan(root, list);
    inner.present.store(present, SeqCst);
    inner.bytes.store(bytes, SeqCst);
    let todo: Vec<Tile> = list.iter().copied().filter(|t| existing_size(&target_path(root, *t)).is_none()).collect();
    let client = match reqwest::blocking::Client::builder()
        .user_agent(USER_AGENT)
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            inner.set_error(format!("client: {e}"));
            return;
        }
    };
    let next = AtomicUsize::new(0);
    let last_emit = Mutex::new(Instant::now() - EMIT_EVERY);
    let tick = || {
        if let Ok(mut last) = last_emit.lock() {
            if last.elapsed() >= EMIT_EVERY {
                *last = Instant::now();
                emit(inner.status(total));
            }
        }
    };
    std::thread::scope(|s| {
        for _ in 0..CONCURRENCY {
            s.spawn(|| loop {
                // Each tile is visited exactly once per run, so a 404 is never retried within it.
                let i = next.fetch_add(1, SeqCst);
                let Some(t) = todo.get(i).copied() else { return };
                if inner.cancel.load(SeqCst) {
                    return;
                }
                match fetch(inner, &client, t) {
                    Fetch::Done(body) => match write_atomic(&target_path(root, t), &body) {
                        Ok(()) => {
                            inner.present.fetch_add(1, SeqCst);
                            inner.bytes.fetch_add(body.len() as u64, SeqCst);
                        }
                        Err(e) => {
                            inner.failed.fetch_add(1, SeqCst);
                            inner.set_error(format!("write: {e}"));
                        }
                    },
                    Fetch::NoImagery => {
                        inner.no_imagery.fetch_add(1, SeqCst);
                    }
                    Fetch::Failed(msg) => {
                        inner.failed.fetch_add(1, SeqCst);
                        inner.set_error(msg);
                    }
                    Fetch::Cancelled => return,
                }
                tick();
            });
        }
    });
}

/// Clears `running` even if the job panics.
struct RunGuard(Arc<Inner>);

impl Drop for RunGuard {
    fn drop(&mut self) {
        self.0.running.store(false, SeqCst);
    }
}

fn satellite_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path().app_local_data_dir().map(|d| d.join("satellite")).map_err(|e| e.to_string())
}

/// Folder the `tiles://satellite/...` requests read (empty path when the data dir is unknown: every tile is a 404).
pub fn dir_or_empty(app: &tauri::AppHandle) -> PathBuf {
    satellite_dir(app).unwrap_or_default()
}

#[tauri::command]
pub async fn satellite_status(app: tauri::AppHandle, state: tauri::State<'_, SatelliteState>) -> Result<Status, String> {
    let list = tiles()?;
    if state.0.running.load(SeqCst) {
        return Ok(state.0.status(list.len() as u64));
    }
    let (present, bytes) = scan(&satellite_dir(&app)?, list);
    state.0.present.store(present, SeqCst);
    state.0.bytes.store(bytes, SeqCst);
    Ok(state.0.status(list.len() as u64))
}

/// Starts the download; if one is already running it just returns its status.
#[tauri::command]
pub async fn satellite_start(app: tauri::AppHandle, state: tauri::State<'_, SatelliteState>) -> Result<Status, String> {
    let list = tiles()?;
    let root = satellite_dir(&app)?;
    let inner = state.0.clone();
    if inner.running.swap(true, SeqCst) {
        return Ok(inner.status(list.len() as u64));
    }
    inner.cancel.store(false, SeqCst);
    inner.no_imagery.store(0, SeqCst);
    inner.failed.store(0, SeqCst);
    if let Ok(mut e) = inner.last_error.lock() {
        *e = None;
    }
    let started = inner.status(list.len() as u64);
    std::thread::spawn(move || {
        let _guard = RunGuard(inner.clone());
        let total = list.len() as u64;
        let emit = |s: Status| {
            let _ = app.emit(PROGRESS_EVENT, s);
        };
        run_job(&inner, &root, list, &emit);
        inner.running.store(false, SeqCst);
        emit(inner.status(total));
    });
    Ok(started)
}

#[tauri::command]
pub async fn satellite_cancel(state: tauri::State<'_, SatelliteState>) -> Result<(), String> {
    state.0.cancel.store(true, SeqCst);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_list_parses_and_is_in_range() {
        let list = tiles().expect("asset parses");
        assert!(list.len() > 1000);
        assert!(list.iter().all(|t| t.z <= 16 && t.x < (1 << t.z) && t.y < (1 << t.z)));
        let unique: std::collections::HashSet<_> = list.iter().map(|t| (t.z, t.x, t.y)).collect();
        assert_eq!(unique.len(), list.len());
        let declared: serde_json::Value = serde_json::from_str(TILE_LIST).unwrap();
        assert_eq!(declared["total"].as_u64().unwrap() as usize, list.len());
    }

    #[test]
    fn parses_ranges() {
        let json = r#"{"zooms":{"2":[[1,0,1,3,3]],"0":[[0,0,0]]},"total":4,"estimatedBytes":0}"#;
        let list = parse_tile_list(json).unwrap();
        assert_eq!(
            list,
            vec![Tile { z: 0, x: 0, y: 0 }, Tile { z: 2, x: 0, y: 1 }, Tile { z: 2, x: 1, y: 1 }, Tile { z: 2, x: 3, y: 1 }]
        );
    }

    #[test]
    fn rejects_bad_lists() {
        for bad in [
            "not json",
            "{}",
            r#"{"zooms":{"17":[[0,0,0]]}}"#,
            r#"{"zooms":{"1":[[2,0,0]]}}"#,
            r#"{"zooms":{"1":[[0,0,2]]}}"#,
            r#"{"zooms":{"1":[[0,1,0]]}}"#,
            r#"{"zooms":{"1":[[0,0]]}}"#,
            r#"{"zooms":{"x":[[0,0,0]]}}"#,
            r#"{"zooms":{"1":[[0,-1,0]]}}"#,
        ] {
            assert!(parse_tile_list(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn jpeg_validation() {
        assert!(is_valid_jpeg(&[0xFF, 0xD8, 0xFF, 0xE0, 1, 2]));
        assert!(!is_valid_jpeg(&[0x89, b'P', b'N', b'G', 1, 2]));
        assert!(!is_valid_jpeg(&[0xFF, 0xD8]));
        assert!(!is_valid_jpeg(&[]));
        let mut big = vec![0u8; MAX_TILE_BYTES];
        big[0] = 0xFF;
        big[1] = 0xD8;
        assert!(!is_valid_jpeg(&big));
        big.truncate(MAX_TILE_BYTES - 1);
        assert!(is_valid_jpeg(&big));
    }

    #[test]
    fn png_means_no_imagery() {
        assert!(is_png(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0]));
        assert!(!is_png(&[0xFF, 0xD8, 0xFF, 0xE0]));
        assert!(!is_png(&[]));
    }

    #[test]
    fn target_and_url() {
        let t = Tile { z: 16, x: 10, y: 20 };
        assert_eq!(target_path(Path::new("root"), t), Path::new("root").join("16").join("10").join("20.jpg"));
        assert_eq!(
            tile_url(t),
            "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/16/20/10"
        );
    }

    #[test]
    fn scan_counts_only_valid_files_and_atomic_write_leaves_no_temp() {
        let root = std::env::temp_dir().join(format!("mentalist-sat-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let list = [Tile { z: 1, x: 0, y: 0 }, Tile { z: 1, x: 1, y: 0 }, Tile { z: 1, x: 0, y: 1 }];
        write_atomic(&target_path(&root, list[0]), &[0xFF, 0xD8, 1, 2, 3]).unwrap();
        write_atomic(&target_path(&root, list[1]), b"<html>not an image</html>").unwrap();
        assert_eq!(scan(&root, &list), (1, 5));
        assert!(!target_path(&root, list[0]).with_extension("jpg.tmp").exists());
        // overwriting an existing file works
        write_atomic(&target_path(&root, list[0]), &[0xFF, 0xD8, 9, 9, 9, 9]).unwrap();
        assert_eq!(scan(&root, &list), (1, 6));
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Manual: `cargo test live -- --ignored --nocapture` downloads 20 real tiles (needs network) into a temp dir.
    #[test]
    #[ignore]
    fn live_download_smoke() {
        let list = tiles().unwrap();
        let sample: Vec<Tile> = list.iter().copied().filter(|t| t.z == 10).step_by(37).take(20).collect();
        let root = std::env::temp_dir().join(format!("mentalist-sat-live-{}", std::process::id()));
        let inner = Inner::default();
        run_job(&inner, &root, &sample, &|_| {});
        let st = inner.status(sample.len() as u64);
        println!("{st:?}");
        assert_eq!(st.present + st.no_imagery, 20, "{st:?}");
        assert!(st.present > 0);
        assert_eq!(scan(&root, &sample).0, st.present);
        std::fs::remove_dir_all(&root).unwrap();
    }
}
