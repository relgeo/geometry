import type { ResolvedObject, PathResolvedSegment } from "../types";
import { samplePathLikeObject } from "../utils";
import type { PolyWithHoles, Polygon2D } from "./BooleanEngine";
import { applyTransformPipeline } from "../transforms";
import { GeometryError } from "../error";
import { booleanTopologyDistanceLimit, GEOMETRY_TOLERANCES } from "../tolerance";

export const BOOLEAN_MAX_CURVE_DEVIATION_MM = 0.01;
export const BOOLEAN_TOPOLOGY_TOLERANCE = 1e-7;
// Ordering keys absorb clipping roundoff without changing output coordinates.
const BOOLEAN_ORDER_PRECISION = 1e6;

export function compareBooleanPoints(a: Point, b: Point): number {
  const key = (value: number) => Math.floor(value * BOOLEAN_ORDER_PRECISION + 0.5);
  return key(a.x) - key(b.x) || key(a.y) - key(b.y);
}

export function compareBooleanRings(a: Polygon2D, b: Polygon2D): number {
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const order = compareBooleanPoints(a[index], b[index]);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}
const MAX_BOOLEAN_CURVE_POINTS = 1_000_000;

function assertFinitePoint(point: { x: number; y: number }, label: string): void {
  if (!point || typeof point !== "object" || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new GeometryError(`${label} contains a non-finite point`, "INVALID_CLOSED_SHAPE");
  }
}

type Point = { x: number; y: number };
type CurveSegment = PathResolvedSegment;

function pointDistance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function pointToSegmentDistance(point: Point, start: Point, end: Point): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return pointDistance(point, start);
  const t = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared));
  return pointDistance(point, { x: start.x + t * dx, y: start.y + t * dy });
}

function distanceToChord(point: Point, start: Point, end: Point): number {
  return pointToSegmentDistance(point, start, end);
}

function controlPolygonLength(points: Point[]): number {
  let length = 0;
  for (let index = 1; index < points.length; index++) length += pointDistance(points[index - 1], points[index]);
  return length;
}

function splitBezier(points: Point[]): [Point[], Point[]] {
  const levels: Point[][] = [points];
  while (levels[levels.length - 1].length > 1) {
    const previous = levels[levels.length - 1];
    levels.push(previous.slice(1).map((point, index) => ({
      x: (previous[index].x + point.x) / 2,
      y: (previous[index].y + point.y) / 2,
    })));
  }
  return [
    levels.map((level) => level[0]),
    levels.map((level) => level[level.length - 1]).reverse(),
  ];
}

function flattenBezier(points: Point[], tolerance: number): Point[] {
  const result: Point[] = [points[0]];
  const visit = (control: Point[], depth: number): void => {
    const start = control[0];
    const end = control[control.length - 1];
    const maxControlDistance = Math.max(...control.slice(1, -1).map((point) => distanceToChord(point, start, end)), 0);
    const excessLength = Math.max(0, controlPolygonLength(control) - pointDistance(start, end));
    // The distance and control-polygon excess bounds together prevent a flat
    // control polygon that doubles back along its chord from being accepted.
    if (maxControlDistance + excessLength <= tolerance) {
      result.push(end);
      if (result.length > MAX_BOOLEAN_CURVE_POINTS) {
        throw new GeometryError("curve approximation exceeds the Boolean point limit", "INVALID_CLOSED_SHAPE");
      }
      return;
    }
    if (depth >= 24) {
      throw new GeometryError("curve approximation cannot meet the Boolean deviation bound", "INVALID_CLOSED_SHAPE");
    }
    const [left, right] = splitBezier(control);
    visit(left, depth + 1);
    visit(right, depth + 1);
  };
  visit(points, 0);
  return result;
}

function adaptiveCircleSteps(radius: number, sweepRadians: number, tolerance: number): number {
  if (radius <= 0 || !Number.isFinite(radius)) return 1;
  const ratio = Math.min(2, Math.max(0, tolerance / radius));
  const maxAngle = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - ratio)));
  if (maxAngle <= 0 || !Number.isFinite(maxAngle)) return MAX_BOOLEAN_CURVE_POINTS;
  return Math.max(1, Math.ceil(Math.abs(sweepRadians) / maxAngle));
}

function fullEllipseSteps(radius: number, tolerance: number): number {
  // Include the four extrema so a contour tangent to an axis-aligned boundary
  // retains its contact when it is converted to a polygon.
  return 4 * Math.ceil(Math.max(4, adaptiveCircleSteps(radius, 2 * Math.PI, tolerance)) / 4);
}

function ellipseUnitPoint(index: number, steps: number): Point {
  const quarter = steps / 4;
  if (index % quarter === 0) {
    return [{ x: 1, y: 0 }, { x: 0, y: 1 }, { x: -1, y: 0 }, { x: 0, y: -1 }][index / quarter];
  }
  const angle = (index * 2 * Math.PI) / steps;
  return { x: Math.cos(angle), y: Math.sin(angle) };
}

function sampleBooleanSegment(segment: CurveSegment, tolerance: number): Point[] {
  if (segment.type === "line") return [{ x: segment.x1, y: segment.y1 }, { x: segment.x2, y: segment.y2 }];
  if (segment.type === "quadratic") {
    return flattenBezier([
      { x: segment.x1, y: segment.y1 },
      { x: segment.cpx, y: segment.cpy },
      { x: segment.x2, y: segment.y2 },
    ], tolerance);
  }
  if (segment.type === "cubic") {
    return flattenBezier([
      { x: segment.x1, y: segment.y1 },
      { x: segment.cp1x, y: segment.cp1y },
      { x: segment.cp2x, y: segment.cp2y },
      { x: segment.x2, y: segment.y2 },
    ], tolerance);
  }

  const startAngle = Math.atan2(segment.y1 - segment.cy, segment.x1 - segment.cx);
  let endAngle = Math.atan2(segment.y2 - segment.cy, segment.x2 - segment.cx);
  if (segment.sweep === 1 && endAngle < startAngle) endAngle += Math.PI * 2;
  if (segment.sweep === 0 && endAngle > startAngle) endAngle -= Math.PI * 2;
  const delta = endAngle - startAngle;
  const steps = adaptiveCircleSteps(segment.radius, delta, tolerance);
  if (steps > MAX_BOOLEAN_CURVE_POINTS) {
    throw new GeometryError("curve approximation exceeds the Boolean point limit", "INVALID_CLOSED_SHAPE");
  }
  return Array.from({ length: steps + 1 }, (_, index) => {
    const angle = startAngle + delta * index / steps;
    return { x: segment.cx + segment.radius * Math.cos(angle), y: segment.cy + segment.radius * Math.sin(angle) };
  });
}

export function sampleBooleanSegments(segments: CurveSegment[], tolerance: number): Point[] {
  const points: Point[] = [];
  for (const [index, segment] of segments.entries()) {
    const sampled = sampleBooleanSegment(segment, tolerance);
    points.push(...(index === 0 ? sampled : sampled.slice(1)));
    if (points.length > MAX_BOOLEAN_CURVE_POINTS) {
      throw new GeometryError("curve approximation exceeds the Boolean point limit", "INVALID_CLOSED_SHAPE");
    }
  }
  return points;
}

function sampleBooleanPathLikeObject(obj: any, tolerance: number): Point[] {
  if (Array.isArray(obj.segments) && obj.segments.length > 0) {
    return sampleBooleanSegments(obj.segments, tolerance);
  }
  return (obj.points ?? []).map((point: Point) => ({ x: point.x, y: point.y }));
}

function maximumTransformScale(transform: ResolvedObject["transform"]): number {
  if (!transform?.length) return 1;
  return transform.reduce((scale, operation) =>
    operation.type === "scale" ? scale * Math.max(Math.abs(operation.factor[0]), Math.abs(operation.factor[1])) : scale, 1);
}

function applyResolvedTransform(
  shape: PolyWithHoles,
  obj: ResolvedObject,
): PolyWithHoles {
  if (!obj.transform?.length) return shape;
  const transform = (point: Point) => applyTransformPipeline(point, obj.transform!);
  return normalizePolyWithHoles(
    shape.outer.map(transform),
    shape.holes?.map((hole) => hole.map(transform)) ?? [],
  );
}

export function cleanPoints(
  points: { x: number, y: number }[],
  label = "ring",
): { x: number, y: number }[] {
  if (!Array.isArray(points)) {
    throw new GeometryError(`${label} must be an array of points`, "INVALID_CLOSED_SHAPE");
  }
  const result: { x: number, y: number }[] = [];
  for (const [index, p] of points.entries()) {
    assertFinitePoint(p, `${label}[${index}]`);
    if (result.length === 0) {
      result.push(p);
      continue;
    }
    const last = result[result.length - 1];
    const dx = p.x - last.x;
    const dy = p.y - last.y;
    if (Math.hypot(dx, dy) > GEOMETRY_TOLERANCES.pathCleanup) {
      result.push(p);
    }
  }
  if (result.length > 1) {
    const first = result[0];
    const last = result[result.length - 1];
    if (Math.hypot(first.x - last.x, first.y - last.y) < GEOMETRY_TOLERANCES.pathCleanup) {
      result.pop();
    }
  }
  return result;
}

export type RingWinding = "ccw" | "cw";

export interface ClosedShapeNormalizationOptions {
  /** Maximum geometric deviation in the caller's resolved coordinate unit. */
  curveTolerance?: number;
}

/** Signed shoelace area; positive means counter-clockwise in package coordinates. */
export function signedRingArea(points: { x: number; y: number }[]): number {
  if (points.length < 3) return 0;
  // Translate to a local origin to avoid cancellation for small rings at
  // large scene coordinates.
  const origin = points[0];
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const current = points[i];
    const next = points[(i + 1) % points.length];
    area += (current.x - origin.x) * (next.y - origin.y)
      - (next.x - origin.x) * (current.y - origin.y);
  }
  return area / 2;
}

function ringHasUnexpectedSelfIntersection(
  ring: { x: number; y: number }[],
): boolean {
  const epsilon = GEOMETRY_TOLERANCES.modifier;
  const orient = (
    a: { x: number; y: number },
    b: { x: number; y: number },
    c: { x: number; y: number },
  ) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  const onSegment = (
    point: { x: number; y: number },
    start: { x: number; y: number },
    end: { x: number; y: number },
  ) => {
    const length = Math.hypot(end.x - start.x, end.y - start.y);
    const crossTolerance = epsilon * length;
    if (Math.abs(orient(start, end, point)) > crossTolerance) return false;
    return point.x >= Math.min(start.x, end.x) - epsilon
      && point.x <= Math.max(start.x, end.x) + epsilon
      && point.y >= Math.min(start.y, end.y) - epsilon
      && point.y <= Math.max(start.y, end.y) + epsilon;
  };
  const segmentsTouchOrCross = (
    a: { x: number; y: number },
    b: { x: number; y: number },
    c: { x: number; y: number },
    d: { x: number; y: number },
  ) => {
    const abScale = epsilon * Math.hypot(b.x - a.x, b.y - a.y);
    const cdScale = epsilon * Math.hypot(d.x - c.x, d.y - c.y);
    const abC = orient(a, b, c);
    const abD = orient(a, b, d);
    const cdA = orient(c, d, a);
    const cdB = orient(c, d, b);
    const properCross =
      (abC > abScale && abD < -abScale || abC < -abScale && abD > abScale)
      && (cdA > cdScale && cdB < -cdScale || cdA < -cdScale && cdB > cdScale);
    return properCross
      || onSegment(c, a, b)
      || onSegment(d, a, b)
      || onSegment(a, c, d)
      || onSegment(b, c, d);
  };

  for (let first = 0; first < ring.length; first++) {
    const a = ring[first];
    const b = ring[(first + 1) % ring.length];
    for (let second = first + 1; second < ring.length; second++) {
      const c = ring[second];
      const d = ring[(second + 1) % ring.length];
      const adjacent = second === first + 1
        || first === 0 && second === ring.length - 1;
      if (!segmentsTouchOrCross(a, b, c, d)) continue;
      if (!adjacent) return true;

      // Consecutive edges may share their common vertex, but they may not
      // double back and overlap along any additional length.
      if (second === first + 1) {
        if (onSegment(d, a, b) || onSegment(a, c, d)) return true;
      } else if (onSegment(c, a, b) || onSegment(b, c, d)) {
        return true;
      }
    }
  }
  return false;
}

export function normalizeRing(
  points: { x: number; y: number }[],
  winding: RingWinding,
  label: string
): Polygon2D {
  const cleaned = cleanPoints(points);
  const area = signedRingArea(cleaned);
  if (cleaned.length < 3 || !Number.isFinite(area) || area === 0) {
    throw new GeometryError(`${label} must contain a non-degenerate closed ring`, "INVALID_CLOSED_SHAPE");
  }
  if (ringHasUnexpectedSelfIntersection(cleaned)) {
    throw new GeometryError(
      `${label} self-intersects or touches itself away from adjacent shared vertices`,
      "SELF_INTERSECTING_PATH",
    );
  }

  const wantsClockwise = winding === "cw";
  const isClockwise = area < 0;
  const oriented = wantsClockwise === isClockwise ? cleaned : [...cleaned].reverse();
  let start = 0;
  for (let i = 1; i < oriented.length; i++) {
    for (let offset = 0; offset < oriented.length; offset++) {
      const order = compareBooleanPoints(
        oriented[(i + offset) % oriented.length],
        oriented[(start + offset) % oriented.length],
      );
      if (order < 0) start = i;
      if (order !== 0) break;
    }
  }
  return [...oriented.slice(start), ...oriented.slice(0, start)];
}

export function normalizePolyWithHoles(
  outer: { x: number; y: number }[],
  holes: { x: number; y: number }[][] = []
): PolyWithHoles {
  if (!Array.isArray(holes)) {
    throw new GeometryError("holes must be an array of rings", "INVALID_CLOSED_SHAPE");
  }
  const normalizedOuter = normalizeRing(outer, "ccw", "outer ring");
  const normalizedHoles = holes.map((hole, index) =>
    normalizeRing(hole, "cw", `hole ring ${index}`)
  );

  validateHoleTopology(normalizedOuter, normalizedHoles);

  // Hole order has no semantic meaning. Canonicalize it so equivalent inputs
  // produce the same downstream boolean/serialization order.
  normalizedHoles.sort(compareBooleanRings);
  return {
    outer: normalizedOuter,
    holes: normalizedHoles.length > 0 ? normalizedHoles : undefined,
  };
}

function pointInRing(point: { x: number; y: number }, ring: { x: number; y: number }[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const current = ring[i];
    const previous = ring[j];
    const crosses = ((current.y > point.y) !== (previous.y > point.y))
      && point.x < (previous.x - current.x) * (point.y - current.y) / (previous.y - current.y) + current.x;
    if (crosses) inside = !inside;
  }
  return inside;
}

function orientation(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function segmentsWithinTolerance(a: Point, b: Point, c: Point, d: Point, tolerance: number): boolean {
  const abLength = pointDistance(a, b);
  const cdLength = pointDistance(c, d);
  const abC = orientation(a, b, c);
  const abD = orientation(a, b, d);
  const cdA = orientation(c, d, a);
  const cdB = orientation(c, d, b);
  const abEpsilon = tolerance * Math.max(abLength, 1);
  const cdEpsilon = tolerance * Math.max(cdLength, 1);
  const properCross = ((abC > abEpsilon && abD < -abEpsilon) || (abC < -abEpsilon && abD > abEpsilon))
    && ((cdA > cdEpsilon && cdB < -cdEpsilon) || (cdA < -cdEpsilon && cdB > cdEpsilon));
  if (properCross) return true;
  return Math.min(
    pointToSegmentDistance(a, c, d),
    pointToSegmentDistance(b, c, d),
    pointToSegmentDistance(c, a, b),
    pointToSegmentDistance(d, a, b),
  ) <= booleanTopologyDistanceLimit(a, b, c, d, tolerance);
}

function ringsWithinTolerance(left: Point[], right: Point[], tolerance: number): boolean {
  for (let i = 0; i < left.length; i++) {
    const a = left[i];
    const b = left[(i + 1) % left.length];
    for (let j = 0; j < right.length; j++) {
      if (segmentsWithinTolerance(a, b, right[j], right[(j + 1) % right.length], tolerance)) return true;
    }
  }
  return false;
}

function ringCentroid(ring: { x: number; y: number }[]): { x: number; y: number } {
  return ring.reduce(
    (sum, point) => ({ x: sum.x + point.x / ring.length, y: sum.y + point.y / ring.length }),
    { x: 0, y: 0 },
  );
}

function validateHoleTopology(
  outer: { x: number; y: number }[],
  holes: { x: number; y: number }[][],
): void {
  const tolerance = GEOMETRY_TOLERANCES.booleanTopology;
  for (let index = 0; index < holes.length; index++) {
    const hole = holes[index];
    const verticesInside = hole.every((point) => pointInRing(point, outer));
    const centroidInside = pointInRing(ringCentroid(hole), outer);
    if (!verticesInside || !centroidInside || ringsWithinTolerance(outer, hole, tolerance)) {
      throw new GeometryError(
        `hole ${index} must be strictly inside and separated from the outer boundary by more than ${tolerance} scene units`,
        "HOLE_OUTSIDE_BOUNDARY",
      );
    }

    for (let otherIndex = index + 1; otherIndex < holes.length; otherIndex++) {
      const other = holes[otherIndex];
      const overlaps = ringsWithinTolerance(hole, other, tolerance)
        || pointInRing(ringCentroid(hole), other)
        || pointInRing(ringCentroid(other), hole);
      if (overlaps) {
        throw new GeometryError(
          `hole ${index} overlaps or is nested with hole ${otherIndex}`,
          "HOLE_OVERLAP",
        );
      }
    }
  }
}

function assertFiniteNumber(value: number, label: string): void {
  if (!Number.isFinite(value)) {
    throw new GeometryError(`${label} must be finite`, "INVALID_CLOSED_SHAPE");
  }
}

function getHoles(obj: any, label: string): any[] {
  if (obj.holes === undefined) return [];
  if (!Array.isArray(obj.holes)) {
    throw new GeometryError(`${label}.holes must be an array`, "INVALID_CLOSED_SHAPE");
  }
  return obj.holes;
}

export function normalizeClosedShape(
  obj: ResolvedObject,
  allObjects?: Record<string, ResolvedObject>,
  options: ClosedShapeNormalizationOptions = {},
): PolyWithHoles {
  const curveTolerance = options.curveTolerance ?? BOOLEAN_MAX_CURVE_DEVIATION_MM;
  if (!Number.isFinite(curveTolerance) || curveTolerance <= 0) {
    throw new GeometryError("Boolean curve tolerance must be positive and finite", "INVALID_CLOSED_SHAPE");
  }
  if (!obj || typeof obj !== "object" || typeof (obj as any).type !== "string") {
    throw new GeometryError("closed shape must be an object with a type", "INVALID_CLOSED_SHAPE");
  }
  const transformScale = maximumTransformScale(obj.transform);
  const localCurveTolerance = curveTolerance / Math.max(transformScale, Number.MIN_VALUE);
  // Existing callers without an explicit Boolean tolerance retain their
  // historical sampling. Boolean callers supply the physical deviation bound.
  const adaptive = options.curveTolerance !== undefined;
  const sampleShape = (shape: unknown) => adaptive
    ? sampleBooleanPathLikeObject(shape, localCurveTolerance)
    : samplePathLikeObject(shape);
  if (obj.type === "rect") {
    assertFiniteNumber(obj.x, "rect.x");
    assertFiniteNumber(obj.y, "rect.y");
    assertFiniteNumber(obj.width, "rect.width");
    assertFiniteNumber(obj.height, "rect.height");
    if (obj.width <= GEOMETRY_TOLERANCES.intersection || obj.height <= GEOMETRY_TOLERANCES.intersection) {
      throw new GeometryError("rect width and height must be positive", "INVALID_CLOSED_SHAPE");
    }
    const outer = cleanPoints([
      { x: obj.x, y: obj.y },
      { x: obj.x + obj.width, y: obj.y },
      { x: obj.x + obj.width, y: obj.y + obj.height },
      { x: obj.x, y: obj.y + obj.height },
    ]);
    const holes = getHoles(obj, "rect").map((h: any) => cleanPoints(sampleShape(h), "rect hole"));
    return applyResolvedTransform(normalizePolyWithHoles(outer, holes), obj);
  }
  
  if (obj.type === "circle") {
    assertFiniteNumber(obj.cx, "circle.cx");
    assertFiniteNumber(obj.cy, "circle.cy");
    assertFiniteNumber(obj.radius, "circle.radius");
    if (obj.radius <= GEOMETRY_TOLERANCES.intersection) {
      throw new GeometryError("circle radius must be positive", "INVALID_CLOSED_SHAPE");
    }
    const outer = [];
    const segments = adaptive ? fullEllipseSteps(obj.radius, localCurveTolerance) : 64;
    if (segments > MAX_BOOLEAN_CURVE_POINTS) {
      throw new GeometryError("curve approximation exceeds the Boolean point limit", "INVALID_CLOSED_SHAPE");
    }
    for (let i = 0; i < segments; i++) {
      const unit = ellipseUnitPoint(i, segments);
      outer.push({
        x: obj.cx + obj.radius * unit.x,
        y: obj.cy + obj.radius * unit.y,
      });
    }
    const holes = getHoles(obj, "circle").map((h: any) => cleanPoints(sampleShape(h), "circle hole"));
    return applyResolvedTransform(normalizePolyWithHoles(outer, holes), obj);
  }

  if (obj.type === "ellipse") {
    assertFiniteNumber(obj.cx, "ellipse.cx");
    assertFiniteNumber(obj.cy, "ellipse.cy");
    assertFiniteNumber(obj.rx, "ellipse.rx");
    assertFiniteNumber(obj.ry, "ellipse.ry");
    const rotation = obj.rotation ?? 0;
    assertFiniteNumber(rotation, "ellipse.rotation");
    if (obj.rx <= GEOMETRY_TOLERANCES.intersection || obj.ry <= GEOMETRY_TOLERANCES.intersection) {
      throw new GeometryError("ellipse radii must be positive", "INVALID_CLOSED_SHAPE");
    }
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    const outer = [];
    const segments = adaptive ? fullEllipseSteps(Math.max(obj.rx, obj.ry), localCurveTolerance) : 64;
    if (segments > MAX_BOOLEAN_CURVE_POINTS) {
      throw new GeometryError("curve approximation exceeds the Boolean point limit", "INVALID_CLOSED_SHAPE");
    }
    for (let i = 0; i < segments; i++) {
      const unit = ellipseUnitPoint(i, segments);
      const localX = obj.rx * unit.x;
      const localY = obj.ry * unit.y;
      outer.push({
        x: obj.cx + localX * cos - localY * sin,
        y: obj.cy + localX * sin + localY * cos,
      });
    }
    const holes = getHoles(obj, "ellipse").map((h: any) => cleanPoints(sampleShape(h), "ellipse hole"));
    return applyResolvedTransform(normalizePolyWithHoles(outer, holes), obj);
  }
  
  if (obj.type === "polygon") {
    const outer = cleanPoints(sampleShape(obj), "polygon outer ring");
    const holes = getHoles(obj, "polygon").map((h: any) => cleanPoints(sampleShape(h), "polygon hole"));
    return applyResolvedTransform(normalizePolyWithHoles(outer, holes), obj);
  }
  
  if (obj.type === "path") {
    const outer = cleanPoints(sampleShape(obj), "path outer ring");
    const holes = getHoles(obj, "path").map((h: any) => cleanPoints(sampleShape(h), "path hole"));
    return applyResolvedTransform(normalizePolyWithHoles(outer, holes), obj);
  }
  
  if (obj.type === "boolean") {
    const outer = cleanPoints(sampleShape(obj), "boolean outer ring");
    const holes = getHoles(obj, "boolean").map((h: any) => cleanPoints(sampleShape(h), "boolean hole"));
    return applyResolvedTransform(normalizePolyWithHoles(outer, holes), obj);
  }

  if (obj.type === "clone") {
    const target = allObjects ? allObjects[obj.of] : undefined;
    if (!target) {
      throw new GeometryError(
        `cannot normalize clone without its target resolved object: ${obj.of}`,
        "MISSING_CLONE_TARGET"
      );
    }
    const cloneScale = maximumTransformScale(obj.transform);
    const targetNormalized = normalizeClosedShape(target, allObjects, {
      curveTolerance: adaptive ? curveTolerance / cloneScale : undefined,
    });
    const transform = obj.transform;
    if (transform && transform.length > 0) {
      const applyT = (pt: { x: number, y: number }) => applyTransformPipeline(pt, transform);
      const outer = targetNormalized.outer.map(applyT);
      const holes = targetNormalized.holes
        ? targetNormalized.holes.map(h => h.map(applyT))
        : undefined;
      return normalizePolyWithHoles(outer, holes ?? []);
    }
    return targetNormalized;
  }
  
  throw new GeometryError(
    `unsupported closed shape type: ${obj.type}`,
    "INVALID_CLOSED_SHAPE"
  );
}

export function polyToSegments(poly: Polygon2D): PathResolvedSegment[] {
  const segments: PathResolvedSegment[] = [];
  for (let i = 0; i < poly.length; i++) {
    const p1 = poly[i];
    const p2 = poly[(i + 1) % poly.length];
    segments.push({
      type: "line",
      x1: p1.x,
      y1: p1.y,
      x2: p2.x,
      y2: p2.y,
    });
  }
  return segments;
}
