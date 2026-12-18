/**
 * Low-level numeric policy for the geometry package.
 *
 * These values bound implementation comparisons and cleanup. They are not a
 * universal DSL epsilon and do not establish cross-runtime serialization
 * precision.
 */
export const GEOMETRY_TOLERANCES = Object.freeze({
  intersection: 1e-9,
  pathCleanup: 1e-7,
  splitDefault: 1e-6,
  splitEndpoint: 1e-9,
  modifier: 1e-9,
  booleanTopology: 1e-7,
} as const);

/** Allow for coordinate roundoff when comparing a distance to the topology limit. */
export function booleanTopologyDistanceLimit(
  a: { x: number; y: number }, b: { x: number; y: number },
  c: { x: number; y: number }, d: { x: number; y: number },
  tolerance: number = GEOMETRY_TOLERANCES.booleanTopology,
): number {
  const magnitude = Math.max(1, Math.abs(a.x), Math.abs(a.y), Math.abs(b.x), Math.abs(b.y),
    Math.abs(c.x), Math.abs(c.y), Math.abs(d.x), Math.abs(d.y));
  return tolerance + Math.min(2 * Number.EPSILON * magnitude, tolerance * 0.01);
}
