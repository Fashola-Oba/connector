import { describe, expect, it, vi } from "vitest";
import { createLoop } from "../src/loop.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("createLoop", () => {
  it("runs once at start and then on the interval", async () => {
    const job = vi.fn(async () => {});
    const loop = createLoop(job, 20, () => {});
    loop.start();
    await sleep(75);
    await loop.stop();
    expect(job.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("never runs two at once, a slow job is not stacked up", async () => {
    let active = 0;
    let max = 0;
    const job = async () => {
      active++;
      max = Math.max(max, active);
      await sleep(40);
      active--;
    };
    const loop = createLoop(job, 5, () => {});
    loop.start();
    await sleep(120);
    await loop.stop();
    expect(max).toBe(1);
  });

  it("reports an error and keeps going", async () => {
    const onError = vi.fn();
    const job = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    const loop = createLoop(job, 15, onError);
    loop.start();
    await sleep(60);
    await loop.stop();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(job.mock.calls.length).toBeGreaterThan(1);
  });

  it("waits for a running job when stopped, and does not start another", async () => {
    let finished = false;
    const job = vi.fn(async () => {
      await sleep(40);
      finished = true;
    });
    const loop = createLoop(job, 1000, () => {});
    loop.start();
    await sleep(5);
    await loop.stop();
    expect(finished).toBe(true);
    await sleep(30);
    expect(job).toHaveBeenCalledTimes(1);
  });

  it("lets a caller run a pass on demand and share one in flight", async () => {
    const job = vi.fn(async () => {
      await sleep(20);
    });
    const loop = createLoop(job, 10_000, () => {});
    await Promise.all([loop.tick(), loop.tick()]);
    expect(job).toHaveBeenCalledTimes(1);
  });
});
