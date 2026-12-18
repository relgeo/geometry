import polygonClipping from "polygon-clipping";
import type { BooleanEngine, ClosedShapeInput, PolyWithHoles, Polygon2D } from "./BooleanEngine";
import type { Point2D } from "../types";
import { cleanPoints, compareBooleanRings, normalizePolyWithHoles, signedRingArea } from "./normalizeClosedShape";
import { GeometryError } from "../error";
import { snapBooleanOperands } from "./snapBooleanTopology";

function canonicalizeInput(shape: ClosedShapeInput): PolyWithHoles {
  if (!shape || typeof shape !== "object") {
    throw new GeometryError("boolean operand must be an object", "INVALID_CLOSED_SHAPE");
  }
  return normalizePolyWithHoles(shape.outer, shape.holes === undefined ? [] : shape.holes);
}

function canonicalizeInputs(shapes: ClosedShapeInput[]): PolyWithHoles[] {
  return shapes.map(canonicalizeInput);
}

function canonicalizeResults(results: PolyWithHoles[]): PolyWithHoles[] {
  const canonical = results.map((result) =>
    normalizePolyWithHoles(result.outer, result.holes ?? [])
  );

  // Collection order is semantic because result.pick indexes islands. Compare
  // complete canonical topology so equal lower-left points/vertex counts do
  // not fall back to engine enumeration order.
  return canonical.sort((a, b) => {
    const outerOrder = compareBooleanRings(a.outer, b.outer);
    if (outerOrder !== 0) return outerOrder;
    const leftHoles = a.holes ?? [];
    const rightHoles = b.holes ?? [];
    const sharedHoles = Math.min(leftHoles.length, rightHoles.length);
    for (let index = 0; index < sharedHoles; index += 1) {
      const holeOrder = compareBooleanRings(leftHoles[index], rightHoles[index]);
      if (holeOrder !== 0) return holeOrder;
    }
    return leftHoles.length - rightHoles.length;
  });
}

function toPolygonClippingGeom(shape: ClosedShapeInput): polygonClipping.Polygon {
  const outerRing = shape.outer.map((p) => [p.x, p.y] as [number, number]);
  const holeRings = (shape.holes || []).map((h) => h.map((p) => [p.x, p.y] as [number, number]));
  return [outerRing, ...holeRings];
}

// Polygon clipping can represent point-touching holes as separate rings of one
// polygon. Recover the connected filled faces before validating their holes.
function splitTouchingContours(shape: PolyWithHoles): PolyWithHoles[] {
  const rings = [shape.outer, ...(shape.holes ?? [])].map((ring, index) => {
    const points = cleanPoints(ring);
    return (signedRingArea(points) < 0) === (index > 0) ? points : [...points].reverse();
  });
  const key = (p: Point2D) => `${p.x},${p.y}`;
  const vertices = [...new Map(rings.flat().map((p) => [key(p), p])).values()]
    .sort((a, b) => a.x - b.x || a.y - b.y);
  const byKey = new Map(vertices.map((p) => [key(p), p]));
  const lowerBound = (x: number) => {
    let lo = 0, hi = vertices.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (vertices[mid].x < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const tolerance = 1e-10;
  const seen = new Set<string>();
  const edges: [string, string][] = [];
  let hasTouch = false;
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      if (seen.has(key(a))) hasTouch = true;
      seen.add(key(a));
      const dx = b.x - a.x, dy = b.y - a.y, lengthSquared = dx * dx + dy * dy;
      if (!lengthSquared) continue;
      const length = Math.sqrt(lengthSquared);
      const cuts: [number, string][] = [[0, key(a)], [1, key(b)]];
      const maxX = Math.max(a.x, b.x) + tolerance;
      for (let j = lowerBound(Math.min(a.x, b.x) - tolerance); j < vertices.length; j++) {
        const p = vertices[j];
        if (p.x > maxX) break;
        if (key(p) === key(a) || key(p) === key(b) || p.y < Math.min(a.y, b.y) - tolerance || p.y > Math.max(a.y, b.y) + tolerance) continue;
        const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSquared;
        if (t <= 0 || t >= 1) continue;
        if (Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / length <= tolerance) {
          cuts.push([t, key(p)]);
          hasTouch = true;
        }
      }
      cuts.sort((left, right) => left[0] - right[0]);
      for (let j = 1; j < cuts.length; j++) edges.push([cuts[j - 1][1], cuts[j][1]]);
    }
  }
  if (!hasTouch) return [shape];

  const edgeKey = (a: string, b: string) => `${a}|${b}`;
  const boundary = new Map<string, [string, string]>();
  for (const [a, b] of edges) {
    if (!boundary.delete(edgeKey(b, a))) boundary.set(edgeKey(a, b), [a, b]);
  }
  const outgoing = new Map<string, string[]>();
  for (const [a, b] of boundary.values()) outgoing.set(a, [...(outgoing.get(a) ?? []), b]);
  const next = (previous: string, current: string) => {
    const a = byKey.get(previous)!, b = byKey.get(current)!;
    const reverse = Math.atan2(a.y - b.y, a.x - b.x);
    let best: string | undefined, bestTurn = Infinity;
    for (const candidate of outgoing.get(current) ?? []) {
      const c = byKey.get(candidate)!;
      const angle = Math.atan2(c.y - b.y, c.x - b.x);
      const turn = ((reverse - angle) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
      if (turn < bestTurn) { best = candidate; bestTurn = turn; }
    }
    if (best === undefined) throw new GeometryError("Boolean boundary is not closed", "INVALID_CLOSED_SHAPE");
    return best;
  };
  const outers: Polygon2D[] = [], holes: Polygon2D[] = [];
  const addRing = (ring: string[]) => {
    const positions = new Map<string, number>();
    for (let i = 0; i < ring.length; i++) {
      const previous = positions.get(ring[i]);
      if (previous !== undefined) {
        addRing(ring.slice(previous, i));
        addRing([...ring.slice(0, previous), ...ring.slice(i)]);
        return;
      }
      positions.set(ring[i], i);
    }
    if (ring.length < 3) return;
    const points = ring.map((p) => byKey.get(p)!);
    const area = signedRingArea(points);
    if (area > 0) outers.push(points);
    else if (area < 0) holes.push(points);
  };
  const visited = new Set<string>();
  for (const [a, b] of boundary.values()) {
    if (visited.has(edgeKey(a, b))) continue;
    const ring: string[] = [];
    let current = a, following = b;
    do {
      const id = edgeKey(current, following);
      if (visited.has(id)) throw new GeometryError("Boolean boundary has inconsistent junctions", "INVALID_CLOSED_SHAPE");
      visited.add(id);
      ring.push(current);
      [current, following] = [following, next(current, following)];
    } while (current !== a || following !== b);
    addRing(ring);
  }
  const contains = (ring: Polygon2D, p: Point2D) => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i], b = ring[j];
      if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
    }
    return inside;
  };
  const assigned = outers.map(() => [] as Polygon2D[]);
  for (const hole of holes) {
    let owner = -1, smallest = Infinity;
    const holeArea = Math.abs(signedRingArea(hole));
    outers.forEach((outer, index) => {
      const area = Math.abs(signedRingArea(outer));
      // Shared junction vertices can also lie on a smaller filled island.
      // A containing outer must have greater area than the hole itself.
      if (area > holeArea && area < smallest && hole.some((p) => contains(outer, p))) { owner = index; smallest = area; }
    });
    if (owner < 0) throw new GeometryError("Boolean hole has no outer boundary", "INVALID_CLOSED_SHAPE");
    assigned[owner].push(hole);
  }
  return outers.map((outer, index) => ({ outer, holes: assigned[index] }));
}

function fromPolygonClippingGeom(geom: polygonClipping.MultiPolygon): PolyWithHoles[] {
  return geom.flatMap((poly) => {
    const outer: Polygon2D = poly[0].map(([x, y]) => ({ x, y }));
    const holes: Polygon2D[] = poly.slice(1).map((ring) => ring.map(([x, y]) => ({ x, y })));
    return splitTouchingContours({
      outer,
      holes: holes.length > 0 ? holes : undefined,
    });
  });
}

export class ClipperBooleanEngine implements BooleanEngine {
  union(shapes: ClosedShapeInput[]): PolyWithHoles[] {
    if (shapes.length === 0) return [];
    const canonicalShapes = snapBooleanOperands(canonicalizeInputs(shapes));
    if (canonicalShapes.length === 1) return canonicalShapes;
    
    const geoms = canonicalShapes.map(toPolygonClippingGeom);
    // union takes polygonClipping.Polygon[] and returns polygonClipping.MultiPolygon
    const result = polygonClipping.union.apply(polygonClipping, geoms as any);
    return canonicalizeResults(fromPolygonClippingGeom(result));
  }

  subtract(base: ClosedShapeInput, tools: ClosedShapeInput[]): PolyWithHoles[] {
    const [canonicalBase, ...canonicalTools] = snapBooleanOperands([
      canonicalizeInput(base), ...canonicalizeInputs(tools),
    ]);
    if (canonicalTools.length === 0) return [canonicalBase];
    
    const baseGeom = toPolygonClippingGeom(canonicalBase);
    const toolGeoms = canonicalTools.map(toPolygonClippingGeom);
    // difference takes a base polygon and subtracts tools, returning a MultiPolygon
    const result = polygonClipping.difference.apply(polygonClipping, [baseGeom, ...toolGeoms] as any);
    return canonicalizeResults(fromPolygonClippingGeom(result));
  }

  intersect(shapes: ClosedShapeInput[]): PolyWithHoles[] {
    if (shapes.length === 0) return [];
    const canonicalShapes = snapBooleanOperands(canonicalizeInputs(shapes));
    if (canonicalShapes.length === 1) return canonicalShapes;
    
    const first = toPolygonClippingGeom(canonicalShapes[0]);
    const rest = canonicalShapes.slice(1).map(toPolygonClippingGeom);
    const result = polygonClipping.intersection.apply(polygonClipping, [first, ...rest] as any);
    return canonicalizeResults(fromPolygonClippingGeom(result));
  }

  xor(shapes: ClosedShapeInput[]): PolyWithHoles[] {
    if (shapes.length === 0) return [];
    const canonicalShapes = snapBooleanOperands(canonicalizeInputs(shapes));
    if (canonicalShapes.length === 1) return canonicalShapes;
    
    const first = toPolygonClippingGeom(canonicalShapes[0]);
    const rest = canonicalShapes.slice(1).map(toPolygonClippingGeom);
    const result = polygonClipping.xor.apply(polygonClipping, [first, ...rest] as any);
    return canonicalizeResults(fromPolygonClippingGeom(result));
  }
}
