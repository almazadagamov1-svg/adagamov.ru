import {Protobuf,VectorTile} from "./river_vector_tile_vendor.mjs";

const zoom = 14;
const tileCount = 2 ** zoom;
const maxLatitude = 85.05112878;
const earthCircumference = 40075016.68557849;
const waterwayTypes = new Set(["river","stream","canal"]);

function tilesNearPoint(point, radiusMeters) {
  if (Math.abs(point.latitude) > maxLatitude) return [];
  const radians = point.latitude * Math.PI / 180;
  const x = (point.longitude + 180) / 360 * tileCount;
  const y = (1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2 * tileCount;
  const radius = radiusMeters * tileCount / (earthCircumference * Math.cos(radians));
  const tiles = [];
  for (let tileY=Math.max(0,Math.floor(y - radius));tileY<=Math.min(tileCount - 1,Math.floor(y + radius));tileY++) {
    for (let tileX=Math.floor(x - radius);tileX<=Math.floor(x + radius);tileX++) {
      tiles.push({x:(tileX + tileCount) % tileCount,y:tileY});
    }
  }
  return tiles;
}

async function loadTile(tile, signal) {
  const response = await fetch(`https://vector.openstreetmap.org/shortbread_v1/${zoom}/${tile.x}/${tile.y}.mvt`,{signal});
  if (response.status === 204 || response.status === 404) return [];
  if (!response.ok) throw new Error(`Векторная карта OpenStreetMap: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const vectorTile = new VectorTile(new Protobuf(bytes));
  const layer = vectorTile.layers.water_lines_labels;
  if (!layer) return [];
  const lines = [];
  for (let index=0;index<layer.length;index++) {
    const feature = layer.feature(index);
    const {name,name_ru,kind} = feature.properties;
    const label = String(name_ru || name || "").trim();
    if (feature.type !== 2 || !label || !waterwayTypes.has(kind)) continue;
    const geometry = feature.toGeoJSON(tile.x,tile.y,zoom).geometry;
    const paths = geometry.type === "MultiLineString" ? geometry.coordinates : [geometry.coordinates];
    for (const path of paths) lines.push({name:label,kind,geometry:path.map(([lon,lat]) => ({lon,lat}))});
  }
  return lines;
}

export async function namedWaterwayLines(point, radiusMeters, signal) {
  const timeout = AbortSignal.timeout(8500);
  const tileSignal = signal ? AbortSignal.any([signal,timeout]) : timeout;
  const outcomes = await Promise.allSettled(tilesNearPoint(point,radiusMeters).map(tile => loadTile(tile,tileSignal)));
  signal?.throwIfAborted();
  const lines = outcomes.flatMap(outcome => outcome.status === "fulfilled" ? outcome.value : []);
  if (lines.length) return lines;
  const failure = outcomes.find(outcome => outcome.status === "rejected");
  if (failure) throw failure.reason;
  return [];
}
