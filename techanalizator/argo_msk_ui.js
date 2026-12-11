import {parseCoordinates,resolveMsk,withinBounds} from "./argo_msk.js?v=4";
import {localityShardNames,nearestLocality} from "./nearest_locality.js?v=3";

const element = id => document.getElementById(id);
const pointInput = element("msk-point");
const runButton = element("msk-run");
const errorMessage = element("msk-error");
const output = element("msk-result");
const status = element("msk-action-status");
const localityLabel = element("msk-locality");
let last = null;
let revision = 0;
let loadingData;
const areaPath = "./msk_area/";
const areaCache = new Map();

async function readJson(path) {
  const response = await fetch(new URL(path,import.meta.url));
  if (!response.ok) throw new Error("Справочник МСК временно недоступен. Повторите попытку.");
  return response.json();
}

function loadData() {
  if (!loadingData) {
    loadingData = Promise.all([
      readJson("./msk_boundaries.json"),readJson("./msk_zones.json?v=3"),
      readJson("./msk_districts.json").catch(() => ({features:[]}))
    ])
      .catch(error => {loadingData = null; throw error;});
  }
  return loadingData;
}

function readArea(path) {
  if (!areaCache.has(path)) {
    areaCache.set(path,readJson(path).catch(() => {
      areaCache.delete(path);
      return null;
    }));
  }
  return areaCache.get(path);
}

async function loadMunicipalities(point) {
  const index = await readArea(areaPath + "index.json?v=4");
  if (!index) return {features:[]};
  const candidates = index.regions.filter(region => withinBounds(point,region.bbox));
  const areas = await Promise.all(candidates.map(region => readArea(areaPath + region.regionCode + ".json?v=4")));
  return {metadata:index.metadata,features:areas.flatMap(area => area?.features || [])};
}

async function showLocality(point, current) {
  const index = await readArea("./msk_places/index.json?v=3");
  if (!index || revision !== current) return;
  const files = localityShardNames(point,index);
  const shards = await Promise.all(files.map(file => readArea("./msk_places/" + file + "?v=3")));
  if (revision !== current || shards.some(shard => !shard)) return;
  const place = nearestLocality(point,{metadata:index.metadata,tiles:Object.assign({},...shards.map(shard => shard.tiles))});
  if (!place) return;
  const distance = place.distanceKm < 1 ? `${Math.round(place.distanceKm * 100) * 10} м` :
    `${place.distanceKm.toLocaleString("ru",{maximumFractionDigits:1})} км`;
  localityLabel.textContent = `Ближайший ориентир на карте — ${place.name}, около ${distance}.`;
  localityLabel.hidden = false;
  addSource(element("msk-sources"),place.sourceUrl,"Ориентир · GeoNames");
}

function hideResult() {
  revision++;
  last = null;
  output.hidden = true;
  errorMessage.hidden = true;
  localityLabel.hidden = true;
  runButton.textContent = "Определить МСК";
  runButton.disabled = false;
  pointInput.removeAttribute("aria-invalid");
}

function fail(input,message) {
  if (input) {
    input.setAttribute("aria-invalid","true");
    input.focus();
  }
  errorMessage.textContent = message;
  errorMessage.hidden = false;
}

function sourceLinks(result, boundaries) {
  const row = element("msk-sources");
  row.replaceChildren();
  if (result.districtSource) {
    addSource(row,result.districtSource,result.districtAttribution || "Граница округа · © OpenStreetMap");
  } else if (boundaries.metadata?.source) {
    addSource(row,"https://www.naturalearthdata.com/downloads/10m-cultural-vectors/10m-admin-1-states-provinces/","Границы регионов");
  }
  for (const [index,source] of (result.sources || []).slice(0,2).entries()) {
    const url = typeof source === "string" ? source : source.url;
    addSource(row,url,index ? "Документ по региону" : "Справочник МСК");
  }
}

function addSource(row,url,label) {
  if (typeof url !== "string" || !/^https:\/\//.test(url)) return;
  const link = document.createElement("a");
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = label;
  row.append(link);
}

function headline(result) {
  if (result.state === "matched") return result.zoneOptions[0];
  if (result.state === "estimated") return result.zoneOptions[0] + " (ориентир)";
  if (result.state === "missing-zone" || result.state === "missing-rules") return "Зона требует сверки";
  if (result.state === "near-region-edge") return "Точка рядом с границей региона";
  return "Регион по точке не определён";
}

function explanation(result) {
  const region = result.region;
  let district = region?.districtNameRu || region?.districtName;
  if (region?.districtNameRu && / District$/i.test(region.districtName) && /(?:ский|ской)$/i.test(district)) {
    district += " район";
  }
  const districtLabel = district && region.district ? `${district} (${region.district})` : district;
  const area = region ? [region.name,districtLabel].filter(Boolean).join(", ") + "." : "";
  if (result.state === "matched") return area;
  if (result.state === "estimated") return area + " Зона подобрана по долготе. Для точного выбора сверьте её с МСК на выписке ЕГРН.";
  if (result.state === "near-region-edge") return area;
  if (result.state === "missing-zone") return area + (result.zoneOptions.length ? " Возможные зоны: " + result.zoneOptions.join(", ") + "." : "");
  if (result.state === "missing-rules") return area + " Для этой территории правил выбора зоны пока нет.";
  return "Проверьте порядок координат.";
}

async function lookup() {
  hideResult();
  let point;
  try {
    point = parseCoordinates(pointInput.value);
  } catch (error) {
    fail(pointInput,error.message);
    return;
  }
  const current = revision;
  runButton.disabled = true;
  runButton.textContent = "Определяю…";
  try {
    const [[boundaries,registry,districts],municipalities] = await Promise.all([loadData(),loadMunicipalities(point)]);
    if (revision !== current) return;
    const result = resolveMsk(point,boundaries,registry,districts,municipalities);
    last = point;
    element("msk-answer").textContent = headline(result);
    element("msk-explanation").textContent = explanation(result);
    element("msk-argo-line").textContent = point.clipboard;
    element("msk-argo-instruction").hidden = !["matched","estimated"].includes(result.state);
    status.textContent = "";
    sourceLinks(result,boundaries);
    output.hidden = false;
    if (result.region) void showLocality(point,current).catch(() => {});
  } catch {
    if (revision === current) fail(null,"Не удалось загрузить справочник МСК. Повторите попытку.");
  } finally {
    if (revision === current) {
      runButton.textContent = "Определить МСК";
      runButton.disabled = false;
    }
  }
}

runButton.addEventListener("click",lookup);
pointInput.addEventListener("input",hideResult);
pointInput.addEventListener("keydown",event => {
  if (event.key === "Enter") {
    event.preventDefault();
    lookup();
  }
});
element("case-form").addEventListener("reset",hideResult);
element("msk-copy").addEventListener("click",async () => {
  if (!last) return;
  try {
    await navigator.clipboard.writeText(last.clipboard);
    status.textContent = "Координаты скопированы.";
  } catch {
    const range = document.createRange();
    range.selectNodeContents(element("msk-argo-line"));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    status.textContent = "Строка выделена. Нажмите Ctrl+C.";
  }
});
