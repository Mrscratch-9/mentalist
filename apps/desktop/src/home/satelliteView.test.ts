import { describe, expect, it } from "vitest";
import { OFFLINE_ERROR, TILE_BYTES_ESTIMATE, satelliteBridge, satelliteView, type SatelliteBridgeState, type SatelliteStatus } from "./satelliteView";

const st = (over: Partial<SatelliteStatus> = {}): SatelliteStatus => ({
  total: 5896, present: 0, bytes_on_disk: 0, running: false, last_error: null, no_imagery: 0, failed: 0, ...over,
});

describe("satelliteView", () => {
  it("before any download: notice with the size estimate (total x 22 KB) and a Download action", () => {
    const v = satelliteView(st());
    expect(TILE_BYTES_ESTIMATE).toBe(22 * 1024);
    expect(v).toMatchObject({ phase: "idle", showNotice: true, action: "download", settled: 0, percent: 0, estimateMb: 127 });
  });

  it("running: progress counts present + no imagery, action is Cancel, no notice", () => {
    const v = satelliteView(st({ running: true, present: 2000, no_imagery: 948, bytes_on_disk: 44 * 1024 * 1024 }));
    expect(v).toMatchObject({ phase: "running", showNotice: false, action: "cancel", settled: 2948, percent: 50, downloadedMb: 44 });
  });

  it("stopped part-way (cancelled): paused with Resume and the progress kept", () => {
    const v = satelliteView(st({ present: 100, no_imagery: 20 }));
    expect(v).toMatchObject({ phase: "paused", showNotice: false, action: "resume", settled: 120 });
  });

  it("complete when present + no imagery reaches the total: no action", () => {
    const v = satelliteView(st({ present: 5800, no_imagery: 96, bytes_on_disk: 120 * 1024 * 1024 }));
    expect(v).toMatchObject({ phase: "complete", action: null, percent: 100, settled: 5896, downloadedMb: 120 });
  });

  it("never shows 100% before it is complete", () => {
    expect(satelliteView(st({ present: 5895 })).percent).toBe(99);
  });

  it("offline stop: the offline message with Resume", () => {
    const v = satelliteView(st({ present: 10, failed: 8, last_error: OFFLINE_ERROR }));
    expect(OFFLINE_ERROR).toBe("offline");
    expect(v).toMatchObject({ phase: "offline", action: "resume", showNotice: false });
    expect(satelliteView(st({ failed: 8, last_error: OFFLINE_ERROR })).phase).toBe("offline");
  });

  it("other error: error phase with Resume and the detail", () => {
    const v = satelliteView(st({ present: 10, failed: 2, last_error: "http 500" }));
    expect(v).toMatchObject({ phase: "error", action: "resume", errorDetail: "http 500" });
  });

  it("while it is still winding down after an offline stop, it is running (Cancel)", () => {
    expect(satelliteView(st({ running: true, last_error: OFFLINE_ERROR })).phase).toBe("running");
  });

  it("an empty list (total 0) does not divide by zero", () => {
    expect(satelliteView(st({ total: 0 }))).toMatchObject({ percent: 0, estimateMb: 0, phase: "idle" });
  });
});

describe("satelliteBridge", () => {
  const idle: SatelliteBridgeState = { status: null, failed: false };
  it("a failed command or status read marks the bridge failed and keeps the last status", () => {
    const s = satelliteBridge({ status: st({ present: 3 }), failed: false }, { type: "failed" });
    expect(s).toEqual({ status: st({ present: 3 }), failed: true });
  });
  it("failed -> recovered: a progress event after a failure clears the failure and shows the new status", () => {
    const failed = satelliteBridge(idle, { type: "failed" });
    expect(failed.failed).toBe(true);
    const back = satelliteBridge(failed, { type: "status", status: st({ present: 9, running: true }) });
    expect(back).toEqual({ status: st({ present: 9, running: true }), failed: false });
  });
});
