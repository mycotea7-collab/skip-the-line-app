/**
 * geo.js - Location helpers: validate a lat/lng pin and measure distances.
 *
 * Every order MUST carry a delivery pin (from the phone's GPS or a pin the
 * customer dropped/dragged on the map). Campsites have no street addresses,
 * so the pin is what drivers and the route planner use.
 *
 * Optional service area: if the active event file has
 *   "location": { "lat": .., "lng": .., "radius_km": .. }
 * pins farther than radius_km from that point are rejected.
 */

/** Distance in metres between two {lat,lng} points (haversine). */
function distanceM(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Validate a location from the browser.
 * @param {object} loc  { lat, lng, accuracy_m?, source? }
 * @param {object} [area] optional { lat, lng, radius_km } service area from the event
 * @returns {{ok:true, lat, lng, accuracy_m, source} | {ok:false, reason}}
 */
function validateLocation(loc, area) {
  if (!loc || typeof loc !== 'object') return { ok: false, reason: 'Please share your location (GPS or drop a pin on the map).' };
  const lat = Number(loc.lat);
  const lng = Number(loc.lng);
  if (loc.lat === null || loc.lat === '' || loc.lng === null || loc.lng === '' ||
      !Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return { ok: false, reason: 'Your location is missing or invalid. Tap "Use my GPS location" or drop a pin.' };
  }
  if (lat === 0 && lng === 0) return { ok: false, reason: 'Your location looks wrong (0,0). Please share it again.' };
  let accuracy = loc.accuracy_m === undefined || loc.accuracy_m === null || loc.accuracy_m === '' ? null : Number(loc.accuracy_m);
  if (accuracy !== null && (!Number.isFinite(accuracy) || accuracy < 0)) accuracy = null;
  const source = loc.source === 'gps' || loc.source === 'live' ? loc.source : 'pin';
  if (area && Number.isFinite(area.lat) && Number.isFinite(area.lng) && Number.isFinite(area.radius_km)) {
    const km = distanceM({ lat, lng }, area) / 1000;
    if (km > area.radius_km) {
      return { ok: false, reason: `That pin is ${km.toFixed(1)} km from the festival - outside our ${area.radius_km} km delivery area.` };
    }
  }
  return { ok: true, lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, accuracy_m: accuracy, source };
}

module.exports = { distanceM, validateLocation };
