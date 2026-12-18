import type { Point2D } from "../types";
import type { PolyWithHoles } from "./BooleanEngine";
import { booleanTopologyDistanceLimit, GEOMETRY_TOLERANCES } from "../tolerance";
import { normalizePolyWithHoles } from "./normalizeClosedShape";

type Contact = { edge: number; t: number; point: Point2D; distance: number; vertex: boolean };
type Insertion = { t: number; point: Point2D };

// Find nearby vertices or their projections on the other contour. Sweep in x
// so large sampled curves do not require testing every pair of segments.
function contacts(points: Point2D[], ring: Point2D[]): (Contact | undefined)[] {
  const tolerance = GEOMETRY_TOLERANCES.booleanTopology;
  const margin = tolerance * 1.01;
  const edges = ring.map((a, index) => {
    const b = ring[(index + 1) % ring.length];
    return { a, b, index, minX: Math.min(a.x, b.x), maxX: Math.max(a.x, b.x) };
  }).sort((a, b) => a.minX - b.minX || a.index - b.index);
  const order = points.map((point, index) => ({ point, index }))
    .sort((a, b) => a.point.x - b.point.x || a.index - b.index);
  const result: (Contact | undefined)[] = Array(points.length);
  let active: typeof edges = [], cursor = 0;
  for (const { point: p, index } of order) {
    while (cursor < edges.length && edges[cursor].minX <= p.x + margin) active.push(edges[cursor++]);
    active = active.filter((edge) => edge.maxX >= p.x - margin);
    let best: Contact | undefined;
    for (const { a, b, index: edge } of active) {
      if (p.y < Math.min(a.y, b.y) - margin || p.y > Math.max(a.y, b.y) + margin) continue;
      const limit = booleanTopologyDistanceLimit(p, p, a, b);
      const da = Math.hypot(p.x - a.x, p.y - a.y);
      const db = Math.hypot(p.x - b.x, p.y - b.y);
      const dx = b.x - a.x, dy = b.y - a.y;
      const lengthSquared = dx * dx + dy * dy;
      const t = da <= limit || db <= limit ? (da <= db ? 0 : 1)
        : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (lengthSquared || 1)));
      const point = t === 0 ? a : t === 1 ? b : { x: a.x + t * dx, y: a.y + t * dy };
      const distance = Math.hypot(p.x - point.x, p.y - point.y);
      const vertex = t === 0 || t === 1;
      if (distance <= limit && (!best || (vertex && !best.vertex) ||
          (vertex === best.vertex && (distance < best.distance ||
            (distance === best.distance && edge < best.edge))))) {
        best = { edge, t, point, distance, vertex };
      }
    }
    result[index] = best;
  }
  return result;
}

function withInsertions(ring: Point2D[], insertions: Insertion[][]): Point2D[] {
  return ring.flatMap((point, index) => [
    point, ...insertions[index].sort((a, b) => a.t - b.t).map((item) => item.point),
  ]);
}

function snapRings(reference: Point2D[], other: Point2D[]): [Point2D[], Point2D[]] {
  const otherContacts = contacts(other, reference);
  const referenceContacts = contacts(reference, other);
  if (!otherContacts.some(Boolean) && !referenceContacts.some(Boolean)) return [reference, other];
  const referenceInsertions: Insertion[][] = reference.map(() => []);
  const otherInsertions: Insertion[][] = other.map(() => []);
  let movedAny = false;
  const moved = other.map((point, index) => {
    const contact = otherContacts[index];
    if (!contact) return point;
    if (!contact.vertex) referenceInsertions[contact.edge].push({ t: contact.t, point: contact.point });
    if (point.x !== contact.point.x || point.y !== contact.point.y) movedAny = true;
    return contact.point;
  });
  referenceContacts.forEach((contact, index) => {
    if (contact && !contact.vertex) {
      otherInsertions[contact.edge].push({ t: contact.t, point: reference[index] });
    }
  });
  return [
    referenceInsertions.some((items) => items.length) ? withInsertions(reference, referenceInsertions) : reference,
    movedAny || otherInsertions.some((items) => items.length) ? withInsertions(moved, otherInsertions) : other,
  ];
}

function compareExact(left: PolyWithHoles, right: PolyWithHoles): number {
  const a = [left.outer, ...(left.holes ?? [])], b = [right.outer, ...(right.holes ?? [])];
  for (let r = 0; r < Math.min(a.length, b.length); r++) {
    for (let i = 0; i < Math.min(a[r].length, b[r].length); i++) {
      const order = a[r][i].x - b[r][i].x || a[r][i].y - b[r][i].y;
      if (order) return order;
    }
    if (a[r].length !== b[r].length) return a[r].length - b[r].length;
  }
  return a.length - b.length;
}

/** Align contours within the topology tolerance before clipping. The
 * reference order is geometric so operand permutations share the same contacts.
 */
export function snapBooleanOperands(shapes: PolyWithHoles[]): PolyWithHoles[] {
  const result = shapes.map((shape) => [shape.outer, ...(shape.holes ?? [])]);
  const order = shapes.map((shape, index) => ({ shape, index })).sort((a, b) => compareExact(a.shape, b.shape));
  const changed = new Set<number>();
  for (let i = 0; i < order.length; i++) {
    for (let j = i + 1; j < order.length; j++) {
      const a = order[i].index, b = order[j].index;
      for (let r = 0; r < result[a].length; r++) {
        for (let s = 0; s < result[b].length; s++) {
          const [left, right] = snapRings(result[a][r], result[b][s]);
          if (left !== result[a][r]) changed.add(a);
          if (right !== result[b][s]) changed.add(b);
          result[a][r] = left;
          result[b][s] = right;
        }
      }
    }
  }
  return result.map((rings, index) => changed.has(index)
    ? normalizePolyWithHoles(rings[0], rings.slice(1))
    : shapes[index]);
}
