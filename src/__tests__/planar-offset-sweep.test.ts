import { describe, expect, it } from "vitest";
import { offsetPlanarContours, sweepPlanarContours, signedRingArea, type PlanarContour } from "..";

const line = (points: [number, number][], closed = false): PlanarContour =>
  ({ points: points.map(([x,y]) => ({x,y})), closed });
const settings = { curveTolerance: 0.001 };
const square = line([[0,0],[10,0],[10,10],[0,10]], true);
const area = (shapes: ReturnType<typeof sweepPlanarContours>) =>
  shapes.reduce((sum, s) => sum + Math.abs(signedRingArea(s.outer)) -
    (s.holes ?? []).reduce((a, h) => a + Math.abs(signedRingArea(h)), 0), 0);

describe("planar offset and sweep", () => {
  it("rejects non-simple closed offsets even at zero distance", () => {
    const crossing = line([[0,0],[10,10],[0,10],[8,0]], true);
    expect(() => offsetPlanarContours([crossing], 0, "inside", settings)).toThrow();
    expect(() => offsetPlanarContours([crossing], 1, "outside", settings)).toThrow();
  });
  it("handles a long directed path without changing its endpoints", () => {
    const points = Array.from({ length: 10001 }, (_, i) => [i, 0] as [number, number]);
    const result = offsetPlanarContours([line(points)], 2, "left", settings)[0];
    expect(result.points).toHaveLength(points.length);
    expect(result.points[0]).toEqual({ x: 0, y: 2 });
    expect(result.points.at(-1)).toEqual({ x: 10000, y: 2 });
  });

  it("offsets open lines on the directed side and reverses sides with direction", () => {
    expect(offsetPlanarContours([line([[0,0],[10,0]])], 2, "left", settings)[0].points)
      .toEqual([{x:0,y:2},{x:10,y:2}]);
    expect(offsetPlanarContours([line([[10,0],[0,0]])], 2, "left", settings)[0].points)
      .toEqual([{x:10,y:-2},{x:0,y:-2}]);
    expect(() => offsetPlanarContours([line([[0,0],[10,0]])], 1, "inside", settings)).toThrow();
  });
  it("shrinks, expands and collapses closed contours independent of winding", () => {
    for (const source of [square, { ...square, points: [...square.points].reverse() }]) {
      const inside = offsetPlanarContours([source], 2, "inside", settings);
      const outside = offsetPlanarContours([source], 2, "outside", settings);
      expect(Math.abs(signedRingArea(inside[0].points))).toBeCloseTo(36);
      expect(Math.abs(signedRingArea(outside[0].points))).toBeCloseTo(196);
      expect(offsetPlanarContours([source], 6, "inside", settings)).toEqual([]);
    }
  });
  it("uses joins for open ends and honors the miter limit", () => {
    const source = [line([[0,0],[10,0]])];
    expect(area(sweepPlanarContours(source, 4, "center", settings))).toBeCloseTo(56);
    expect(area(sweepPlanarContours(source, 4, "center", {...settings, join:"bevel"}))).toBeCloseTo(40);
    expect(area(sweepPlanarContours(source, 4, "center", {...settings, join:"round"}))).toBeCloseTo(40 + 4*Math.PI, 1);
    expect(area(sweepPlanarContours(source, 4, "center", {...settings, miterLimit:1}))).toBeCloseTo(40);
  });
  it("sweeps boundaries and unions crossing ribbons without double counting", () => {
    const ring = sweepPlanarContours([square], 2, "center", settings);
    expect(area(ring)).toBeCloseTo(80);
    expect(ring[0].holes).toHaveLength(1);
    const cross = sweepPlanarContours([line([[-5,0],[5,0]]),line([[0,-5],[0,5]])], 2, "center", {...settings, join:"bevel"});
    expect(area(cross)).toBeCloseTo(36);
  });
});
