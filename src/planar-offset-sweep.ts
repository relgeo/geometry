import polygonClipping from "polygon-clipping";
import type { Point2D } from "./types";
import type { PolyWithHoles } from "./boolean/BooleanEngine";
import { compareBooleanPoints, compareBooleanRings, normalizePolyWithHoles, signedRingArea } from "./boolean/normalizeClosedShape";
import { GeometryError } from "./error";

export type PlanarJoin = "miter" | "round" | "bevel";
export type PlanarOffsetSide = "left" | "right" | "inside" | "outside";
export type SweepSide = "left" | "right" | "center";
export interface PlanarContour { points: Point2D[]; closed: boolean }
export interface PlanarOptions { join?: PlanarJoin; miterLimit?: number; curveTolerance: number }

const epsilon = 1e-10;
const add = (a: Point2D, b: Point2D, k = 1): Point2D => ({ x: a.x + k * b.x, y: a.y + k * b.y });
const sub = (a: Point2D, b: Point2D): Point2D => ({ x: a.x - b.x, y: a.y - b.y });
const cross = (a: Point2D, b: Point2D) => a.x * b.y - a.y * b.x;
const dot = (a: Point2D, b: Point2D) => a.x * b.x + a.y * b.y;
const normal = (a: Point2D): Point2D => ({ x: -a.y, y: a.x });
const distance = (a: Point2D, b: Point2D) => Math.hypot(a.x - b.x, a.y - b.y);
function invalid(message: string): never { throw new GeometryError(message, "INVALID_OFFSET"); }

function options(o: PlanarOptions) {
  const join = o.join ?? "miter", limit = o.miterLimit ?? 4;
  if (!["miter", "round", "bevel"].includes(join) || !Number.isFinite(limit) || limit < 1 ||
      !Number.isFinite(o.curveTolerance) || o.curveTolerance <= 0) invalid("Invalid join, miter limit or curve tolerance");
  return { join, limit, tolerance: o.curveTolerance };
}

function prepare(c: PlanarContour): Point2D[] {
  const points: Point2D[] = [];
  for (const p of c.points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) invalid("Contour contains a non-finite point");
    if (!points.length || distance(points[points.length - 1], p) > epsilon) points.push(p);
  }
  if (c.closed && points.length > 1 && distance(points[0], points[points.length - 1]) <= epsilon) points.pop();
  if (points.length < (c.closed ? 3 : 2)) invalid("Contour has too few distinct points");
  return points;
}

function tangent(a: Point2D, b: Point2D): Point2D {
  const d = sub(b, a), l = Math.hypot(d.x, d.y);
  if (l <= epsilon) invalid("Degenerate contour segment");
  return { x: d.x / l, y: d.y / l };
}

function arc(center: Point2D, start: Point2D, angle: number, tolerance: number): Point2D[] {
  const v = sub(start, center), radius = Math.hypot(v.x, v.y);
  if (radius <= epsilon) return [start];
  const maxAngle = Math.min(Math.PI / 2, 2 * Math.acos(Math.max(-1, Math.min(1, 1 - tolerance / radius))));
  const count = Math.max(1, Math.ceil(Math.abs(angle) / Math.max(maxAngle, 1e-12)));
  if (count > 1000000) invalid("Arc approximation exceeds the point limit");
  const a = Math.atan2(v.y, v.x);
  return Array.from({ length: count + 1 }, (_, i) => ({
    x: center.x + radius * Math.cos(a + angle * i / count),
    y: center.y + radius * Math.sin(a + angle * i / count),
  }));
}

function intersection(p: Point2D, t: Point2D, q: Point2D, u: Point2D): Point2D | undefined {
  const denominator = cross(t, u);
  if (Math.abs(denominator) <= epsilon) return undefined;
  return add(p, t, cross(sub(q, p), u) / denominator);
}

// Boundary between consecutive parallel segments at a vertex. Interior corners
// always use their intersection; the join setting applies to exterior corners.
function joinPoints(p: Point2D, before: Point2D, after: Point2D, d: number, o: ReturnType<typeof options>): Point2D[] {
  if (d === 0) return [p];
  const a = add(p, normal(before), d), b = add(p, normal(after), d);
  const turn = cross(before, after), cosine = dot(before, after);
  if (Math.abs(turn) <= epsilon) {
    if (cosine < 0) invalid("A reversing contour has no unique offset join");
    return [a];
  }
  const hit = intersection(a, before, b, after);
  if (turn * d > 0) return hit ? [hit] : [a, b];
  if (o.join === "round") {
    const points = arc(p, a, Math.atan2(turn, cosine), o.tolerance);
    points[0] = a; points[points.length - 1] = b;
    return points;
  }
  if (o.join === "miter" && hit && distance(hit, p) / Math.abs(d) <= o.limit + epsilon) return [hit];
  return [a, b];
}

function polygon(points: Point2D[]): polygonClipping.Polygon | undefined {
  if (points.length < 3 || Math.abs(signedRingArea(points)) <= epsilon * epsilon) return undefined;
  return [points.map(p => [p.x, p.y] as [number, number])];
}

function unionPolygons(polygons: polygonClipping.Polygon[]): polygonClipping.MultiPolygon {
  if (!polygons.length) return [];
  // Bound the argument count for long paths.
  let result: polygonClipping.MultiPolygon = [];
  for (let i = 0; i < polygons.length; i += 64) {
    result = polygonClipping.union(result, ...polygons.slice(i, i + 64));
  }
  return result;
}

function toShapes(result: polygonClipping.MultiPolygon): PolyWithHoles[] {
  return result.map(poly => {
    const rings = poly.map(r => r.map(([x, y]) => ({ x, y })));
    return normalizePolyWithHoles(rings[0], rings.slice(1));
  }).sort((a, b) => compareBooleanRings(a.outer, b.outer));
}

function parallel(points: Point2D[], closed: boolean, d: number, o: ReturnType<typeof options>): Point2D[] {
  if (d === 0) return [...points];
  const count = closed ? points.length : points.length - 1;
  const ts = Array.from({ length: count }, (_, i) => tangent(points[i], points[(i + 1) % points.length]));
  const out: Point2D[] = [];
  if (!closed) out.push(add(points[0], normal(ts[0]), d));
  for (let i = closed ? 0 : 1; i < (closed ? points.length : points.length - 1); i++) {
    out.push(...joinPoints(points[i], ts[(i + count - 1) % count], ts[i % count], d, o));
  }
  if (!closed) out.push(add(points[points.length - 1], normal(ts[count - 1]), d));
  return out;
}

function convex(points: Point2D[]): boolean {
  const sign = Math.sign(signedRingArea(points));
  return sign !== 0 && points.every((p, i) =>
    cross(sub(points[(i + 1) % points.length], p),
      sub(points[(i + 2) % points.length], points[(i + 1) % points.length])) * sign >= -epsilon);
}

// Intersect the inward half-planes of a convex contour. This also handles
// collapse, where extending parallel edges would create a spurious island.
function insetConvex(points: Point2D[], amount: number): Point2D[] {
  const sign = Math.sign(signedRingArea(points));
  let out = [...points];
  for (let i = 0; i < points.length && out.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length], n = normal(tangent(a, b));
    const value = (p: Point2D) => sign * dot(sub(p, a), n) - amount;
    const input = out; out = [];
    for (let j = 0; j < input.length; j++) {
      const p = input[j], q = input[(j + 1) % input.length], vp = value(p), vq = value(q);
      if (vp >= 0) out.push(p);
      if ((vp >= 0) !== (vq >= 0)) out.push(add(p, sub(q, p), vp / (vp - vq)));
    }
  }
  return out.length >= 3 && Math.abs(signedRingArea(out)) > epsilon * epsilon ? out : [];
}

function sufficientlyFar(points: Point2D[], source: Point2D[], d: number): boolean {
  const threshold = Math.max(0, Math.abs(d) - Math.max(1e-8, Math.abs(d) * 1e-8));
  return points.every(p => source.every((a, i) => {
    const b = source[(i + 1) % source.length], v = sub(b, a), length = dot(v, v);
    if (!length) return distance(p, a) >= threshold;
    const t = Math.max(0, Math.min(1, dot(sub(p, a), v) / length));
    return distance(p, add(a, v, t)) >= threshold;
  }));
}

function closedParallel(points: Point2D[], d: number, o: ReturnType<typeof options>): Point2D[] | undefined {
  const inward = d * Math.sign(signedRingArea(points)) > 0;
  if (inward && convex(points)) return insetConvex(points, Math.abs(d));
  const ring = parallel(points, true, d, o);
  if (inward && !sufficientlyFar(ring, points, d)) return undefined;
  try { return normalizePolyWithHoles(ring, []).outer; } catch { return undefined; }
}

// Sort by the same canonical boundary key as Boolean without reversing the
// returned traversal, which remains significant for subsequent offsets.
function ringKey(points: Point2D[]): Point2D[] {
  const ring = signedRingArea(points) < 0 ? [...points].reverse() : [...points];
  let start = 0;
  for (let i = 1; i < ring.length; i++) {
    for (let j = 0; j < ring.length; j++) {
      const order = compareBooleanPoints(ring[(i + j) % ring.length], ring[(start + j) % ring.length]);
      if (order < 0) start = i;
      if (order !== 0) break;
    }
  }
  return [...ring.slice(start), ...ring.slice(0, start)];
}

function outlineOpen(points: Point2D[], low: number, high: number, o: ReturnType<typeof options>): Point2D[] {
  const lower = parallel(points, false, low, o), upper = parallel(points, false, high, o);
  const first = tangent(points[0], points[1]), last = tangent(points[points.length - 2], points[points.length - 1]);
  const radius = (high - low) / 2, mid = (high + low) / 2;
  const start = add(points[0], normal(first), mid), end = add(points[points.length - 1], normal(last), mid);
  if (o.join === "miter" && o.limit + epsilon >= Math.SQRT2) {
    return [add(lower[0], first, -radius), ...lower.slice(1, -1),
      add(lower[lower.length - 1], last, radius), add(upper[upper.length - 1], last, radius),
      ...upper.slice(1, -1).reverse(), add(upper[0], first, -radius)];
  }
  const endCap = o.join === "round" ? arc(end, lower[lower.length - 1], Math.PI, o.tolerance) : [];
  const startCap = o.join === "round" ? arc(start, upper[0], Math.PI, o.tolerance) : [];
  if (endCap.length) { endCap[0] = lower[lower.length - 1]; endCap[endCap.length - 1] = upper[upper.length - 1]; }
  if (startCap.length) { startCap[0] = upper[0]; startCap[startCap.length - 1] = lower[0]; }
  return [...lower, ...endCap.slice(1), ...upper.slice().reverse().slice(endCap.length ? 1 : 0), ...startCap.slice(1, -1)];
}

function ribbons(c: PlanarContour, low: number, high: number, o: ReturnType<typeof options>, caps: boolean): polygonClipping.Polygon[] {
  const p = prepare(c), n = p.length, count = c.closed ? n : n - 1;
  const ts = Array.from({ length: count }, (_, i) => tangent(p[i], p[(i + 1) % n]));
  const polys: polygonClipping.Polygon[] = [];
  const push = (points: Point2D[]) => { const poly = polygon(points); if (poly) polys.push(poly); };
  for (let i = 0; i < count; i++) {
    const a = p[i], b = p[(i + 1) % n], v = normal(ts[i]);
    push([add(a, v, low), add(b, v, low), add(b, v, high), add(a, v, high)]);
  }
  for (let i = c.closed ? 0 : 1; i < (c.closed ? n : n - 1); i++) {
    const before = ts[(i + count - 1) % count], after = ts[i % count], turn = cross(before, after);
    if (Math.abs(turn) <= epsilon) {
      if (dot(before, after) < 0) invalid("A reversing contour has no unique sweep join");
      continue;
    }
    const d = turn > 0 ? low : high;
    if (d === 0) continue;
    const a = add(p[i], normal(before), d), b = add(p[i], normal(after), d);
    const outer = joinPoints(p[i], before, after, d, o);
    push([p[i], a, ...outer, b]);
  }
  if (!c.closed && caps) {
    const radius = (high - low) / 2, middle = (high + low) / 2;
    for (const end of [0, 1]) {
      const vertex = end ? p[n - 1] : p[0], t = ts[end ? count - 1 : 0], v = normal(t);
      const center = add(vertex, v, middle), a = add(vertex, v, low), b = add(vertex, v, high);
      if (o.join === "miter" && o.limit + epsilon >= Math.SQRT2) {
        const dir = end ? radius : -radius;
        push([a, b, add(b, t, dir), add(a, t, dir)]);
      } else if (o.join === "round") {
        // At the start travel from the high edge around the backward tangent;
        // at the end from the low edge around the forward tangent.
        const cap = arc(center, end ? a : b, Math.PI, o.tolerance);
        cap[0] = end ? a : b; cap[cap.length - 1] = end ? b : a;
        push(cap);
      }
    }
  }
  return polys;
}

/** Form the union of the 2D ribbons, including independent source contours. */
export function sweepPlanarContours(contours: PlanarContour[], width: number, side: SweepSide, settings: PlanarOptions): PolyWithHoles[] {
  const o = options(settings);
  if (!Number.isFinite(width) || width <= 0 || !["left", "right", "center"].includes(side)) invalid("Sweep width must be positive and side valid");
  const low = side === "left" ? 0 : side === "right" ? -width : -width / 2;
  const high = side === "right" ? 0 : side === "left" ? width : width / 2;
  const direct: PolyWithHoles[] = [];
  const fallback: PlanarContour[] = [];
  for (const c of contours) {
    const points = prepare(c);
    try {
      if (!c.closed) {
        direct.push(normalizePolyWithHoles(outlineOpen(points, low, high, o), []));
      } else {
        const sign = Math.sign(signedRingArea(points));
        if (!sign) throw new Error("Zero area");
        const outer = closedParallel(points, sign > 0 ? low : high, o);
        const inner = closedParallel(points, sign > 0 ? high : low, o);
        if (!outer?.length || inner === undefined) throw new Error("Complex offset");
        direct.push(normalizePolyWithHoles(outer, inner.length ? [inner] : []));
      }
    } catch {
      fallback.push(c);
    }
  }
  if (direct.length === 1 && !fallback.length) return direct;
  const polygons: polygonClipping.Polygon[] = direct.map(s =>
    [s.outer, ...(s.holes ?? [])].map(r => r.map(p => [p.x, p.y] as [number, number])));
  polygons.push(...fallback.flatMap(c => ribbons(c, low, high, o, true)));
  return toShapes(unionPolygons(polygons));
}

/** Offset each source line independently. Closed contours may split or collapse. */
export function offsetPlanarContours(contours: PlanarContour[], amount: number, side: PlanarOffsetSide, settings: PlanarOptions): PlanarContour[] {
  const o = options(settings);
  if (!Number.isFinite(amount) || amount < 0 || !["left", "right", "inside", "outside"].includes(side)) invalid("Offset distance must be non-negative and side valid");
  const result: PlanarContour[] = [];
  for (const c of contours) {
    const p = prepare(c);
    if (!c.closed && (side === "inside" || side === "outside")) invalid("Inside and outside require a closed contour");
    const area = c.closed ? signedRingArea(p) : 0;
    if (c.closed && Math.abs(area) <= epsilon * epsilon) invalid("Closed offset contour has no area");
    // Validate even at zero distance so inside/outside has a well-defined side.
    const source = c.closed ? normalizePolyWithHoles(p, []) : undefined;
    const inward = side === "inside" || (side === "left" && area > 0) || (side === "right" && area < 0);
    const d = side === "left" ? amount : side === "right" ? -amount :
      (area > 0 ? 1 : -1) * (side === "inside" ? amount : -amount);
    if (amount === 0) { result.push({ points: p, closed: c.closed }); continue; }
    if (!c.closed) {
      const ts = p.slice(1).map((b, i) => tangent(p[i], b));
      const points = [add(p[0], normal(ts[0]), d)];
      for (let i = 1; i < p.length - 1; i++) points.push(...joinPoints(p[i], ts[i - 1], ts[i], d, o));
      points.push(add(p[p.length - 1], normal(ts[ts.length - 1]), d));
      result.push({ points, closed: false });
      continue;
    }
    // Prefer a direct parallel ring when it is simple. Convex insets use
    // half-plane clipping so collapse cannot turn into an inverted contour.
    const parallelRing = closedParallel(p, d, o);
    if (parallelRing !== undefined) {
      if (parallelRing.length) {
        const oriented = Math.sign(signedRingArea(parallelRing)) === Math.sign(area) ? parallelRing : [...parallelRing].reverse();
        result.push({ points: oriented, closed: true });
      }
      continue;
    }
    // More complex insets can split. Clip their ribbon against the source.

    const original = polygon(source!.outer)!;
    const band = unionPolygons(ribbons({ points: p, closed: true }, Math.min(0, d), Math.max(0, d), o, false));
    const clipped = inward ? polygonClipping.difference(original, band) : polygonClipping.union(original, band);
    for (const shape of toShapes(clipped)) {
      for (const ring of [shape.outer, ...(shape.holes ?? [])]) {
        const oriented = Math.sign(signedRingArea(ring)) === Math.sign(area) ? ring : [...ring].reverse();
        result.push({ points: oriented, closed: true });
      }
    }
  }
  if (result.every(c => c.closed)) {
    const keys = new Map(result.map(c => [c, ringKey(c.points)]));
    result.sort((a, b) => compareBooleanRings(keys.get(a)!, keys.get(b)!));
  }
  return result;
}
