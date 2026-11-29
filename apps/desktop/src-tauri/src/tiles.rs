//! `tiles://` protocol: serves the bundled PMTiles files with HTTP `Range` support.
//!
//! The Tauri asset protocol ignores `Range` (always 200 with the whole file), which would force the
//! frontend to load the whole California extract into memory. This handler seeks and reads only the
//! requested bytes, so RAM use is independent of the file size.
//!
//! Design:
//! - Only files directly inside the bundled `tiles` resource directory are served (see [`resolve`]).
//! - Only ranged GETs are answered with data (`206`). A missing or unsatisfiable `Range` gets `416`
//!   with `Content-Range: bytes */<len>`; the frontend always sends one.
//! - A single response is capped at [`MAX_CHUNK`] bytes (a shorter `206` is valid per RFC 9110).
//! - CORS: the page origin (`tauri.localhost`) differs from the tiles origin, and `Range` is not a
//!   CORS-safelisted header, so `OPTIONS` preflights are answered too.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};

use tauri::http::{header, Method, Request, Response, StatusCode};

/// Largest number of bytes returned by one response. PMTiles needs the 16 KiB header + root directory,
/// leaf directories (up to a few hundred KiB) and single tiles (well under 1 MiB at z0-z13), so 4 MiB leaves
/// ample headroom while bounding the buffer of each in-flight request.
pub const MAX_CHUNK: u64 = 4 * 1024 * 1024;

/// Number of requests served at once. Peak response memory is `WORKERS * MAX_CHUNK` (32 MiB).
pub const WORKERS: usize = 8;

type Job = Box<dyn FnOnce() + Send + 'static>;

/// Fixed pool of worker threads: bounds both thread count and in-flight response buffers.
/// Excess requests wait in the queue (a queued job holds only its request, no buffer).
pub struct Pool {
    tx: std::sync::mpsc::Sender<Job>,
}

impl Pool {
    pub fn new(workers: usize) -> Self {
        let (tx, rx) = std::sync::mpsc::channel::<Job>();
        let rx = std::sync::Arc::new(std::sync::Mutex::new(rx));
        for _ in 0..workers.max(1) {
            let rx = rx.clone();
            std::thread::spawn(move || loop {
                // The lock is released before the job runs, so workers run jobs in parallel.
                let job = match rx.lock() {
                    Ok(guard) => guard.recv(),
                    Err(_) => return,
                };
                match job {
                    Ok(job) => {
                        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(job));
                    }
                    Err(_) => return,
                }
            });
        }
        Pool { tx }
    }

    pub fn execute(&self, job: impl FnOnce() + Send + 'static) {
        let _ = self.tx.send(Box::new(job));
    }
}

/// Why a `Range` header was refused.
#[derive(Debug, PartialEq, Eq)]
pub enum RangeError {
    Missing,
    Malformed,
    Unsatisfiable,
}

/// Parses a single `bytes=a-b`, `bytes=a-` or `bytes=-n` range against a file of `len` bytes.
/// Returns the inclusive `(start, end)`, with `end` clamped to the file and to [`MAX_CHUNK`].
pub fn parse_range(header: Option<&str>, len: u64) -> Result<(u64, u64), RangeError> {
    let spec = header.ok_or(RangeError::Missing)?.trim();
    let spec = spec.strip_prefix("bytes=").ok_or(RangeError::Malformed)?;
    if spec.contains(',') {
        return Err(RangeError::Unsatisfiable); // multi-range is not supported
    }
    let (a, b) = spec.split_once('-').ok_or(RangeError::Malformed)?;
    let num = |s: &str| -> Result<Option<u64>, RangeError> {
        let s = s.trim();
        if s.is_empty() {
            return Ok(None);
        }
        if !s.bytes().all(|c| c.is_ascii_digit()) {
            return Err(RangeError::Malformed);
        }
        s.parse::<u64>().map(Some).map_err(|_| RangeError::Unsatisfiable)
    };
    let (start, end) = match (num(a)?, num(b)?) {
        (None, None) => return Err(RangeError::Malformed),
        (None, Some(n)) => {
            if n == 0 || len == 0 {
                return Err(RangeError::Unsatisfiable);
            }
            (len.saturating_sub(n), len - 1)
        }
        (Some(s), None) => (s, len.saturating_sub(1)),
        (Some(s), Some(e)) => {
            if e < s {
                return Err(RangeError::Unsatisfiable);
            }
            (s, e.min(len.saturating_sub(1)))
        }
    };
    if len == 0 || start >= len {
        return Err(RangeError::Unsatisfiable);
    }
    Ok((start, end.min(start + MAX_CHUNK - 1)))
}

/// Maps a request path (`/california.pmtiles`) to a file inside `dir`, or `None` when it would escape it.
/// Accepts exactly one plain file name: no separators, `..`, drive prefixes, or encoded forms.
pub fn resolve(dir: &Path, request_path: &str) -> Option<PathBuf> {
    let name = request_path.strip_prefix('/').unwrap_or(request_path);
    if name.is_empty() || name.contains(['/', '\\', ':', '%', '\0']) {
        return None;
    }
    let mut parts = Path::new(name).components();
    match (parts.next(), parts.next()) {
        (Some(Component::Normal(_)), None) => {}
        _ => return None,
    }
    let root = dir.canonicalize().ok()?;
    let file = root.join(name).canonicalize().ok()?; // also follows symlinks
    (file.starts_with(&root) && file.is_file()).then_some(file)
}

fn base(status: StatusCode) -> tauri::http::response::Builder {
    Response::builder()
        .status(status)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range")
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, OPTIONS")
        .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, "Content-Range, Content-Length, Accept-Ranges")
        .header(header::ACCEPT_RANGES, "bytes")
}

fn empty(status: StatusCode) -> Response<Vec<u8>> {
    base(status).body(Vec::new()).expect("static response")
}

fn read_range(file: &Path, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
    let mut f = File::open(file)?;
    f.seek(SeekFrom::Start(start))?;
    let mut buf = vec![0u8; (end - start + 1) as usize];
    f.read_exact(&mut buf)?;
    Ok(buf)
}

/// Answers one request. `dir` is the bundled tiles directory.
pub fn respond(dir: &Path, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    if request.method() == Method::OPTIONS {
        return empty(StatusCode::NO_CONTENT);
    }
    if request.method() != Method::GET {
        return empty(StatusCode::METHOD_NOT_ALLOWED);
    }
    let Some(file) = resolve(dir, request.uri().path()) else {
        return empty(StatusCode::NOT_FOUND);
    };
    let Ok(len) = std::fs::metadata(&file).map(|m| m.len()) else {
        return empty(StatusCode::NOT_FOUND);
    };
    let range = request.headers().get(header::RANGE).and_then(|v| v.to_str().ok());
    let Ok((start, end)) = parse_range(range, len) else {
        return base(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{len}"))
            .body(Vec::new())
            .expect("static response");
    };
    match read_range(&file, start, end) {
        Ok(body) => base(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
            .body(body)
            .expect("static response"),
        Err(_) => empty(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

/// Tile sets served as `/<set>/<z>/<x>/<y>.<ext>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TileSet {
    Terrain,
    Satellite,
}

impl TileSet {
    fn content_type(self) -> &'static str {
        match self {
            TileSet::Terrain => "image/png",
            TileSet::Satellite => "image/jpeg",
        }
    }
}

/// Highest zoom of both tile sets.
pub const MAX_ZOOM: u32 = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TilePath {
    pub set: TileSet,
    pub z: u32,
    pub x: u32,
    pub y: u32,
}

/// Plain decimal integer: ASCII digits only, no sign, no leading zero, at most 8 digits.
fn decimal(s: &str) -> Option<u32> {
    let ok = !s.is_empty() && s.len() <= 8 && s.bytes().all(|c| c.is_ascii_digit()) && (s == "0" || !s.starts_with('0'));
    if ok {
        s.parse().ok()
    } else {
        None
    }
}

/// Parses `/terrain/{z}/{x}/{y}.png` or `/satellite/{z}/{x}/{y}.jpg`. Anything else (other prefix, extension of the
/// other set, non-decimal numbers, z above [`MAX_ZOOM`], x or y outside 0..2^z, extra segments, traversal) is `None`.
pub fn parse_tile_path(path: &str) -> Option<TilePath> {
    let mut parts = path.strip_prefix('/')?.split('/');
    let (set, ext) = match parts.next()? {
        "terrain" => (TileSet::Terrain, "png"),
        "satellite" => (TileSet::Satellite, "jpg"),
        _ => return None,
    };
    let (z, x, last) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    let y = last.strip_suffix(ext)?.strip_suffix('.')?;
    let (z, x, y) = (decimal(z)?, decimal(x)?, decimal(y)?);
    (z <= MAX_ZOOM && x < (1 << z) && y < (1 << z)).then_some(TilePath { set, z, x, y })
}

/// File of a validated tile inside `root` (`<root>/<z>/<x>/<y>.<ext>`). Built from numbers only, so it cannot escape `root`.
pub fn tile_file(root: &Path, t: &TilePath) -> PathBuf {
    let ext = match t.set {
        TileSet::Terrain => "png",
        TileSet::Satellite => "jpg",
    };
    root.join(t.z.to_string()).join(t.x.to_string()).join(format!("{}.{ext}", t.y))
}

/// Bundled image sets served as `/images/<set>/<file>.jpg` from `<tiles dir>/images/<set>/` (`public/images/<set>` in the
/// repo; gitignored, filled by the importer): episode `stills` and the `characters` photos.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageSet {
    Stills,
    Characters,
}

impl ImageSet {
    fn dir(self) -> &'static str {
        match self {
            ImageSet::Stills => "stills",
            ImageSet::Characters => "characters",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImagePath {
    pub set: ImageSet,
    pub file: String,
}

/// Longest accepted file name, extension included.
const MAX_IMAGE_NAME: usize = 64;

/// Parses `/images/<stills|characters>/<name>.jpg` where `<name>` is ASCII letters, digits, `_` or `-`. Anything else (other set or
/// extension, separators, dots, drive prefixes, encoded forms, extra segments, an empty or long name) is `None`.
pub fn parse_image_path(path: &str) -> Option<ImagePath> {
    let mut parts = path.strip_prefix("/images/")?.split('/');
    let set = match parts.next()? {
        "stills" => ImageSet::Stills,
        "characters" => ImageSet::Characters,
        _ => return None,
    };
    let file = parts.next()?;
    if parts.next().is_some() || file.len() > MAX_IMAGE_NAME {
        return None;
    }
    let stem = file.strip_suffix(".jpg")?;
    let plain = !stem.is_empty() && stem.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-');
    plain.then(|| ImagePath { set, file: file.to_string() })
}

/// Answers a request for either tile set or a bundled image, else falls back to the plain-file/Range behaviour of [`respond`].
/// `dir` is the bundled tiles directory (terrain lives in `dir/terrain`), `satellite` the downloaded tiles directory.
/// A missing or invalid tile (or an unknown satellite directory) is an immediate empty 404.
pub fn respond_any(dir: &Path, satellite: Option<&Path>, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let path = request.uri().path();
    let is_image = path.starts_with("/images/");
    if !(is_image || path.starts_with("/terrain/") || path.starts_with("/satellite/")) {
        return respond(dir, request);
    }
    if request.method() == Method::OPTIONS {
        return empty(StatusCode::NO_CONTENT);
    }
    if request.method() != Method::GET {
        return empty(StatusCode::METHOD_NOT_ALLOWED);
    }
    if is_image {
        let Some(image) = parse_image_path(path) else {
            return empty(StatusCode::NOT_FOUND);
        };
        // The name is validated above (plain characters only), so the join cannot leave the set directory.
        return match std::fs::read(dir.join("images").join(image.set.dir()).join(&image.file)) {
            Ok(body) => base(StatusCode::OK)
                .header(header::CONTENT_TYPE, "image/jpeg")
                .header(header::CONTENT_LENGTH, body.len())
                .body(body)
                .expect("static response"),
            Err(_) => empty(StatusCode::NOT_FOUND),
        };
    }
    let Some(tile) = parse_tile_path(path) else {
        return empty(StatusCode::NOT_FOUND);
    };
    let root = match (tile.set, satellite) {
        (TileSet::Terrain, _) => dir.join("terrain"),
        (TileSet::Satellite, Some(sat)) => sat.to_path_buf(),
        (TileSet::Satellite, None) => return empty(StatusCode::NOT_FOUND),
    };
    match std::fs::read(tile_file(&root, &tile)) {
        Ok(body) => base(StatusCode::OK)
            .header(header::CONTENT_TYPE, tile.set.content_type())
            .header(header::CONTENT_LENGTH, body.len())
            .body(body)
            .expect("static response"),
        Err(_) => empty(StatusCode::NOT_FOUND),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn range_forms() {
        assert_eq!(parse_range(Some("bytes=0-99"), 1000), Ok((0, 99)));
        assert_eq!(parse_range(Some("bytes=900-"), 1000), Ok((900, 999)));
        assert_eq!(parse_range(Some("bytes=-100"), 1000), Ok((900, 999)));
        assert_eq!(parse_range(Some("bytes=-5000"), 1000), Ok((0, 999)));
        assert_eq!(parse_range(Some("bytes=990-5000"), 1000), Ok((990, 999)));
        assert_eq!(parse_range(Some("bytes=999-999"), 1000), Ok((999, 999)));
    }

    #[test]
    fn chunk_cap_is_4_mib() {
        assert_eq!(MAX_CHUNK, 4 * 1024 * 1024);
        // A request over the cap is clamped, not refused.
        assert_eq!(parse_range(Some("bytes=0-67108863"), 100 * MAX_CHUNK), Ok((0, MAX_CHUNK - 1)));
    }

    #[test]
    fn pool_bounds_concurrency_and_runs_every_job() {
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        use std::sync::{mpsc, Arc};
        let (running, peak) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (tx, rx) = mpsc::channel();
        let pool = Pool::new(2);
        for _ in 0..8 {
            let (running, peak, tx) = (running.clone(), peak.clone(), tx.clone());
            pool.execute(move || {
                let now = running.fetch_add(1, SeqCst) + 1;
                peak.fetch_max(now, SeqCst);
                std::thread::sleep(std::time::Duration::from_millis(30));
                running.fetch_sub(1, SeqCst);
                tx.send(()).unwrap();
            });
        }
        for _ in 0..8 {
            rx.recv_timeout(std::time::Duration::from_secs(5)).expect("job ran");
        }
        assert!(peak.load(SeqCst) <= 2, "peak {}", peak.load(SeqCst));
        assert_eq!(peak.load(SeqCst), 2);
    }

    #[test]
    fn range_is_capped_to_one_chunk() {
        let len = 10 * MAX_CHUNK;
        assert_eq!(parse_range(Some("bytes=0-"), len), Ok((0, MAX_CHUNK - 1)));
    }

    #[test]
    fn bad_ranges() {
        assert_eq!(parse_range(None, 1000), Err(RangeError::Missing));
        assert_eq!(parse_range(Some("items=0-1"), 1000), Err(RangeError::Malformed));
        assert_eq!(parse_range(Some("bytes=a-b"), 1000), Err(RangeError::Malformed));
        assert_eq!(parse_range(Some("bytes=-"), 1000), Err(RangeError::Malformed));
        assert_eq!(parse_range(Some("bytes=5"), 1000), Err(RangeError::Malformed));
        assert_eq!(parse_range(Some("bytes=1000-1001"), 1000), Err(RangeError::Unsatisfiable));
        assert_eq!(parse_range(Some("bytes=50-10"), 1000), Err(RangeError::Unsatisfiable));
        assert_eq!(parse_range(Some("bytes=-0"), 1000), Err(RangeError::Unsatisfiable));
        assert_eq!(parse_range(Some("bytes=0-1,5-9"), 1000), Err(RangeError::Unsatisfiable));
        assert_eq!(parse_range(Some("bytes=0-1"), 0), Err(RangeError::Unsatisfiable));
        assert_eq!(parse_range(Some("bytes=99999999999999999999-"), 1000), Err(RangeError::Unsatisfiable));
    }

    fn scratch(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mentalist-tiles-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(d.join("tiles")).unwrap();
        d
    }

    #[test]
    fn path_check_stays_inside_dir() {
        let root = scratch("path");
        let dir = root.join("tiles");
        std::fs::write(dir.join("a.pmtiles"), b"0123456789").unwrap();
        std::fs::write(root.join("secret.txt"), b"x").unwrap();
        std::fs::create_dir_all(dir.join("sub")).unwrap();

        assert!(resolve(&dir, "/a.pmtiles").is_some());
        for bad in [
            "/../secret.txt",
            "/..",
            "/sub/../a.pmtiles",
            "/sub",
            "/missing.pmtiles",
            "/",
            "",
            "/..%2Fsecret.txt",
            "/..\\secret.txt",
            "/C:/Windows/win.ini",
            "/a.pmtiles/",
            "//a.pmtiles",
        ] {
            assert!(resolve(&dir, bad).is_none(), "{bad} must be rejected");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    fn req(method: &str, range: Option<&str>, path: &str) -> Request<Vec<u8>> {
        let mut b = Request::builder().method(method).uri(format!("http://tiles.localhost{path}"));
        if let Some(r) = range {
            b = b.header("Range", r);
        }
        b.body(Vec::new()).unwrap()
    }

    #[test]
    fn responds_with_only_the_requested_bytes() {
        let root = scratch("respond");
        let dir = root.join("tiles");
        std::fs::write(dir.join("a.pmtiles"), b"ABCDEFG0123456789").unwrap();

        let ok = respond(&dir, &req("GET", Some("bytes=0-6"), "/a.pmtiles"));
        assert_eq!(ok.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(ok.body().as_slice(), b"ABCDEFG");
        assert_eq!(ok.headers()["content-range"], "bytes 0-6/17");
        assert_eq!(ok.headers()["accept-ranges"], "bytes");

        let tail = respond(&dir, &req("GET", Some("bytes=-3"), "/a.pmtiles"));
        assert_eq!(tail.body().as_slice(), b"789");

        let bad = respond(&dir, &req("GET", Some("bytes=99-100"), "/a.pmtiles"));
        assert_eq!(bad.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(bad.headers()["content-range"], "bytes */17");
        assert!(bad.body().is_empty());

        let none = respond(&dir, &req("GET", None, "/a.pmtiles"));
        assert_eq!(none.status(), StatusCode::RANGE_NOT_SATISFIABLE);

        let miss = respond(&dir, &req("GET", Some("bytes=0-1"), "/../x"));
        assert_eq!(miss.status(), StatusCode::NOT_FOUND);

        let pre = respond(&dir, &req("OPTIONS", None, "/a.pmtiles"));
        assert_eq!(pre.status(), StatusCode::NO_CONTENT);
        assert_eq!(pre.headers()["access-control-allow-headers"], "Range");

        let post = respond(&dir, &req("POST", None, "/a.pmtiles"));
        assert_eq!(post.status(), StatusCode::METHOD_NOT_ALLOWED);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_encoded_and_drive_forms() {
        let root = scratch("enc");
        let dir = root.join("tiles");
        std::fs::write(dir.join("a.pmtiles"), b"x").unwrap();
        for bad in ["/%2e%2e", "/%2E%2E%2Fa.pmtiles", "/C:a.pmtiles", "/C:", "/a.pmtiles::$DATA", r"/\\server\share"] {
            assert!(resolve(&dir, bad).is_none(), "{bad}");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn worker_count_is_8() {
        assert_eq!(WORKERS, 8);
    }

    #[test]
    fn respond_caps_body_at_max_chunk() {
        let root = scratch("cap");
        let dir = root.join("tiles");
        std::fs::write(dir.join("big.pmtiles"), vec![0u8; (MAX_CHUNK + 10) as usize]).unwrap();
        let r = respond(&dir, &req("GET", Some("bytes=0-"), "/big.pmtiles"));
        assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(r.body().len() as u64, MAX_CHUNK);
        assert_eq!(r.headers()["content-range"], format!("bytes 0-{}/{}", MAX_CHUNK - 1, MAX_CHUNK + 10));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn character_image_names_reject_backslash_drive_nul_and_dots() {
        for bad in ["/images/characters/p-x-t.jpg\0", "/images/characters/..\\p-x-t.jpg", "/images/characters/C:p-x-t.jpg",
                    "/images/characters/p.x-t.jpg", "/images/characters//p-x-t.jpg", "/images/characters/p-x-t.JPG"] {
            assert_eq!(parse_image_path(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn character_photos_are_a_known_image_set_with_the_same_name_guard() {
        let ok = |set, file: &str| Some(ImagePath { set, file: file.to_string() });
        assert_eq!(parse_image_path("/images/characters/p-patrick-jane-t.jpg"), ok(ImageSet::Characters, "p-patrick-jane-t.jpg"));
        assert_eq!(parse_image_path("/images/characters/p-teresa-lisbon-f.jpg"), ok(ImageSet::Characters, "p-teresa-lisbon-f.jpg"));
        for bad in [
            "/images/characters/p-x-t.png",
            "/images/characters/../p-x-t.jpg",
            "/images/characters/a/p-x-t.jpg",
            "/images/characters/p x.jpg",
            "/images/characters/%2e%2e%2fp-x-t.jpg",
            "/images/characters/p-x-t.jpg/",
            "/images/Characters/p-x-t.jpg",
            "/images/character/p-x-t.jpg",
            "/images/characters/.jpg",
            "/images/characters",
        ] {
            assert_eq!(parse_image_path(bad), None, "{bad}");
        }
        assert_eq!(parse_image_path(&format!("/images/characters/{}.jpg", "a".repeat(65))), None);
    }

    #[test]
    fn serves_character_photos_from_their_own_set_directory() {
        let root = scratch("photos");
        let bundled = root.join("bundled");
        std::fs::create_dir_all(bundled.join("images/characters")).unwrap();
        std::fs::create_dir_all(bundled.join("images/stills")).unwrap();
        std::fs::write(bundled.join("images/characters/p-x-t.jpg"), b"PHOTO").unwrap();
        std::fs::write(bundled.join("images/stills/p-x-t.jpg"), b"STILL").unwrap();
        let r = respond_any(&bundled, None, &req("GET", None, "/images/characters/p-x-t.jpg"));
        assert_eq!(r.status(), 200);
        assert_eq!(r.headers()["content-type"], "image/jpeg");
        assert_eq!(r.body().as_slice(), b"PHOTO");
        assert_eq!(respond_any(&bundled, None, &req("GET", None, "/images/characters/p-y-t.jpg")).status(), 404);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn image_paths_reject_more_hostile_forms() {
        for bad in ["/images/stills/S1E1.jpg\0", "/images/stills/%2e%2e%2fS1E1.jpg", "/images/stills//S1E1.jpg",
                    "/images/stills/S1E1.jpg.jpg/x", "/images/stills/S1.E1.jpg", "/images/Stills/S1E1.jpg", "//images/stills/S1E1.jpg"] {
            assert_eq!(parse_image_path(bad), None, "{bad:?}");
        }
        assert!(parse_image_path(&format!("/images/stills/{}.jpg", "a".repeat(60))).is_some());
    }

    #[test]
    fn image_paths_parse_only_plain_jpg_names_of_a_known_set() {
        let ok = |set, file: &str| Some(ImagePath { set, file: file.to_string() });
        assert_eq!(parse_image_path("/images/stills/S1E1.jpg"), ok(ImageSet::Stills, "S1E1.jpg"));
        assert_eq!(parse_image_path("/images/stills/S7E13.jpg"), ok(ImageSet::Stills, "S7E13.jpg"));
        for bad in [
            "/images/stills/S1E1.png",
            "/images/stills/S1E1.JPG",
            "/images/stills/S1E1",
            "/images/stills/.jpg",
            "/images/stills/../S1E1.jpg",
            "/images/stills/a/S1E1.jpg",
            "/images/stills/S1E1.jpg/",
            "/images/stills/S1 E1.jpg",
            "/images/stills/S1E1.jpg%00",
            "/images/stills/..%2FS1E1.jpg",
            "/images/stills/C:S1E1.jpg",
            r"/images/stills/\S1E1.jpg",
            "/images/other/S1E1.jpg",
            "/images/S1E1.jpg",
            "/images/",
            "/images",
            "images/stills/S1E1.jpg",
            "/stills/S1E1.jpg",
        ] {
            assert_eq!(parse_image_path(bad), None, "{bad}");
        }
        let long = format!("/images/stills/{}.jpg", "a".repeat(65));
        assert_eq!(parse_image_path(&long), None);
    }

    #[test]
    fn serves_images_as_jpeg_from_the_bundled_set_directory_and_404s_the_rest() {
        let root = scratch("images");
        let bundled = root.join("tiles");
        std::fs::create_dir_all(bundled.join("images/stills")).unwrap();
        std::fs::write(bundled.join("images/stills/S1E1.jpg"), b"JPGSTILL").unwrap();
        std::fs::write(bundled.join("images/secret.jpg"), b"x").unwrap();
        std::fs::write(bundled.join("a.pmtiles"), b"ABCDEFG").unwrap();

        let r = respond_any(&bundled, None, &req("GET", None, "/images/stills/S1E1.jpg"));
        assert_eq!((r.status(), r.body().as_slice()), (StatusCode::OK, &b"JPGSTILL"[..]));
        assert_eq!(r.headers()["content-type"], "image/jpeg");
        assert_eq!(r.headers()["content-length"], "8");
        for missing in [
            "/images/stills/S9E9.jpg",
            "/images/stills/../secret.jpg",
            "/images/stills/S1E1.png",
            "/images/secret.jpg",
            "/images/stills/%2e%2e/secret.jpg",
        ] {
            let r = respond_any(&bundled, None, &req("GET", None, missing));
            assert_eq!(r.status(), StatusCode::NOT_FOUND, "{missing}");
            assert!(r.body().is_empty());
        }
        assert_eq!(respond_any(&bundled, None, &req("POST", None, "/images/stills/S1E1.jpg")).status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(respond_any(&bundled, None, &req("OPTIONS", None, "/images/stills/S1E1.jpg")).status(), StatusCode::NO_CONTENT);
        // plain files still keep their Range behaviour
        let r = respond_any(&bundled, None, &req("GET", Some("bytes=0-2"), "/a.pmtiles"));
        assert_eq!((r.status(), r.body().as_slice()), (StatusCode::PARTIAL_CONTENT, &b"ABC"[..]));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn tile_paths_parse() {
        let t = |set, z, x, y| Some(TilePath { set, z, x, y });
        assert_eq!(parse_tile_path("/terrain/0/0/0.png"), t(TileSet::Terrain, 0, 0, 0));
        assert_eq!(parse_tile_path("/terrain/10/163/392.png"), t(TileSet::Terrain, 10, 163, 392));
        assert_eq!(parse_tile_path("/satellite/16/65535/0.jpg"), t(TileSet::Satellite, 16, 65535, 0));
    }

    #[test]
    fn tile_paths_reject_everything_else() {
        for bad in [
            "/terrain/0/0/0.jpg",       // wrong extension
            "/satellite/0/0/0.png",
            "/terrain/0/0/0",
            "/terrain/0/0/0.PNG",
            "/terrain/0/0/0.png.jpg",
            "/other/0/0/0.png",         // unknown prefix
            "/terrain/17/0/0.png",      // z too high
            "/terrain/1/2/0.png",       // x out of range
            "/terrain/1/0/2.png",       // y out of range
            "/satellite/16/65536/0.jpg",
            "/terrain/a/0/0.png",       // non-numeric
            "/terrain/0/-1/0.png",
            "/terrain/0/+0/0.png",
            "/terrain/01/0/0.png",      // leading zero
            "/terrain/0/0/0x.png",
            "/terrain//0/0.png",
            "/terrain/0/0/.png",
            "/terrain/99999999999/0/0.png",
            "/terrain/../0/0.png",      // traversal
            "/terrain/0/../0.png",
            "/terrain/0/0/..%2F0.png",
            "/terrain/0/0\0/0.png",
            "/terrain/0/0/0/0.png",     // extra segment
            "/terrain/0/0",
            "terrain/0/0/0.png",
            "/terrain",
            "/",
            "",
        ] {
            assert_eq!(parse_tile_path(bad), None, "{bad}");
        }
    }

    #[test]
    fn serves_both_tile_sets_and_404s_fast() {
        let root = scratch("sets");
        let bundled = root.join("tiles");
        let sat = root.join("sat");
        std::fs::create_dir_all(bundled.join("terrain/2/1")).unwrap();
        std::fs::create_dir_all(sat.join("3/4")).unwrap();
        std::fs::write(bundled.join("terrain/2/1/1.png"), b"PNGDATA").unwrap();
        std::fs::write(sat.join("3/4/5.jpg"), b"JPGDATA").unwrap();
        std::fs::write(bundled.join("a.pmtiles"), b"ABCDEFG").unwrap();

        let r = respond_any(&bundled, Some(&sat), &req("GET", None, "/terrain/2/1/1.png"));
        assert_eq!((r.status(), r.body().as_slice()), (StatusCode::OK, &b"PNGDATA"[..]));
        assert_eq!(r.headers()["content-type"], "image/png");
        let r = respond_any(&bundled, Some(&sat), &req("GET", None, "/satellite/3/4/5.jpg"));
        assert_eq!((r.status(), r.body().as_slice()), (StatusCode::OK, &b"JPGDATA"[..]));
        assert_eq!(r.headers()["content-type"], "image/jpeg");

        for missing in ["/terrain/2/1/0.png", "/satellite/3/4/6.jpg", "/satellite/17/0/0.jpg", "/terrain/../a.pmtiles", "/satellite/3/4/5.png"] {
            let r = respond_any(&bundled, Some(&sat), &req("GET", None, missing));
            assert_eq!(r.status(), StatusCode::NOT_FOUND, "{missing}");
            assert!(r.body().is_empty());
        }
        assert_eq!(respond_any(&bundled, Some(&sat), &req("POST", None, "/terrain/2/1/1.png")).status(), StatusCode::METHOD_NOT_ALLOWED);

        // unknown satellite folder (no app data dir): every satellite tile is a 404, never a path relative to the cwd
        let r = respond_any(&bundled, None, &req("GET", None, "/satellite/3/4/5.jpg"));
        assert_eq!(r.status(), StatusCode::NOT_FOUND);

        // plain files keep their Range behaviour
        let r = respond_any(&bundled, Some(&sat), &req("GET", Some("bytes=0-2"), "/a.pmtiles"));
        assert_eq!((r.status(), r.body().as_slice()), (StatusCode::PARTIAL_CONTENT, &b"ABC"[..]));
        std::fs::remove_dir_all(root).unwrap();
    }
}
