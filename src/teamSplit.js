/**
 * teamSplit.js - "Smart / auto routing": split one restaurant's batch of delivery
 * stops between its team of drivers so each driver gets ONE compact area and a
 * sensible route. No API or paid AI - a plain geometric heuristic that works offline.
 *
 *   1. balancedSizes(): how many stops each driver takes. Every stop goes to whoever
 *      currently has the fewest, counting deliveries they already carry, so counts
 *      stay within 1 of each other.
 *   2. splitStops(): sort the stops by compass direction around the restaurant (a
 *      "sweep"), then try every starting point around that circle and cut it into
 *      consecutive groups of the wanted sizes. Keep the cut with the shortest total
 *      driving distance (nearest-stop-first route for each group).
 *   3. A few swap passes: exchange a pair of stops between two drivers whenever that
 *      shortens the total, keeping the counts the same.
 *
 * The caller then orders each driver's stops with routing.orderStops()
 * (nearest-first + 2-opt, optional AI review).
 */
const { distanceM } = require('./geo');

/** Length of a nearest-stop-first route from `start` through `stops` (metres). */
function nnLength(start, stops) {
  const left = [...stops];
  let here = start;
  let total = 0;
  while (left.length) {
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < left.length; i++) {
      const d = distanceM(here, left[i]);
      if (d < bestD) { bestD = d; best = i; }
    }
    total += bestD;
    here = left.splice(best, 1)[0];
  }
  return total;
}
const totalLength = (start, groups) => groups.reduce((n, g) => n + nnLength(start, g), 0);

/**
 * How many of `count` new stops each driver takes, given what they already carry.
 * loads = [2, 0] and count = 4 -> [1, 3] (each ends with 3).
 */
function balancedSizes(count, loads) {
  const total = loads.map((n) => n || 0);
  const sizes = loads.map(() => 0);
  for (let i = 0; i < count; i++) {
    let best = 0;
    for (let k = 1; k < total.length; k++) if (total[k] < total[best]) best = k;
    total[best] += 1;
    sizes[best] += 1;
  }
  return sizes;
}

/** Like balancedSizes, but no driver is given more than `cap - currentLoad`. */
function cappedSizes(count, loads, cap) {
  const sizes = balancedSizes(count, loads);
  return sizes.map((n, i) => Math.min(n, Math.max(0, cap - (loads[i] || 0))));
}

/** Compass angle of a stop as seen from the start (flattened for latitude). */
function angle(start, s) {
  const dx = (s.lng - start.lng) * Math.cos((start.lat * Math.PI) / 180);
  return Math.atan2(s.lat - start.lat, dx);
}

/**
 * Split `stops` ([{id, lat, lng}]) into groups of the given sizes. If the sizes
 * sum to less than stops.length, leftover stops are left out (unassigned). Returns
 * an array of arrays, one per size, same order as `sizes`.
 */
function splitStops(start, stops, sizes) {
  const n = stops.length;
  if (!n) return sizes.map(() => []);
  if (sizes.length <= 1) return [stops.slice(0, sizes[0] != null ? sizes[0] : n)];
  const sorted = [...stops].sort((a, b) => angle(start, a) - angle(start, b) || distanceM(start, a) - distanceM(start, b) || a.id - b.id);

  const cut = (list) => {
    const groups = [];
    let at = 0;
    for (const s of sizes) { groups.push(list.slice(at, at + s)); at += s; }
    return groups;
  };

  // Best rotation of the circular sweep.
  let best = null;
  let bestCost = Infinity;
  for (let r = 0; r < n; r++) {
    const groups = cut([...sorted.slice(r), ...sorted.slice(0, r)]);
    const cost = totalLength(start, groups);
    if (cost < bestCost - 1e-6) { bestCost = cost; best = groups; }
  }

  // Swap clean-up between groups (counts stay the same).
  for (let pass = 0; pass < 3; pass++) {
    let improved = false;
    for (let a = 0; a < best.length; a++) {
      for (let b = a + 1; b < best.length; b++) {
        for (let i = 0; i < best[a].length; i++) {
          for (let j = 0; j < best[b].length; j++) {
            const before = nnLength(start, best[a]) + nnLength(start, best[b]);
            const x = best[a][i]; const y = best[b][j];
            best[a][i] = y; best[b][j] = x;
            if (nnLength(start, best[a]) + nnLength(start, best[b]) + 1 < before) improved = true;
            else { best[a][i] = x; best[b][j] = y; }
          }
        }
      }
    }
    if (!improved) break;
  }
  return best;
}

module.exports = { splitStops, balancedSizes, cappedSizes, nnLength };
