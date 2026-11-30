/**
 * routing.js - Decides which delivery goes 1st, 2nd, 3rd... for a driver.
 *
 * Built-in planner (always on, no API key, works offline):
 *   1. Nearest-neighbour: start at the restaurant, always go to the closest
 *      unvisited stop next.
 *   2. 2-opt clean-up: repeatedly reverse any section of the route that makes
 *      it shorter, until no improvement is left.
 *
 * Optional AI review: if OPENAI_API_KEY is set, the stops (and the planner's
 * order) are sent to the model, which may propose a better order (e.g. using
 * the customers' location notes). Its answer is only used if it is a valid
 * ordering of exactly the same stops AND is not more than 10% longer than the
 * planner's route. Otherwise the planner's order is kept. Any API error falls
 * back to the planner silently.
 */
const config = require('./config');
const { distanceM } = require('./geo');

/** Total route length in metres: start -> stops in order. */
function routeLength(start, stops) {
  let d = 0;
  let prev = start;
  for (const s of stops) {
    d += distanceM(prev, s);
    prev = s;
  }
  return d;
}

/** Nearest-neighbour + 2-opt. `stops` = [{id, lat, lng, ...}]. Returns a new ordered array. */
function planRoute(start, stops) {
  const left = [...stops];
  const route = [];
  let here = start;
  while (left.length) {
    let best = 0;
    for (let i = 1; i < left.length; i++) if (distanceM(here, left[i]) < distanceM(here, left[best])) best = i;
    here = left.splice(best, 1)[0];
    route.push(here);
  }
  // 2-opt improvement (routes are small, so O(n^3) is fine).
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 0; i < route.length - 1; i++) {
      for (let k = i + 1; k < route.length; k++) {
        const candidate = [...route.slice(0, i), ...route.slice(i, k + 1).reverse(), ...route.slice(k + 1)];
        if (routeLength(start, candidate) + 0.5 < routeLength(start, route)) {
          route.splice(0, route.length, ...candidate);
          improved = true;
        }
      }
    }
  }
  return route;
}

/** Ask the AI model to review the order. Returns an ordered array or null. */
async function aiReview(start, planned) {
  if (!config.openaiApiKey || planned.length < 3) return null;
  const payload = {
    start: { lat: start.lat, lng: start.lng, label: 'restaurant pickup' },
    stops: planned.map((s) => ({ id: s.id, lat: s.lat, lng: s.lng, campsite: s.campsite || '', note: s.location_note || '' })),
    planner_order: planned.map((s) => s.id),
  };
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.openaiApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: config.openaiModel,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'You plan food delivery routes at a festival campground. Food should arrive hot, so minimise total travel and avoid backtracking. Reply with JSON {"order":[stop ids in delivery order],"reason":"one short sentence"}.' },
          { role: 'user', content: JSON.stringify(payload) },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const out = JSON.parse(data.choices[0].message.content);
    const byId = new Map(planned.map((s) => [s.id, s]));
    const ids = (out.order || []).map(Number);
    if (ids.length !== planned.length || new Set(ids).size !== ids.length || !ids.every((id) => byId.has(id))) return null;
    const route = ids.map((id) => byId.get(id));
    if (routeLength(start, route) > routeLength(start, planned) * 1.1) return null; // sanity check
    return { route, reason: String(out.reason || '').slice(0, 300) };
  } catch {
    return null;
  }
}

/**
 * Order one driver's stops. Returns { route, notes } where notes explains how
 * the order was chosen (shown on the admin page).
 */
async function orderStops(start, stops) {
  const planned = planRoute(start, stops);
  const km = (r) => (routeLength(start, r) / 1000).toFixed(2);
  const ai = await aiReview(start, planned);
  if (ai) return { route: ai.route, notes: `AI-reviewed route, ${km(ai.route)} km. ${ai.reason}` };
  return { route: planned, notes: `Planner route (nearest stop first + 2-opt), ${km(planned)} km.` };
}

module.exports = { planRoute, orderStops, routeLength };
