const dataUrl = new URL("./inland_shapes.json?v=1",import.meta.url);
const metersPerDegree = 111195;
// Natural Earth shorelines are generalized. Leave a margin for bank-side points.
const shorelineMarginMeters = 100;
let cachedShapes;

async function loadShapes(signal) {
  if (cachedShapes) return cachedShapes;
  const timeout = AbortSignal.timeout(8000);
  const response = await fetch(dataUrl,{signal:signal ? AbortSignal.any([signal,timeout]) : timeout});
  if (!response.ok) throw new Error(`Карта Natural Earth: HTTP ${response.status}`);
  const data = await response.json();
  if (data.schema !== 1 || !Number.isFinite(data.scale) || data.scale <= 0 || !Array.isArray(data.shapes)) {
    throw new Error("Не получены контуры Natural Earth");
  }
  cachedShapes = data;
  return data;
}

function ringPosition(ring, point) {
  let x = ring[0];
  let y = ring[1];
  let inside = false;
  for (let index=2;index<ring.length;index+=2) {
    const nextX = x + ring[index];
    const nextY = y + ring[index + 1];
    if ((y > point.y) !== (nextY > point.y) &&
        point.x < x + (nextX - x) * (point.y - y) / (nextY - y)) inside = !inside;

    const offsetX = (x - point.x) * point.longitudeScale;
    const offsetY = y - point.y;
    const dx = (nextX - x) * point.longitudeScale;
    const dy = nextY - y;
    const length = dx * dx + dy * dy;
    const fraction = length ? Math.max(0,Math.min(1,-(offsetX * dx + offsetY * dy) / length)) : 0;
    const closestX = offsetX + fraction * dx;
    const closestY = offsetY + fraction * dy;
    if (closestX * closestX + closestY * closestY <= point.marginSquared) return "shore";

    x = nextX;
    y = nextY;
  }
  return inside ? "inside" : "outside";
}

function polygonContains(polygon, point) {
  const [[west,south,east,north],outer,...holes] = polygon;
  if (point.x < west || point.x > east || point.y < south || point.y > north) return false;
  return ringPosition(outer,point) === "inside" && holes.every(ring => ringPosition(ring,point) === "outside");
}

export async function localInlandAt(point,{signal} = {}) {
  signal?.throwIfAborted();
  if (!Number.isFinite(point.latitude) || !Number.isFinite(point.longitude) ||
      Math.abs(point.latitude) > 90 || Math.abs(point.longitude) > 180) return [];

  const data = await loadShapes(signal);
  signal?.throwIfAborted();
  const margin = shorelineMarginMeters * data.scale / metersPerDegree;
  const position = {
    x:point.longitude * data.scale,y:point.latitude * data.scale,
    longitudeScale:Math.cos(point.latitude * Math.PI / 180),marginSquared:margin * margin,
  };
  const found = new Map();
  for (const [name,typeId,polygons] of data.shapes) {
    if (!polygons.some(polygon => polygonContains(polygon,position))) continue;
    found.set(`${typeId}:${name}`,{name,label:name,typeId,type:typeId === 2 ? "Водохранилище" : "Озеро",
      source:"Natural Earth",sourceUrl:data.sourceUrl});
  }
  return [...found.values()];
}
