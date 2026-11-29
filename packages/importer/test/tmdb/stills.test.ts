import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { downloadImages, downloadStills, isJpeg, stillUrl } from "../../src/tmdb/stills.ts";

const root = mkdtempSync(join(tmpdir(), "imp-stills-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const dir = () => join(root, `d${n++}`);

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
const bytes = (b: Buffer) => new Response(new Uint8Array(b), { status: 200 });
function fake(handler: (url: string) => Response) {
  const urls: string[] = [];
  const f = (async (input: unknown) => {
    urls.push(String(input));
    return handler(String(input));
  }) as unknown as typeof fetch;
  return { f, urls };
}

describe("downloadStills", () => {
  it("builds the w300 URL from the TMDB still path", () => {
    expect(stillUrl("/abc.jpg")).toBe("https://image.tmdb.org/t/p/w300/abc.jpg");
  });

  it("downloads each still once as <file> and reports count and bytes", async () => {
    const d = dir();
    const { f, urls } = fake(() => bytes(JPEG));
    const r = await downloadStills([{ file: "S1E1.jpg", path: "/a.jpg" }, { file: "S1E2.jpg", path: "/b.jpg" }], { dir: d, fetch: f });
    expect(r).toEqual({ downloaded: 2, skipped: 0, failed: 0, bytes: 2 * JPEG.length });
    expect(urls.sort()).toEqual(["https://image.tmdb.org/t/p/w300/a.jpg", "https://image.tmdb.org/t/p/w300/b.jpg"]);
    expect(readFileSync(join(d, "S1E1.jpg")).equals(JPEG)).toBe(true);
    expect(readdirSync(d).sort()).toEqual(["S1E1.jpg", "S1E2.jpg"]); // no temp files left
  });

  it("skips files that already exist as valid JPEGs, redownloads invalid ones", async () => {
    const d = dir();
    await downloadStills([{ file: "S1E1.jpg", path: "/a.jpg" }], { dir: d, fetch: fake(() => bytes(JPEG)).f });
    writeFileSync(join(d, "S1E2.jpg"), "not a jpeg");
    const { f, urls } = fake(() => bytes(JPEG));
    const r = await downloadStills([{ file: "S1E1.jpg", path: "/a.jpg" }, { file: "S1E2.jpg", path: "/b.jpg" }], { dir: d, fetch: f });
    expect(r).toMatchObject({ downloaded: 1, skipped: 1, failed: 0 });
    expect(urls).toEqual(["https://image.tmdb.org/t/p/w300/b.jpg"]);
    expect(readFileSync(join(d, "S1E2.jpg")).equals(JPEG)).toBe(true);
  });

  it("rejects a response that is not a JPEG, an HTTP error or a network error, writing nothing", async () => {
    const d = dir();
    const r = await downloadStills(
      [{ file: "S1E1.jpg", path: "/html" }, { file: "S1E2.jpg", path: "/gone" }, { file: "S1E3.jpg", path: "/net" }],
      {
        dir: d,
        fetch: fake((u) => {
          if (u.endsWith("/html")) return bytes(Buffer.from("<html>no</html>"));
          if (u.endsWith("/gone")) return new Response("", { status: 404 });
          throw new Error("boom");
        }).f,
      },
    );
    expect(r).toEqual({ downloaded: 0, skipped: 0, failed: 3, bytes: 0 });
    expect(existsSync(d) ? readdirSync(d) : []).toEqual([]);
  });

  it("a request that never answers is aborted after timeoutMs and counted as failed, writing nothing", async () => {
    const d = dir();
    const f = ((_u: unknown, init?: RequestInit) =>
      new Promise<Response>((_ok, fail) => init?.signal?.addEventListener("abort", () => fail(new Error("aborted"))))) as unknown as typeof fetch;
    const r = await downloadStills([{ file: "S1E1.jpg", path: "/a.jpg" }], { dir: d, fetch: f, timeoutMs: 50 });
    expect(r).toEqual({ downloaded: 0, skipped: 0, failed: 1, bytes: 0 });
    expect(existsSync(d) ? readdirSync(d) : []).toEqual([]);
  });

  it("offline never calls fetch", async () => {
    const d = dir();
    const f = (async () => {
      throw new Error("fetch must not be called");
    }) as unknown as typeof fetch;
    const r = await downloadStills([{ file: "S1E1.jpg", path: "/a.jpg" }], { dir: d, fetch: f, offline: true });
    expect(r).toEqual({ downloaded: 0, skipped: 0, failed: 0, bytes: 0 });
  });

  it("refuses file names that are not a plain <code>.jpg", async () => {
    const d = dir();
    const { f, urls } = fake(() => bytes(JPEG));
    const r = await downloadStills([{ file: "../x.jpg", path: "/a.jpg" }, { file: "S1E1.png", path: "/a.jpg" }], { dir: d, fetch: f });
    expect(r.failed).toBe(2);
    expect(urls).toEqual([]);
  });

  it("isJpeg checks the magic bytes", () => {
    expect(isJpeg(JPEG)).toBe(true);
    expect(isJpeg(Buffer.from([0xff, 0xd8]))).toBe(false);
    expect(isJpeg(Buffer.from("<html>"))).toBe(false);
  });
});

describe("downloadImages (shared downloader)", () => {
  it("downloads <file> from the job url, validated as JPEG, and reports which files are present", async () => {
    const d = dir();
    const { f, urls } = fake((u) => (u.endsWith("/bad") ? new Response("", { status: 404 }) : bytes(JPEG)));
    const r = await downloadImages(
      [{ file: "p-a-t.jpg", url: "https://x.test/a" }, { file: "p-b-f.jpg", url: "https://x.test/bad" }],
      { dir: d, fetch: f, filePattern: /^p-[a-z0-9-]+\.jpg$/ },
    );
    expect(urls.sort()).toEqual(["https://x.test/a", "https://x.test/bad"]);
    expect(r).toMatchObject({ downloaded: 1, skipped: 0, failed: 1 });
    expect([...r.present]).toEqual(["p-a-t.jpg"]);
    expect(readdirSync(d)).toEqual(["p-a-t.jpg"]);
  });

  it("offline still reports an existing valid file as present and never calls fetch", async () => {
    const d = dir();
    await downloadImages([{ file: "p-a-t.jpg", url: "https://x.test/a" }], { dir: d, fetch: fake(() => bytes(JPEG)).f, filePattern: /^p-.*\.jpg$/ });
    const never = (async () => {
      throw new Error("fetch must not be called");
    }) as unknown as typeof fetch;
    const r = await downloadImages(
      [{ file: "p-a-t.jpg", url: "https://x.test/a" }, { file: "p-b-t.jpg", url: "https://x.test/b" }],
      { dir: d, fetch: never, offline: true, filePattern: /^p-.*\.jpg$/ },
    );
    expect([...r.present]).toEqual(["p-a-t.jpg"]);
    expect(r).toMatchObject({ downloaded: 0, skipped: 1, failed: 1 });
  });

  it("refuses a file name that does not match the pattern", async () => {
    const { f, urls } = fake(() => bytes(JPEG));
    const r = await downloadImages([{ file: "../p-a.jpg", url: "https://x.test/a" }], { dir: dir(), fetch: f, filePattern: /^p-[a-z-]+\.jpg$/ });
    expect(r.failed).toBe(1);
    expect(urls).toEqual([]);
  });
});
