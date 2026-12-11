const degree = "[+-]?(?:\\d{1,3}(?:[.,]\\d{1,12})?)";
const separated = new RegExp("^\\s*(" + degree + ")\\s*(?:;|\\s+)\\s*(" + degree + ")\\s*$");
const commaSeparated = /^\s*([+-]?\d{1,3}(?:\.\d{1,12})?)\s*,\s*([+-]?\d{1,3}(?:\.\d{1,12})?)\s*$/;
const zoneEdgeMargin = 0.02;
const regionalEdgeMargin = 0.025;
const districtEdgeMargin = 0.0005;
// Degree-equivalent distance on the simplified administrative layer, about 1 km.
const municipalEdgeMargin = 0.009;

export function parseCoordinates(text) {
  const match = text.trim().match(separated) || text.trim().match(commaSeparated);
  if (!match) throw new Error("Введите одну пару координат, например 52.502540, 39.913145.");
  const latitude = Number(match[1].replace(",","."));
  const longitude = Number(match[2].replace(",","."));
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    throw new Error("Проверьте порядок и диапазон чисел: сначала широта от −90 до 90, затем долгота от −180 до 180.");
  }
  return {latitude,longitude,clipboard:match[1].replace(",",".") + " " + match[2].replace(",",".")};
}

function inRing(x,y,ring) {
  let inside = false;
  for (let i=0,j=ring.length-1;i<ring.length;j=i++) {
    const [xi,yi] = ring[i];
    const [xj,yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj-xi)*(y-yi)/(yj-yi)+xi) inside = !inside;
  }
  return inside;
}

function inPolygon(longitude,latitude,polygon) {
  return polygon.length > 0 && inRing(longitude,latitude,polygon[0]) &&
    !polygon.slice(1).some(ring => inRing(longitude,latitude,ring));
}

export function withinBounds(point, bbox) {
  const {longitude,latitude} = point;
  return longitude >= bbox[0] && longitude <= bbox[2] && latitude >= bbox[1] && latitude <= bbox[3];
}

function matchingFeatures(point, features) {
  const {longitude,latitude} = point;
  return features.filter(feature => {
    const {type,coordinates} = feature.geometry;
    if (feature.bbox && !withinBounds(point,feature.bbox)) return false;
    if (type === "Polygon") return inPolygon(longitude,latitude,coordinates);
    return type === "MultiPolygon" && coordinates.some(part => inPolygon(longitude,latitude,part));
  });
}

export function findRegions(point, features) {
  return matchingFeatures(point,features).map(feature => feature.properties);
}

function nearAdministrativeEdge(point, feature, margin) {
  const {type,coordinates} = feature.geometry;
  const polygons = type === "Polygon" ? [coordinates] : coordinates;
  const longitudeScale = Math.cos(point.latitude * Math.PI / 180);
  return polygons.some(polygon => polygon.some(ring => {
    for (let i=1;i<ring.length;i++) {
      const ax = (ring[i-1][0] - point.longitude) * longitudeScale;
      const ay = ring[i-1][1] - point.latitude;
      const bx = (ring[i][0] - point.longitude) * longitudeScale;
      const by = ring[i][1] - point.latitude;
      const dx = bx - ax;
      const dy = by - ay;
      const length = dx * dx + dy * dy;
      const t = length ? Math.max(0,Math.min(1,-(ax * dx + ay * dy)/length)) : 0;
      if (Math.hypot(ax+t*dx,ay+t*dy) <= margin) return true;
    }
    return false;
  }));
}

function matchDistrict(point, districts, registry) {
  const matches = matchingFeatures(point,districts.features);
  if (matches.length !== 1 || nearAdministrativeEdge(point,matches[0],districtEdgeMargin)) return null;
  const region = matches[0].properties;
  const entry = registry.regions[region.code];
  const zone = entry?.zones.find(item => item.number === entry.districtZones?.[region.district] &&
    item.status !== "no_listed_districts");
  if (!zone || entry.projectionChoiceNeedsEvidence || entry.excludedDistricts?.includes(region.district)) return null;
  const source = districts.metadata?.sources?.find(item => item.district === region.district);
  return {
    state:"matched",region,zoneOptions:[zone.title],sources:entry.sources || [],
    districtSource: region.sourceUrl || source?.sourceUrl || districts.metadata?.sourceUrl
  };
}

function matchMunicipality(point, municipalities, registry, regionalMatches) {
  const matches = matchingFeatures(point,municipalities.features);
  if (!matches.length) return null;
  const nearEdge = matches.length > 1 || nearAdministrativeEdge(point,matches[0],municipalEdgeMargin);
  if (nearEdge && (regionalMatches.length !== 1 ||
      nearAdministrativeEdge(point,regionalMatches[0],regionalEdgeMargin))) return null;
  const region = nearEdge ? regionalMatches[0].properties : matches[0].properties;
  const entry = registry.regions[region.code];
  if (!entry?.zones?.length) return {state:"missing-rules",region,zoneOptions:[]};
  const zones = entry.zones.filter(item => item.status !== "no_listed_districts");
  const zoneFor = ({properties: {code,district}}) => {
    if (code !== region.code || entry.projectionChoiceNeedsEvidence || entry.excludedDistricts?.includes(district)) return;
    const number = entry.districtZones?.[district] ?? entry.allDistrictsZone;
    return zones.find(item => item.number === number);
  };
  const zone = zoneFor(matches[0]);
  if (nearEdge) {
    const nearby = municipalities.features.filter(feature =>
      matches.includes(feature) || nearAdministrativeEdge(point,feature,municipalEdgeMargin));
    if (nearby.length < 2 || !zone || nearby.some(feature => zoneFor(feature) !== zone)) return null;
  }
  return {
    state:zone ? "matched" : "missing-zone",region,
    zoneOptions:zone ? [zone.title] : zones.map(item => item.title),sources:entry.sources || [],
    districtSource:municipalities.metadata?.sourceUrl,
    districtAttribution:"Справочные границы районов · © OpenStreetMap"
  };
}

export function resolveMsk(point, boundaries, registry, districts = {features:[]}, municipalities = {features:[]}) {
  const district = matchDistrict(point,districts,registry);
  if (district) return district;
  const candidates = matchingFeatures(point,boundaries.features);
  if (!candidates.some(feature => feature.properties.reviewRequired)) {
    const municipality = matchMunicipality(point,municipalities,registry,candidates);
    if (municipality) return municipality;
  }
  if (candidates.length !== 1) {
    return {state:candidates.length ? "near-region-edge" : "missing-region",zoneOptions:[]};
  }
  const region = candidates[0].properties;
  if (nearAdministrativeEdge(point,candidates[0],regionalEdgeMargin)) {
    return {state:"near-region-edge",region,zoneOptions:[]};
  }
  const entry = registry.regions[region.code];
  if (!entry?.zones?.length || region.reviewRequired) {
    return {state:"missing-rules",region,zoneOptions:[]};
  }
  const zones = entry.zones.filter(item => item.status !== "no_listed_districts");
  const actual = zones.find(item => item.number === entry.allDistrictsZone);
  const sources = entry.sources || [];
  if (actual && !entry.projectionChoiceNeedsEvidence) {
    return {state:"matched",region,zoneOptions:[actual.title],sources};
  }
  if (entry.allowLongitudeSuggestion === false || entry.projectionChoiceNeedsEvidence) {
    return {state:"missing-zone",region,zoneOptions:zones.map(item => item.title),sources};
  }
  const nearby = zones.filter(({nominalLongitude}) => nominalLongitude?.length === 2 &&
    point.longitude >= nominalLongitude[0] - zoneEdgeMargin && point.longitude <= nominalLongitude[1] + zoneEdgeMargin);
  if (nearby.length === 1) {
    return {state:"estimated",region,zoneOptions:[nearby[0].title],sources};
  }
  return {state:"missing-zone",region,zoneOptions:(nearby.length ? nearby : zones).map(item => item.title),sources};
}
