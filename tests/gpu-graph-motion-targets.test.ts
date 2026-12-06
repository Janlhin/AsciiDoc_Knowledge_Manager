import { describe, it, expect } from "vitest";
import { MotionController } from "../src/features/graph/gpu/motion";

function targets() {
  return { count: 1, x: new Float32Array([100]), y: new Float32Array([200]), version: 0 };
}

describe("motion owns layout target snapshots", () => {
  for (const reuse of [false, true]) {
    it(`keeps both display axes continuous when arrays are ${reuse ? "reused" : "replaced"}`, () => {
      const input = targets();
      const motion = new MotionController(1, input, 0);
      for (const time of [40, 80]) {
        const before = [motion.displayX(0, time), motion.displayY(0, time)];
        if (!reuse) { input.x = input.x.slice(); input.y = input.y.slice(); }
        input.x[0] += 100; input.y[0] -= 50; input.version++;
        motion.syncTargets(input, time);
        expect(motion.displayX(0, time)).toBeCloseTo(before[0], 5);
        expect(motion.displayY(0, time)).toBeCloseTo(before[1], 5);
      }
      expect(motion.displayX(0, 400)).toBeCloseTo(300, 5);
      expect(motion.displayY(0, 400)).toBeCloseTo(100, 5);
    });
  }

  it("ignores producer mutations until a new version is accepted", () => {
    const input = targets();
    const motion = new MotionController(1, input, 0);
    input.x[0] = 999; input.y[0] = 888;
    motion.syncTargets(input, 10);
    expect(motion.displayX(0, 400)).toBe(100);
    expect(motion.displayY(0, 400)).toBe(200);
  });

  it("pinning the display never writes into producer-owned arrays", () => {
    const input = targets();
    const motion = new MotionController(1, input, 0);
    motion.pinDisplay(0, 33, 44);
    expect(Array.from(input.x)).toEqual([100]);
    expect(Array.from(input.y)).toEqual([200]);
    expect(motion.displayX(0, 400)).toBe(33);
    expect(motion.displayY(0, 400)).toBe(44);
  });

  it("copies new targets and stays isolated under reduced motion", () => {
    const input = targets();
    const motion = new MotionController(1, input, 0, { reducedMotion: true });
    input.x[0] = 400; input.y[0] = 500; input.version++;
    motion.syncTargets(input, 10);
    expect(motion.displayX(0, 10)).toBe(400);
    expect(motion.displayY(0, 10)).toBe(500);
    input.x[0] = 900; input.y[0] = 800;
    expect(motion.displayX(0, 20)).toBe(400);
    expect(motion.displayY(0, 20)).toBe(500);
  });
});
