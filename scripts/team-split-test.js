// team-split-test.js - checks the smart-split heuristic (src/teamSplit.js). Prints one line; run by smoke-test.sh.
const { splitStops, balancedSizes, cappedSizes, nnLength } = require('../src/teamSplit');
const start = { lat: 40, lng: -75 };
const out = [];
const ids = (g) => g.map((x) => x.map((s) => s.id).sort((a, b) => a - b).join('.')).join('/');

// 1. Balanced counts, with and without existing loads.
out.push('sizes ' + JSON.stringify([balancedSizes(5, [0, 0]), balancedSizes(4, [2, 0]), balancedSizes(7, [0, 0, 0]), balancedSizes(3, [0]), balancedSizes(0, [0, 0])]));

// 2. Two areas (east / west of the restaurant) handed out interleaved: each driver gets one whole area.
const stops = [];
let id = 1;
for (let i = 0; i < 5; i++) {
  stops.push({ id: id++, lat: 40 + 0.0004 * i, lng: -75 + 0.004 + 0.0003 * i }); // odd ids east
  stops.push({ id: id++, lat: 40 - 0.0004 * i, lng: -75 - 0.004 - 0.0003 * i }); // even ids west
}
out.push('areas ' + ids(splitStops(start, stops, balancedSizes(10, [0, 0]))));

// 3. Uneven count (7) -> 4 + 3, and a driver already carrying 2 stops gets fewer.
const g7 = splitStops(start, stops.slice(0, 7), balancedSizes(7, [0, 0]));
out.push('seven ' + g7.map((g) => g.length).join('/'));
const gl = splitStops(start, stops.slice(0, 6), balancedSizes(6, [2, 0]));
out.push('loaded ' + gl.map((g) => g.length).join('/'));

// 4. One driver gets everything; nothing to split; three drivers over three areas.
out.push('one ' + splitStops(start, stops, [10])[0].length + ' none ' + splitStops(start, [], [0, 0]).map((g) => g.length).join('/'));
const three = [];
[[0.01, 0], [-0.005, 0.0087], [-0.005, -0.0087]].forEach(([dy, dx], a) => { for (let i = 0; i < 3; i++) three.push({ id: 100 + a * 10 + i, lat: 40 + dy + i * 0.0003, lng: -75 + dx + i * 0.0003 }); });
out.push('three ' + ids(splitStops(start, three, balancedSizes(9, [0, 0, 0]))));

// 5. Never worse than a plain "first half / second half" split, and every stop used exactly once.
const rnd = (() => { let s = 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
let worse = 0, lost = 0;
for (let t = 0; t < 30; t++) {
  const pts = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, lat: 40 + (rnd() - 0.5) * 0.02, lng: -75 + (rnd() - 0.5) * 0.02 }));
  const g = splitStops(start, pts, [6, 6]);
  const naive = [pts.slice(0, 6), pts.slice(6)];
  if (nnLength(start, g[0]) + nnLength(start, g[1]) > nnLength(start, naive[0]) + nnLength(start, naive[1]) + 1) worse++;
  if (g.flat().length !== 12 || new Set(g.flat().map((s) => s.id)).size !== 12) lost++;
}
out.push(`random worse:${worse} lost:${lost}`);
// 6. A size smaller than the stop list (the per-driver cap) leaves leftovers unassigned.
out.push('cap ' + JSON.stringify([cappedSizes(12,[0],10), cappedSizes(20,[0,0],10), cappedSizes(8,[0,0],10)]) + ' ' + splitStops(start, stops, [4])[0].length + '/' + splitStops(start, stops, [3, 3]).flat().length);
console.log(out.join(' | '));
