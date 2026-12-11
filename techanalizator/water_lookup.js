import {findRegions} from "./argo_msk.js?v=3";
import {nearbyRivers} from "./river_lookup.js?v=2";
import {findMarineName} from "./marine_names.js?v=1";
import {findInlandName} from "./inland_names.js?v=1";
import {localInlandAt} from "./inland_shapes.js?v=1";

const hydroLayer = "https://services5.arcgis.com/caWDr9qv9f34KIAZ/arcgis/rest/services/HydroLAKES_Polygons/FeatureServer/0";
const worldWaterLayer = "https://services2.arcgis.com/IsDCghZ73NgoYoz5/ArcGIS/rest/services/World_Water_Bodies_World/FeatureServer/0";
const catalog = "https://gvr-water.ru";
const nearbyRadiusMeters = 1500;
const codePattern = /^\d{20,23}$/;
const wmaPattern = /^\d{2}\.\d{2}\.\d{2}\.\d{3}$/;
const hydroTypes = {1:"Озеро",2:"Водохранилище",3:"Озеро с регулированием стока"};
const russianLetters = Object.fromEntries([..."абвгдежзийклмнопрстуфхцчшщъыьэюя"].map((letter,index) => [letter,
  ["a","b","v","g","d","e","zh","z","i","y","k","l","m","n","o","p","r","s","t","u","f","kh","ts","ch","sh","shch","","y","","e","yu","ya"][index],
]));
const hydroTerms = new Set(["вдхр","водохранилище","река","р","оз","озеро","lake","river","reservoir","ozero","vodokhranilishche"]);

async function readJson(url, signal, timeoutMs = 8000) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetch(url,{signal:signal ? AbortSignal.any([signal,timeout]) : timeout});
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function attempt(source, read, failures, signal) {
  try {
    return await read();
  } catch (error) {
    signal?.throwIfAborted();
    failures.push({source,message:error.name === "TimeoutError" ? "Превышено время ожидания" : error.message});
    return null;
  }
}

function normalizedName(value) {
  return String(value || "").toLowerCase().replaceAll("ё","е")
    .replace(/в-ще/g," ").replace(/[^\p{L}\p{N}]+/gu," ").trim().split(/\s+/)
    .filter(word => !hydroTerms.has(word)).join(" ");
}

function comparableName(value) {
  return normalizedName(value).split(" ").map(word => word.replace(/[а-я]/g,letter => russianLetters[letter])
    .replace(/^(.{4,})sk(?:oe|oye|iy|ij|aya|aja)$/,"$1")).join(" ");
}

function nameMentions(value, name) {
  return Boolean(name && ` ${comparableName(value)} `.includes(` ${name} `));
}

function wmaFromObject(value) {
  const match = String(value || "").match(/^(\d{2}\.\d{2}\.\d{2}\.\d{3})(?:\s*[-–—]\s*(.*))?/);
  return {code:match?.[1] || null,name:match?.[2] || null};
}

function wmaFromCode(code) {
  const prefix = code.slice(0,9);
  return `${prefix.slice(0,2)}.${prefix.slice(2,4)}.${prefix.slice(4,6)}.${prefix.slice(6)}`;
}

async function layerAtPoint(layer, point, fields, signal) {
  const query = new URLSearchParams({
    f:"json",geometry:`${point.longitude},${point.latitude}`,geometryType:"esriGeometryPoint",
    inSR:"4326",spatialRel:"esriSpatialRelIntersects",outFields:fields,returnGeometry:"false",
  });
  const sourceUrl = `${layer}/query?${query}`;
  const data = await readJson(sourceUrl,signal);
  if (!Array.isArray(data.features)) throw new Error("Не получен список водных контуров");
  return {sourceUrl,attributes:data.features.map(feature => feature.attributes)};
}

async function hydroByPoint(point, signal) {
  const {sourceUrl,attributes} = await layerAtPoint(hydroLayer,point,"Hylak_id,Lake_name,Lake_type",signal);
  return attributes.map(({Hylak_id:id,Lake_name:name,Lake_type:typeId}) => {
    const inland = findInlandName(name,{typeId,point});
    const label = inland?.name || name || null;
    return {id,name:label || "Водный контур",label,inlandNamesSource:inland?.sourceUrl,
      type:hydroTypes[typeId] || "Водный контур",typeId,source:"HydroLAKES",sourceUrl};
  });
}

async function worldWaterByPoint(point, signal) {
  const {sourceUrl,attributes} = await layerAtPoint(worldWaterLayer,point,"OBJECTID,Name1,Name2,Name3,ISO_CC",signal);
  return attributes.map(({OBJECTID:id,Name1,Name2,Name3,ISO_CC}) => {
    const rawName = [Name1,Name2,Name3].map(value => String(value || "").trim()).find(Boolean) || "";
    const marine = findMarineName(Name1,Name2,Name3);
    const typeId = /reservoir|vodokhranilishche/i.test(rawName) ? 2 : /lake|ozero/i.test(rawName) ? 1 : null;
    const inland = !marine && /\bRU\b/i.test(ISO_CC || "") ? findInlandName(rawName,{typeId,point}) : null;
    const label = marine?.name || inland?.name || (/\bRU\b/i.test(ISO_CC || "") ? rawName : null);
    return {id,name:label || rawName || "Водный контур",label,type:hydroTypes[typeId] || "Водный контур",typeId,
      marineKind:marine?.kind,marineNamesSource:marine?.sourceUrl,inlandNamesSource:inland?.sourceUrl,
      source:"World Water Bodies",sourceUrl};
  });
}

async function spatialWater(point, regionLookup, failures, signal) {
  const hydro = await attempt("HydroLAKES",() => hydroByPoint(point,signal),failures,signal);
  if (hydro?.some(feature => feature.label)) return {features:hydro,rivers:[]};
  if (hydro === null || hydro.length) {
    const local = await attempt("Контуры Natural Earth",() => localInlandAt(point,{signal}),failures,signal);
    if (local?.length) return {features:local,rivers:[]};
  }
  const riverController = new AbortController();
  const riverSignal = signal ? AbortSignal.any([signal,riverController.signal]) : riverController.signal;
  const riverFailures = [];
  const riverLookup = regionLookup.then(rights => riverSignal.aborted || (rights && !rights.regions.length) ? [] :
    attempt("Русла OpenStreetMap",() => nearbyRivers(point,{signal:riverSignal}),riverFailures,riverSignal)).catch(() => []);
  const world = await attempt("World Water Bodies",() => worldWaterByPoint(point,signal),failures,signal);
  const features = world?.length ? world : hydro || world;
  if (features?.some(feature => feature.label && (feature.typeId || feature.marineKind))) {
    riverController.abort();
    return {features,rivers:[]};
  }
  const rivers = await riverLookup;
  failures.push(...riverFailures);
  signal?.throwIfAborted();
  return {features,rivers:rivers || []};
}

function proximity(point, {lon,lat}) {
  const radians = Math.PI / 180;
  const latitude = (lat - point.latitude) * radians;
  const longitude = (lon - point.longitude) * radians;
  const arc = Math.sin(latitude / 2) ** 2 + Math.cos(lat * radians) *
    Math.cos(point.latitude * radians) * Math.sin(longitude / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1,arc)));
}

function regionNamesNearPoint(point, features) {
  const latitudeOffset = nearbyRadiusMeters / 111195;
  const longitudeOffset = Math.min(180,latitudeOffset / Math.cos(point.latitude * Math.PI / 180));
  const wrapLongitude = value => (value + 540) % 360 - 180;
  const area = [point,{...point,latitude:point.latitude - latitudeOffset},
    {...point,latitude:point.latitude + latitudeOffset},
    {...point,longitude:wrapLongitude(point.longitude - longitudeOffset)},
    {...point,longitude:wrapLongitude(point.longitude + longitudeOffset)}];
  return [...new Set(area.flatMap(position => findRegions(position,features).map(region => region.name)))];
}

function shardCandidates(data, point) {
  if (!Array.isArray(data.fields) || !Array.isArray(data.records)) throw new Error("Не получены записи региона");
  const keys = ["status","waterObject","waterCode","lon","lat"];
  const indexes = keys.map(key => data.fields.indexOf(key));
  if (indexes.includes(-1)) throw new Error("В записях региона нет необходимых полей");
  const distinct = new Map();
  const regionalNames = new Map();
  for (const row of data.records) {
    const [status,waterObject,code,lon,lat] = indexes.map(index => row[index]);
    if (status !== "P" || !codePattern.test(code)) continue;
    const name = String(waterObject || "").replace(/\s*\(\d{20,23}\)$/,"");
    if (name && !regionalNames.has(`${code}|${name}`)) regionalNames.set(`${code}|${name}`,{code,name});
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const distanceMeters = proximity(point,{lon,lat});
    if (distanceMeters > nearbyRadiusMeters || distanceMeters >= (distinct.get(code)?.distanceMeters ?? Infinity)) continue;
    distinct.set(code,{
      code,name:name || code,
      type:null,wmaCode:null,wmaName:null,distanceMeters,
      evidence:"nearby-right",sourceUrl:"https://adagamov.ru/karta-gvr/",
    });
  }
  return {nearby:[...distinct.values()],regional:[...regionalNames.values()]};
}

async function nearbyRights(point, failures, signal) {
  const [boundaries,manifest] = await Promise.all([
    readJson("./msk_boundaries.json",signal),readJson("/data/gvr/map/manifest.json",signal),
  ]);
  const regions = regionNamesNearPoint(point,boundaries.features);
  const selectedRegions = new Set(regions.map(normalizedName));
  const publishedShards = Object.values(manifest.files.searchShards).filter(file => selectedRegions.has(normalizedName(file.name)));
  const regionsFound = new Set(publishedShards.map(file => normalizedName(file.name)));
  for (const region of regions.filter(name => !regionsFound.has(normalizedName(name)))) {
    failures.push({source:"Карта ГВР",message:`Нет опубликованного индекса по региону «${region}»`});
  }
  const shards = await Promise.all(publishedShards.map(file => attempt(`Карта ГВР · ${file.name}`,async () => {
    if (!/^\/data\/gvr\/map\/search-shards\/[-\w]+\.json$/.test(file.file)) throw new Error("Неизвестный адрес индекса");
    const records = shardCandidates(await readJson(file.file,signal),point);
    return {...records,regional:records.regional.map(record => ({...record,sourceUrl:file.file}))};
  },failures,signal)));
  const sorted = shards.flatMap(shard => shard?.nearby || []).sort((a,b) => a.distanceMeters - b.distanceMeters);
  const distinct = new Map();
  for (const candidate of sorted) {
    if (!distinct.has(candidate.code)) distinct.set(candidate.code,candidate);
  }
  return {regions,sourceDate:manifest.sourceDate || null,candidates:[...distinct.values()].slice(0,8),
    regional:shards.flatMap(shard => shard?.regional || [])};
}

function unpackCatalogRow(row) {
  if (!row || !codePattern.test(row.water_object_code) || !row.water_object_name) return null;
  const code = row.water_object_code;
  const wma = wmaFromObject(row.water_management_area);
  return {code,name:row.water_object_name,type:row.water_object_type || null,wmaCode:wma.code,wmaName:wma.name,
    distanceMeters:null,evidence:"catalog-match",sourceUrl:`${catalog}/object/${code}`};
}

function agreesWithHydroType(feature, type) {
  const name = String(type || "").replace(/^\d+\s*[-–—]\s*/,"").trim().toLowerCase();
  return name === (feature.typeId === 2 ? "водохранилище" : feature.typeId ? "озеро" : "");
}

function exactHydroMatch(feature, name, candidate) {
  return Boolean(feature?.typeId && name && comparableName(candidate.name) === name && agreesWithHydroType(feature,candidate.type));
}

async function searchCatalog(feature, rights, signal) {
  if (!feature?.label) return [];
  const name = comparableName(feature.label);
  if (!name) return [];
  const namedRights = rights.filter(right => nameMentions(right.name,name));
  const scopes = new Set(namedRights.map(right => wmaFromCode(right.code)));
  const wordCount = name.split(" ").length;
  const localName = namedRights.flatMap(right => {
    const words = normalizedName(right.name).split(" ");
    return words.map((_,start) => words.slice(start,start + wordCount).join(" "));
  }).find(phrase => /[а-я]/.test(phrase) && comparableName(phrase) === name);
  const label = feature.typeId && /[а-яё]/i.test(feature.label) ? normalizedName(feature.label) : feature.label;
  const query = new URLSearchParams({q:localName || label,limit:feature.typeId ? "12" : "8"});
  const scoped = scopes.size === 1;
  if (scoped) query.set("wma_code",[...scopes][0]);
  if (feature.kind === "river") query.set("type","21 - Река");
  else if (feature.typeId) query.set("type",feature.typeId === 2 ? "14 - Водохранилище" : "11 - Озеро");
  const timeout = feature.kind || feature.typeId ? 25000 : scoped ? 18000 : 8000;
  const data = await readJson(`${catalog}/api/search?${query}`,signal,timeout);
  if (!Array.isArray(data.results)) throw new Error("Не получен список записей водного реестра");
  return data.results.map(unpackCatalogRow).filter(row => row && nameMentions(row.name,name));
}

async function readCandidate(candidate, failures, signal) {
  const result = await attempt(`Каталог ГВР · ${candidate.code}`,async () => {
    const data = await readJson(`${catalog}/api/object/${candidate.code}`,signal,candidate.evidence === "regional-record" ? 14000 : 8000);
    const result = unpackCatalogRow(data.result);
    if (!result || result.code !== candidate.code) throw new Error("Карточка по этому коду не найдена");
    return {...result,evidence:candidate.evidence,distanceMeters:candidate.distanceMeters,geometrySourceUrl:candidate.geometrySourceUrl};
  },failures,signal);
  return result || (["nearby-right","river-line"].includes(candidate.evidence) ? candidate : null);
}

async function riverCandidates(rivers, nearby, failures, signal) {
  const grouped = await Promise.all(rivers.map(async river => {
    const evidence = {evidence:"river-line",distanceMeters:river.distanceMeters,geometrySourceUrl:river.sourceUrl};
    const name = comparableName(river.name);
    const matchesRiver = card => /река|ручей|канал|водоток/i.test(card.type || "") && nameMentions(card.name,name);
    if (codePattern.test(river.code || "")) {
      const card = await readCandidate({code:river.code,name:river.name,sourceUrl:river.sourceUrl,...evidence},failures,signal);
      if (card && (!card.type || matchesRiver(card) || river.name === "Водоток без названия")) return [card];
    }
    const matches = await attempt(`Каталог ГВР · ${river.name}`,
      () => searchCatalog({label:river.name,kind:river.kind},nearby,signal),failures,signal);
    return (matches || []).filter(matchesRiver).map(card => ({...card,...evidence,riverNameOnly:true}));
  }));
  return grouped.flat();
}

function regionalCandidates(rows, nearby, expectedName) {
  if (!expectedName) return [];
  const nearbyCodes = new Set(nearby.map(candidate => candidate.code));
  const scopes = new Set(nearby.map(candidate => wmaFromCode(candidate.code)));
  if (scopes.size !== 1 && !rows.some(row => comparableName(row.name) === expectedName)) return [];
  const codes = new Map();
  for (const row of rows.filter(row => nameMentions(row.name,expectedName))
    .sort((a,b) => Number(comparableName(b.name) === expectedName) - Number(comparableName(a.name) === expectedName) || a.name.length - b.name.length)) {
    if (nearbyCodes.has(row.code) || (scopes.size === 1 && !scopes.has(wmaFromCode(row.code))) || codes.has(row.code)) continue;
    codes.set(row.code,{...row,distanceMeters:null,evidence:"regional-record"});
  }
  return [...codes.values()].slice(0,8);
}

async function readWma(code, failures, signal) {
  return attempt(`Водохозяйственный участок · ${code}`,async () => {
    const value = await readJson(`${catalog}/api/wma/${code}`,signal);
    if (value.wma_code !== code) throw new Error("Карточка ВХУ по этому коду не найдена");
    return {
      code,name:value.wma_name || null,basinCode:value.basin_district_code || null,basinName:value.basin_district_name || null,
      subbasinCode:value.subbasin_code || null,subbasinName:value.subbasin_name || null,
      subjects:Array.isArray(value.subjects) ? value.subjects : [],sourceUrl:`${catalog}/api/wma/${code}`,
    };
  },failures,signal);
}

async function marineCards(feature, failures, signal) {
  const name = normalizedName(feature.name);
  const query = new URLSearchParams({q:feature.name,limit:"12"});
  if (["sea","ocean"].includes(feature.marineKind)) query.set("type","50 - Море");
  const [rights,catalogRows] = await Promise.all([
    attempt("Морские записи карты ГВР",() => readJson("./marine_rights.json",signal),failures,signal),
    attempt("Морские записи каталога ГВР",async () => {
      const {results} = await readJson(`${catalog}/api/search?${query}`,signal,28000);
      if (!Array.isArray(results)) throw new Error("Не получен список записей водного реестра");
      return results.map(unpackCatalogRow).filter(row => row && normalizedName(row.name) === name &&
        /море|залив|лиман|пролив|океан/i.test(row.type || ""));
    },failures,signal),
  ]);
  const records = rights?.records || [];
  const known = new Map((catalogRows || []).map(row => [row.code,{...row,marineOrigin:"catalog"}]));
  for (const row of records) {
    if (normalizedName(row.name) !== name || known.has(row.code)) continue;
    const sourceUrl = /^\/data\/gvr\/map\/search-shards\/[-\w]+\.json$/.test(row.sourceFile || "") ?
      row.sourceFile : "/karta-gvr/";
    known.set(row.code,{name:row.name,code:row.code,type:row.type,marineOrigin:"rights",sourceUrl});
  }
  return [...known.values()].sort((a,b) => Number(b.marineOrigin === "rights") - Number(a.marineOrigin === "rights"));
}

export async function lookupWater(point, {signal} = {}) {
  signal?.throwIfAborted();
  const failures = [];
  const rightsLookup = attempt("Карта ГВР",() => nearbyRights(point,failures,signal),failures,signal);
  const [{features,rivers},rights] = await Promise.all([
    spatialWater(point,rightsLookup,failures,signal),rightsLookup,
  ]);
  const waterFeature = features?.length === 1 ? features[0] : null;
  if (waterFeature?.marineKind) {
    const candidates = await marineCards(waterFeature,failures,signal);
    return {status:"marine",waterFeature,waterFeatures:features,rivers:[],sourceDate:rights?.sourceDate || null,
      regions:rights?.regions || [],candidates,wma:null,failures};
  }
  const nearby = rights?.candidates || [];
  const expectedName = comparableName(waterFeature?.label);
  const preferred = nearby.filter(candidate => nameMentions(candidate.name,expectedName));
  const regional = regionalCandidates(rights?.regional || [],preferred,expectedName);
  const regionalExact = regional.filter(candidate => comparableName(candidate.name) === expectedName);
  const confirmedAliases = Promise.all(regional.map(candidate => readCandidate(candidate,failures,signal)))
    .then(cards => cards.filter(candidate => candidate &&
      nameMentions(candidate.name,expectedName) && wmaFromCode(candidate.code) === candidate.wmaCode));
  const nearbyLookup = Promise.all((preferred.length ? preferred : nearby).map(candidate => readCandidate(candidate,failures,signal)));
  const catalogLookup = waterFeature?.typeId && !preferred.length ?
    attempt("Поиск по каталогу ГВР",() => searchCatalog(waterFeature,regionalExact,signal),failures,signal) :
    Promise.all([nearbyLookup,confirmedAliases]).then(([local,related]) => {
      const hasMatch = waterFeature?.typeId ? [...local,...related].some(card => exactHydroMatch(waterFeature,expectedName,card)) : related.length;
      return related.length && hasMatch ? [] :
        attempt("Поиск по каталогу ГВР",() => searchCatalog(waterFeature,nearby,signal),failures,signal);
    });
  const [entries,nearbyCards,regionalCards,riverCards] = await Promise.all([
    catalogLookup,nearbyLookup,confirmedAliases,riverCandidates(rivers,nearby,failures,signal),
  ]);
  const candidatesByCode = new Map([...nearbyCards,...regionalCards].map(candidate => [candidate.code,candidate]));
  for (const entry of entries || []) {
    const existing = candidatesByCode.get(entry.code);
    candidatesByCode.set(entry.code,{...entry,distanceMeters:existing?.distanceMeters ?? null});
  }
  for (const card of riverCards) {
    const existing = candidatesByCode.get(card.code);
    if (existing?.evidence === "river-line") continue;
    candidatesByCode.set(card.code,existing && !card.type ? {...existing,evidence:card.evidence,
      distanceMeters:card.distanceMeters,geometrySourceUrl:card.geometrySourceUrl} : card);
  }
  if (!Array.from(candidatesByCode.values()).some(candidate => nameMentions(candidate.name,expectedName))) {
    for (const candidate of regionalExact) candidatesByCode.set(candidate.code,{...candidate,evidence:"regional-name-only"});
  }
  const allCandidates = [...candidatesByCode.values()];
  const namedCandidates = allCandidates.filter(candidate => candidate.evidence === "river-line" || nameMentions(candidate.name,expectedName));
  const candidates = namedCandidates.length ? namedCandidates : allCandidates;
  const geometryMatches = candidates.filter(candidate => exactHydroMatch(waterFeature,expectedName,candidate));
  const identified = geometryMatches.length === 1 ? geometryMatches[0] : null;
  const scopedCandidates = identified?.wmaCode ? candidates.filter(candidate =>
    candidate === identified || candidate.wmaCode === identified.wmaCode) : candidates;
  const ordered = [...scopedCandidates].sort((a,b) => Number(b === identified) - Number(a === identified) ||
    Number(b.evidence === "river-line") - Number(a.evidence === "river-line") ||
    Number(b.evidence === "catalog-match") - Number(a.evidence === "catalog-match") ||
    (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity));
  const codes = [...new Set(ordered.map(candidate => candidate.wmaCode).filter(code => wmaPattern.test(code)))];
  const wmas = await Promise.all(codes.map(code => readWma(code,failures,signal)));
  const wmaFor = code => wmas.find(wma => wma?.code === code) || null;
  const regionKeys = new Set((rights?.regions || []).map(normalizedName));
  const visible = ordered.filter(candidate => {
    const subjects = wmaFor(candidate.wmaCode)?.subjects || [];
    return !candidate.riverNameOnly || !regionKeys.size || !subjects.length ||
      subjects.some(subject => regionKeys.has(normalizedName(subject)));
  });
  const selectedWma = identified?.wmaCode || (codes.length === 1 ? codes[0] : null);
  signal?.throwIfAborted();
  return {
    status:identified ? "identified" : visible.length || features?.length || rivers.length ? "candidates" :
      failures.length ? "unavailable" : "not-found",
    waterFeature,waterFeatures:features || [],rivers,sourceDate:rights?.sourceDate || null,regions:rights?.regions || [],
    candidates:visible.map(candidate => ({...candidate,wma:wmaFor(candidate.wmaCode),
      evidence:candidate === identified ? "geometry-catalog" : identified?.wmaCode ? "related-wma" : candidate.evidence})),
    wma:wmaFor(selectedWma),failures,
  };
}
