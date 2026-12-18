import { describe, expect, it } from "vitest";
import {
  GEOMETRY_TOLERANCES,
  normalizeClosedShape,
  signedRingArea,
  ClipperBooleanEngine,
} from "..";

function polygon(id: string, points: { x: number; y: number }[], holes?: unknown[]) {
  return { id, type: "polygon", points, holes } as any;
}

describe("normalizeClosedShape()", () => {
  it("normalizes outer rings to counter-clockwise independent of input winding", () => {
    const ccw = normalizeClosedShape(polygon("ccw", [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ]));
    const cw = normalizeClosedShape(polygon("cw", [
      { x: 0, y: 0 },
      { x: 0, y: 10 },
      { x: 10, y: 10 },
      { x: 10, y: 0 },
    ]));

    expect(signedRingArea(ccw.outer)).toBeGreaterThan(0);
    expect(signedRingArea(cw.outer)).toBeGreaterThan(0);
    expect(cw.outer).toEqual(ccw.outer);
  });

  it("normalizes holes clockwise and removes a repeated closing point", () => {
    const result = normalizeClosedShape(polygon(
      "with-hole",
      [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
        { x: 0, y: 10 },
        { x: 0, y: 0 },
      ],
      [{
        segments: [
          { type: "line", x1: 2, y1: 2, x2: 8, y2: 2 },
          { type: "line", x1: 8, y1: 2, x2: 8, y2: 8 },
          { type: "line", x1: 8, y1: 8, x2: 2, y2: 8 },
          { type: "line", x1: 2, y1: 8, x2: 2, y2: 2 },
        ],
      }],
    ));

    expect(result.outer).toHaveLength(4);
    expect(result.holes).toHaveLength(1);
    expect(signedRingArea(result.outer)).toBeGreaterThan(0);
    expect(signedRingArea(result.holes![0])).toBeLessThan(0);
  });

  it("rejects degenerate rings with a stable package error", () => {
    expect(() => normalizeClosedShape(polygon("flat", [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
    ]))).toThrow("INVALID_CLOSED_SHAPE");
  });

  it("rejects self-intersecting contours for every normalized closed-shape ring", () => {
    expect(() => normalizeClosedShape(polygon("bowtie", [
      { x: 0, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
      { x: 8, y: 0 },
    ]))).toThrow("SELF_INTERSECTING_PATH");

    expect(() => normalizeClosedShape(polygon("hole-bowtie", [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ], [{ points: [
      { x: 2, y: 2 },
      { x: 8, y: 8 },
      { x: 2, y: 8 },
      { x: 7, y: 2 },
    ] }]))).toThrow("SELF_INTERSECTING_PATH");
  });

  it("rejects non-finite and non-positive closed-shape dimensions", () => {
    expect(() => normalizeClosedShape(null as any)).toThrow("INVALID_CLOSED_SHAPE");
    expect(() => normalizeClosedShape(polygon("nan", [
      { x: Number.NaN, y: 0 },
      { x: 1, y: 0 },
      { x: 0, y: 1 },
    ]))).toThrow("INVALID_CLOSED_SHAPE");
    expect(() => normalizeClosedShape({
      id: "circle",
      type: "circle",
      cx: 0,
      cy: 0,
      radius: 0,
    } as any)).toThrow("INVALID_CLOSED_SHAPE");
    expect(() => normalizeClosedShape({
      id: "ellipse",
      type: "ellipse",
      cx: 0,
      cy: 0,
      rx: 0,
      ry: 2,
    } as any)).toThrow("INVALID_CLOSED_SHAPE");
    expect(() => normalizeClosedShape({
      id: "rect",
      type: "rect",
      x: 0,
      y: 0,
      width: -1,
      height: 2,
    } as any)).toThrow("INVALID_CLOSED_SHAPE");
    expect(() => normalizeClosedShape({
      id: "polygon",
      type: "polygon",
      points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }],
      holes: null,
    } as any)).toThrow("INVALID_CLOSED_SHAPE");
  });

  it("normalizes rotated ellipse boundaries and preserves ellipse holes", () => {
    const result = normalizeClosedShape({
      id: "ellipse",
      type: "ellipse",
      cx: 20,
      cy: 20,
      rx: 10,
      ry: 5,
      rotation: Math.PI / 4,
      holes: [{
        segments: [
          { type: "line", x1: 18, y1: 18, x2: 22, y2: 18 },
          { type: "line", x1: 22, y1: 18, x2: 22, y2: 22 },
          { type: "line", x1: 22, y1: 22, x2: 18, y2: 22 },
          { type: "line", x1: 18, y1: 22, x2: 18, y2: 18 },
        ],
      }],
    } as any, undefined, { curveTolerance: 0.01 });

    expect(result.outer.length).toBeGreaterThan(64);
    expect(result.holes).toHaveLength(1);
    expect(signedRingArea(result.outer)).toBeGreaterThan(0);
    expect(signedRingArea(result.holes![0])).toBeLessThan(0);
  });

  it("uses the explicit adaptive deviation bound for circle and Bezier contours", () => {
    const radius = 100;
    const circle = normalizeClosedShape({
      id: "large-circle", type: "circle", cx: 0, cy: 0, radius,
    } as any, undefined, { curveTolerance: 0.01 });
    const circleSagitta = radius * (1 - Math.cos(Math.PI / circle.outer.length));
    expect(circleSagitta).toBeLessThanOrEqual(0.01);

    const transformed = normalizeClosedShape({
      id: "scaled-circle",
      type: "circle",
      cx: 0,
      cy: 0,
      radius: 10,
      transform: [{ type: "scale", factor: [4, 4], origin: { x: 0, y: 0 } }],
    } as any, undefined, { curveTolerance: 0.01 });
    const transformedSagitta = 40 * (1 - Math.cos(Math.PI / transformed.outer.length));
    expect(transformedSagitta).toBeLessThanOrEqual(0.01);

    const curved = normalizeClosedShape({
      id: "curved-path",
      type: "path",
      segments: [
        { type: "cubic", x1: 0, y1: 0, cp1x: 0, cp1y: 100, cp2x: 100, cp2y: 100, x2: 100, y2: 0 },
        { type: "line", x1: 100, y1: 0, x2: 100, y2: -100 },
        { type: "line", x1: 100, y1: -100, x2: 0, y2: -100 },
        { type: "line", x1: 0, y1: -100, x2: 0, y2: 0 },
      ],
    } as any, undefined, { curveTolerance: 0.01 });
    expect(curved.outer.length).toBeGreaterThan(64);
    const distanceToSegment = (
      point: { x: number; y: number },
      start: { x: number; y: number },
      end: { x: number; y: number },
    ) => {
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const t = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy)));
      return Math.hypot(point.x - start.x - t * dx, point.y - start.y - t * dy);
    };
    let maximumCurveDeviation = 0;
    for (let step = 0; step <= 2000; step++) {
      const t = step / 2000;
      const oneMinusT = 1 - t;
      const point = {
        x: 3 * oneMinusT * t * t * 100 + t * t * t * 100,
        y: 3 * oneMinusT * oneMinusT * t * 100 + 3 * oneMinusT * t * t * 100,
      };
      const closest = Math.min(...curved.outer.map((start, index) =>
        distanceToSegment(point, start, curved.outer[(index + 1) % curved.outer.length])));
      maximumCurveDeviation = Math.max(maximumCurveDeviation, closest);
    }
    expect(maximumCurveDeviation).toBeLessThanOrEqual(0.010001);
  });

  it("rejects hole boundary contact through the topology tolerance and accepts separation beyond it", () => {
    const outer = [
      { x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 },
    ];
    const hole = (left: number) => [{ segments: [
      { type: "line", x1: left, y1: 5, x2: 5, y2: 5 },
      { type: "line", x1: 5, y1: 5, x2: 5, y2: 10 },
      { type: "line", x1: 5, y1: 10, x2: left, y2: 10 },
      { type: "line", x1: left, y1: 10, x2: left, y2: 5 },
    ] }];
    expect(() => normalizeClosedShape(polygon("touching-hole", outer, hole(0))))
      .toThrow("HOLE_OUTSIDE_BOUNDARY");
    expect(() => normalizeClosedShape(polygon("near-tangent-hole", outer, hole(0.5e-7))))
      .toThrow("HOLE_OUTSIDE_BOUNDARY");
    expect(() => normalizeClosedShape(polygon("at-tolerance-hole", outer, hole(1e-7))))
      .toThrow("HOLE_OUTSIDE_BOUNDARY");
    expect(() => normalizeClosedShape(polygon("separated-hole", outer, hole(2e-7))))
      .not.toThrow();
  });

  it("canonicalizes hole order as well as ring winding", () => {
    const outer = [
      { x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 },
    ];
    const nearHole = [
      { x: 2, y: 2 }, { x: 2, y: 5 }, { x: 5, y: 5 }, { x: 5, y: 2 },
    ];
    const farHole = [
      { x: 12, y: 12 }, { x: 12, y: 16 }, { x: 16, y: 16 }, { x: 16, y: 12 },
    ];
    const first = normalizeClosedShape(polygon("first", outer, [
      { segments: farHole.map((point, index) => ({
        type: "line",
        x1: point.x,
        y1: point.y,
        x2: farHole[(index + 1) % farHole.length].x,
        y2: farHole[(index + 1) % farHole.length].y,
      })) },
      { segments: nearHole.map((point, index) => ({
        type: "line",
        x1: point.x,
        y1: point.y,
        x2: nearHole[(index + 1) % nearHole.length].x,
        y2: nearHole[(index + 1) % nearHole.length].y,
      })) },
    ]));
    const second = normalizeClosedShape(polygon("second", outer, [
      { segments: nearHole.map((point, index) => ({
        type: "line",
        x1: point.x,
        y1: point.y,
        x2: nearHole[(index + 1) % nearHole.length].x,
        y2: nearHole[(index + 1) % nearHole.length].y,
      })) },
      { segments: farHole.map((point, index) => ({
        type: "line",
        x1: point.x,
        y1: point.y,
        x2: farHole[(index + 1) % farHole.length].x,
        y2: farHole[(index + 1) % farHole.length].y,
      })) },
    ]));
    expect(first).toEqual(second);
  });

  it("rejects holes outside the outer boundary at the geometry boundary", () => {
    expect(() => normalizeClosedShape(polygon("outside", [
      { x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 },
    ], [{ segments: [
      { type: "line", x1: 30, y1: 30, x2: 40, y2: 30 },
      { type: "line", x1: 40, y1: 30, x2: 40, y2: 40 },
      { type: "line", x1: 40, y1: 40, x2: 30, y2: 40 },
      { type: "line", x1: 30, y1: 40, x2: 30, y2: 30 },
    ] }]))).toThrow("HOLE_OUTSIDE_BOUNDARY");
  });

  it("rejects overlapping or nested holes at the geometry boundary", () => {
    const ring = (x1: number, y1: number, x2: number, y2: number) => ({ segments: [
      { type: "line", x1, y1, x2, y2: y1 },
      { type: "line", x1: x2, y1, x2, y2 },
      { type: "line", x1: x2, y1: y2, x2: x1, y2 },
      { type: "line", x1, y1: y2, x2: x1, y2: y1 },
    ] });
    expect(() => normalizeClosedShape(polygon("overlap", [
      { x: 0, y: 0 }, { x: 30, y: 0 }, { x: 30, y: 30 }, { x: 0, y: 30 },
    ], [ring(4, 4, 16, 16), ring(12, 12, 24, 24)]))).toThrow("HOLE_OVERLAP");
    const outer = [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 }];
    for (const gap of [0, 0.5e-7, 1e-7]) {
      expect(() => normalizeClosedShape(polygon("near", outer, [
        ring(2, 2, 6, 6), ring(6 + gap, 2, 10 + gap, 6),
      ]))).toThrow("HOLE_OVERLAP");
    }
    expect(() => normalizeClosedShape(polygon("separated", outer, [
      ring(2, 2, 6, 6), ring(6 + 2e-7, 2, 10 + 2e-7, 6),
    ]))).not.toThrow();
  });

  it("reports missing clone targets with a stable package error", () => {
    expect(() => normalizeClosedShape({
      id: "clone",
      type: "clone",
      of: "missing",
      children: [],
    } as any)).toThrow("MISSING_CLONE_TARGET");
  });

  it("keeps cleanup tolerance explicit and bounded", () => {
    expect(GEOMETRY_TOLERANCES.pathCleanup).toBe(1e-7);
    expect(GEOMETRY_TOLERANCES.intersection).toBe(1e-9);
  });
});

describe("ClipperBooleanEngine() input/output contract", () => {
  const engine = new ClipperBooleanEngine();

  it.each([
    [-2e-7, [1, 1, 1, 2]],
    [-1e-7, [1, 0, 1, 1]],
    [-5e-8, [1, 0, 1, 1]],
    [0, [1, 0, 1, 1]],
    [5e-8, [1, 0, 1, 1]],
    [1e-7, [1, 0, 1, 1]],
    [2e-7, [2, 0, 1, 2]],
  ])("classifies edge contact at gap %s", (gap, counts) => {
    const rect = (x: number) => ({
      outer: [{ x, y: 0 }, { x: x + 10, y: 0 }, { x: x + 10, y: 10 }, { x, y: 10 }],
    });
    const a = rect(0), b = rect(10 + (gap as number));
    for (const [first, second] of [[a, b], [b, a]]) {
      expect([
        engine.union([first, second]).length,
        engine.intersect([first, second]).length,
        engine.subtract(first, [second]).length,
        engine.xor([first, second]).length,
      ]).toEqual(counts);
    }
  });

  it("preserves a small intersection above the topology tolerance when chained", () => {
    const a = { outer: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }] };
    const b = { outer: [{ x: 10 - 2e-7, y: 5 }, { x: 15, y: 2 }, { x: 15, y: 8 }] };
    const intersection = engine.intersect([a, b]);
    expect(intersection).toHaveLength(1);
    const chained = engine.union([intersection[0], intersection[0]]);
    expect(chained).toHaveLength(1);
    expect(Math.abs(signedRingArea(chained[0].outer))).toBeGreaterThan(1e-14);
  });
  const left = {
    outer: [
      { x: 0, y: 0 }, { x: 0, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 0 },
    ],
  };
  const right = {
    outer: [
      { x: 5, y: 0 }, { x: 5, y: 10 }, { x: 15, y: 10 }, { x: 15, y: 0 },
    ],
  };

  it("returns equivalent canonical results independent of operand winding/order", () => {
    const first = engine.intersect([left, right]);
    const second = engine.intersect([right, left]);
    expect(first).toEqual(second);
    expect(first).toHaveLength(1);
    expect(signedRingArea(first[0].outer)).toBeGreaterThan(0);
  });

  it("implements union and xor with stable island ordering", () => {
    const union = engine.union([left, right]);
    expect(union).toHaveLength(1);
    expect(signedRingArea(union[0].outer)).toBeCloseTo(150);

    const xor = engine.xor([left, right]);
    expect(xor).toHaveLength(2);
    expect(xor.map((island) => island.outer[0].x)).toEqual([0, 10]);
    expect(xor.every((island) => signedRingArea(island.outer) > 0)).toBe(true);
  });

  it("recovers the filled island between point-touching XOR holes", () => {
    const rectangle = (x: number, y: number, width: number, height: number) => ({
      outer: [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }],
    });
    const base = rectangle(0, 0, 20, 20);
    const a = rectangle(2, 2, 10, 10);
    const b = rectangle(8, 8, 10, 10);
    for (const operands of [[base, a, b], [a, b, base], [b, base, a]]) {
      const result = engine.xor(operands);
      expect(result.map((island) => Math.abs(signedRingArea(island.outer)))).toEqual([400, 16]);
      expect(result[0].holes?.map((hole) => Math.abs(signedRingArea(hole)))).toEqual([184]);
      expect(result[1].holes).toBeUndefined();
    }
  });

  it("orders separated islands the same when commutative inputs are permuted", () => {
    const far = {
      outer: [
        { x: 30, y: 0 }, { x: 30, y: 10 }, { x: 40, y: 10 }, { x: 40, y: 0 },
      ],
    };
    const forward = engine.union([left, far]);
    const reversed = engine.union([far, left]);

    expect(forward).toEqual(reversed);
    expect(forward.map((island) => island.outer[0].x)).toEqual([0, 30]);
  });

  it("preserves canonical holes through an intersect result", () => {
    const withHole = {
      outer: [
        { x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 },
      ],
      holes: [[
        { x: 5, y: 5 }, { x: 5, y: 15 }, { x: 15, y: 15 }, { x: 15, y: 5 },
      ]],
    };
    const result = engine.intersect([withHole, {
      outer: [
        { x: -5, y: -5 }, { x: 25, y: -5 }, { x: 25, y: 25 }, { x: -5, y: 25 },
      ],
    }]);
    expect(result).toHaveLength(1);
    expect(result[0].holes).toHaveLength(1);
    expect(signedRingArea(result[0].holes![0])).toBeLessThan(0);
  });

  it("rejects invalid direct engine inputs with the stable package code", () => {
    expect(() => engine.intersect([null as any])).toThrow("INVALID_CLOSED_SHAPE");
    expect(() => engine.intersect([{
      outer: [{ x: Number.POSITIVE_INFINITY, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }],
    }])).toThrow("INVALID_CLOSED_SHAPE");
  });
});
