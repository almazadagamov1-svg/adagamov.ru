import {namedWaterwayLines} from "./river_vector_tile.js";

const overpassUrl = "https://maps.mail.ru/osm/tools/overpass/api/interpreter";
const radiusMeters = 150;
const gvrCodePattern = /^\d{20,23}$/;
const waterwayTypes = new Set(["river","stream","canal"]);

function nameFromTags(tags) {
  return String(tags?.["name:ru"] || tags?.name || "").trim();
}

function gvrCodeFromTags(tags) {
  const code = String(tags?.["gvr:code"] || "").trim();
  return gvrCodePattern.test(code) ? code : null;
}

function distanceToLine(point, geometry) {
  const metersPerDegree = 111195;
  const longitudeScale = Math.cos(point.latitude * Math.PI / 180);
  const offsets = geometry.map(node => [
    ((node.lon - point.longitude + 540) % 360 - 180) * longitudeScale * metersPerDegree,
    (node.lat - point.latitude) * metersPerDegree,
  ]);
  let nearest = Infinity;
  for (let i=1;i<offsets.length;i++) {
    const [x,y] = offsets[i-1];
    const dx = offsets[i][0] - x;
    const dy = offsets[i][1] - y;
    const squaredLength = dx * dx + dy * dy;
    const alongSegment = squaredLength ? Math.max(0,Math.min(1,-(x * dx + y * dy) / squaredLength)) : 0;
    nearest = Math.min(nearest,Math.hypot(x + alongSegment * dx,y + alongSegment * dy));
  }
  return nearest;
}

function candidatesFromWays(point, elements) {
  const results = [];
  for (const element of elements) {
    const kind = element.tags?.waterway;
    if (element.type !== "way" || !waterwayTypes.has(kind) || !Array.isArray(element.geometry)) continue;
    const name = nameFromTags(element.tags);
    const code = gvrCodeFromTags(element.tags);
    if (!name && !code) continue;
    const distanceMeters = distanceToLine(point,element.geometry);
    if (!Number.isFinite(distanceMeters) || distanceMeters > radiusMeters) continue;
    results.push({
      name:name || "Водоток без названия",code,distanceMeters,kind,id:element.id,
      source:"OpenStreetMap",sourceUrl:`https://www.openstreetmap.org/way/${element.id}`,
    });
  }
  return deduplicate(results);
}

function deduplicate(results) {
  const nameKey = candidate => `${candidate.kind}:${candidate.name.toLowerCase().replaceAll("ё","е")}`;
  const codedNames = new Set(results.filter(candidate => candidate.code).map(nameKey));
  const candidates = new Map();
  for (const candidate of results.sort((a,b) => a.distanceMeters - b.distanceMeters)) {
    const key = candidate.code || nameKey(candidate);
    if ((!candidate.code && codedNames.has(key)) || candidates.has(key)) continue;
    candidates.set(key,candidate);
  }
  return [...candidates.values()].slice(0,5);
}

function candidatesFromTiles(point, lines) {
  const {latitude,longitude} = point;
  const sourceUrl = `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=16/${latitude}/${longitude}`;
  return deduplicate(lines.map(line => ({name:line.name,kind:line.kind,code:null,id:null,
    distanceMeters:distanceToLine(point,line.geometry),source:"OpenStreetMap",sourceUrl}))
    .filter(candidate => Number.isFinite(candidate.distanceMeters) && candidate.distanceMeters <= radiusMeters));
}

export async function nearbyRivers(point, {signal} = {}) {
  const {latitude,longitude} = point;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    throw new Error("Проверьте координаты WGS‑84");
  }
  try {
    const fromTiles = candidatesFromTiles(point,await namedWaterwayLines(point,radiusMeters,signal));
    if (fromTiles.length) return fromTiles;
  } catch {
    signal?.throwIfAborted();
  }
  const search = `[out:json][timeout:8];way(around:${radiusMeters},${latitude},${longitude})[waterway~"^(river|stream|canal)$"];out geom;`;
  const timeout = AbortSignal.timeout(20000);
  const url = `${overpassUrl}?${new URLSearchParams({data:search})}`;
  const response = await fetch(url,{signal:signal ? AbortSignal.any([signal,timeout]) : timeout});
  if (!response.ok) throw new Error(`OpenStreetMap: HTTP ${response.status}`);
  const data = await response.json();
  if (!Array.isArray(data.elements) || data.remark) throw new Error("Не получены данные о водотоках OpenStreetMap");
  return candidatesFromWays(point,data.elements);
}
