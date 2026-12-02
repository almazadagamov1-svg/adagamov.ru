const earthRadiusKm = 6371.0088;
const radians = degrees => degrees * Math.PI / 180;
const degrees = angle => angle * 180 / Math.PI;

function tilesNearPoint(point, cellDegrees, maxDistanceKm) {
  const {latitude,longitude} = point;
  const angularRadius = maxDistanceKm / earthRadiusKm;
  const latitudeRadius = degrees(angularRadius);
  const longitudeRadius = Math.abs(latitude) + latitudeRadius >= 90 ? 180 :
    degrees(Math.asin(Math.min(1,Math.sin(angularRadius) / Math.cos(radians(latitude)))));
  const minTileY = Math.floor(Math.max(-90,latitude - latitudeRadius) / cellDegrees);
  const maxTileY = Math.floor(Math.min(90,latitude + latitudeRadius) / cellDegrees);
  const minTileX = Math.floor((longitude - longitudeRadius) / cellDegrees);
  const maxTileX = Math.floor((longitude + longitudeRadius) / cellDegrees);
  const halfLongitudeTiles = 180 / cellDegrees;
  const longitudeTiles = halfLongitudeTiles * 2;
  const tileXs = new Set();
  for (let tile = minTileX; tile <= maxTileX; tile++) {
    tileXs.add((tile + halfLongitudeTiles + longitudeTiles) % longitudeTiles - halfLongitudeTiles);
  }
  return {minTileY,maxTileY,tileXs};
}

export function localityShardNames(point, index, maxDistanceKm = 12) {
  const {tileXs} = tilesNearPoint(point,index.metadata.cellDegrees,maxDistanceKm);
  return index.shards.filter(({tileX:[first,last]}) =>
    [...tileXs].some(tile => tile >= first && tile < last)).map(({file}) => file);
}

export function nearestLocality(point, dataset, maxDistanceKm = 12) {
  const {latitude,longitude} = point;
  const {cellDegrees,positionScale,sourceUrl} = dataset.metadata;
  const {minTileY,maxTileY,tileXs} = tilesNearPoint(point,cellDegrees,maxDistanceKm);

  const latitudeRad = radians(latitude);
  let nearest = null;
  let limit = Math.sin(maxDistanceKm / earthRadiusKm / 2) ** 2;
  for (let tileY = minTileY; tileY <= maxTileY; tileY++) {
    for (const tileX of tileXs) {
      for (const [offsetY,offsetX,name] of dataset.tiles[`${tileY},${tileX}`] || []) {
        const otherLatitude = radians(tileY * cellDegrees + offsetY / positionScale);
        const longitudeDifference = radians(tileX * cellDegrees + offsetX / positionScale - longitude);
        const haversine = Math.sin((otherLatitude - latitudeRad) / 2) ** 2 +
          Math.cos(latitudeRad) * Math.cos(otherLatitude) * Math.sin(longitudeDifference / 2) ** 2;
        if (haversine < limit) {
          nearest = name;
          limit = haversine;
        }
      }
    }
  }
  if (!nearest) return null;
  return {name:nearest,distanceKm:2 * earthRadiusKm * Math.asin(Math.sqrt(limit)),sourceUrl};
}
