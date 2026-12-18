import { describe, expect, it } from "vitest";
import { normalizeClosedShape } from "..";

type Point = { x: number; y: number };

function distanceToRing(point: Point, ring: Point[]): number {
  let closest = Infinity;
  for (let index = 0; index < ring.length; index++) {
    const start = ring[index];
    const end = ring[(index + 1) % ring.length];
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const lengthSquared = dx * dx + dy * dy;
    const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1,
      ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared,
    ));
    closest = Math.min(closest, Math.hypot(point.x - start.x - t * dx, point.y - start.y - t * dy));
  }
  return closest;
}

describe("Boolean curve deviation", () => {
  for (const unitsPerMm of [1, 0.1, 0.001]) {
    for (const family of ["circle", "ellipse", "arc", "quadratic", "cubic"] as const) {
      for (const hole of family === "circle" || family === "ellipse" ? [false] : [false, true]) {
        it(`${family} ${hole ? "hole" : "outer"} at ${unitsPerMm} units/mm after nonuniform scale`, () => {
          const r = 100 * unitsPerMm;
          const segments = family === "arc"
            ? [{ type: "arc", x1: -r, y1: 0, x2: r, y2: 0, cx: 0, cy: 0, radius: r, sweep: 0, largeArc: 0 }]
            : family === "quadratic"
              ? [{ type: "quadratic", x1: -r, y1: 0, cpx: 0, cpy: r, x2: r, y2: 0 }]
              : [{ type: "cubic", x1: -r, y1: 0, cp1x: -r, cp1y: r, cp2x: r, cp2y: r, x2: r, y2: 0 }];
          segments.push({ type: "line", x1: r, y1: 0, x2: -r, y2: 0 } as any);
          const rotation = 0.37;
          const transform = [{ type: "scale", factor: [3, 0.5], origin: { x: 0, y: 0 } }];
          const path = { segments };
          const object = hole
            ? { type: "rect", x: -2 * r, y: -2 * r, width: 4 * r, height: 4 * r, holes: [path] }
            : family === "circle"
              ? { type: "circle", cx: 0, cy: 0, radius: r }
              : family === "ellipse"
                ? { type: "ellipse", cx: 0, cy: 0, rx: r, ry: r / 3, rotation }
                : { type: "path", ...path };
          const normalized = normalizeClosedShape({ id: "curve", ...object, transform } as any, undefined, {
            curveTolerance: 0.01 * unitsPerMm,
          });
          const ring = hole ? normalized.holes![0] : normalized.outer;
          let maximum = 0;
          for (let step = 0; step <= 256; step++) {
            const t = step / 256;
            const angle = (1 - t) * (family === "circle" || family === "ellipse" ? 2 * Math.PI : Math.PI);
            let x: number, y: number;
            if (family === "circle") { x = r * Math.cos(angle); y = r * Math.sin(angle); }
            else if (family === "ellipse") {
              const u = r * Math.cos(angle), v = r / 3 * Math.sin(angle);
              x = u * Math.cos(rotation) - v * Math.sin(rotation);
              y = u * Math.sin(rotation) + v * Math.cos(rotation);
            } else if (family === "arc") { x = r * Math.cos(angle); y = r * Math.sin(angle); }
            else if (family === "quadratic") { x = r * (2 * t - 1); y = 2 * (1 - t) * t * r; }
            else { x = r * (-((1 - t) ** 3) - 3 * (1 - t) ** 2 * t + 3 * (1 - t) * t * t + t ** 3); y = 3 * (1 - t) * t * r; }
            maximum = Math.max(maximum, distanceToRing({ x: x * 3, y: y * 0.5 }, ring) / unitsPerMm);
          }
          expect(maximum).toBeLessThanOrEqual(0.010001);
        });
      }
    }
  }
});


describe("legacy normalization callers", () => {
  it("retains 64-point circle and ellipse sampling without an explicit tolerance", () => {
    const circle = normalizeClosedShape({ id: "circle", type: "circle", cx: 0, cy: 0, radius: 10 });
    const ellipse = normalizeClosedShape({ id: "ellipse", type: "ellipse", cx: 0, cy: 0, rx: 10, ry: 5 });
    expect(circle.outer).toHaveLength(64);
    expect(ellipse.outer).toHaveLength(64);
  });
});
