import {parseCoordinates} from "./argo_msk.js?v=3";
import {lookupWater} from "./water_lookup.js?v=3";
import {findWaterAuthority,WATER_AUTHORITY_DIRECTORY_URL} from "./water_authority.js?v=1";

const pointInput = document.getElementById("msk-point");
const runButton = document.getElementById("water-run");
const status = document.getElementById("water-lookup-status");
const results = document.getElementById("water-lookup-results");
const catalogUrl = "https://gvr-water.ru/search";
const mapUrl = "https://adagamov.ru/karta-gvr/";
let pending;

function append(parent, tag, content, className) {
  const element = document.createElement(tag);
  if (typeof content === "string") element.textContent = content;
  if (className) element.className = className;
  parent.append(element);
  return element;
}

function link(parent, text, href) {
  if (!href) return append(parent,"span",text);
  const url = new URL(href,location.href);
  if (!["https:","http:"].includes(url.protocol)) return append(parent,"span",text);
  const anchor = append(parent,"a",text);
  anchor.href = url.href;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  return anchor;
}

function field(list, label, value, url) {
  append(list,"dt",label);
  link(append(list,"dd"),value,url);
}

function showStatus(message, error = false) {
  status.textContent = message;
  status.hidden = !message;
  status.classList.toggle("is-error",error);
}

function clear() {
  pending?.abort();
  pending = undefined;
  runButton.disabled = false;
  pointInput.removeAttribute("aria-invalid");
  showStatus("");
  results.replaceChildren();
  results.hidden = true;
}

function renderCandidate(candidate, result, region) {
  const card = append(results,"article",null,"water-candidate");
  append(card,"h4",candidate.name || "Запись ГВР");
  const wma = candidate.wma || (candidate.wmaCode === result.wma?.code ? result.wma : null);
  const authority = findWaterAuthority({wmaCode:candidate.wmaCode,basinCode:wma?.basinCode,region,subjects:wma?.subjects});
  const evidence = {
    "geometry-catalog":"Совпадает с водоёмом в справочном слое",
    "nearby-right":"Код встречается в соседнем водопользовании",
    "regional-record":"Название и ВХУ совпадают с записью в региональной выгрузке ГВР",
    "catalog-match":"Другая запись в каталоге для этого водоёма",
    "river-line":"Рядом с руслом по OpenStreetMap"
  }[candidate.evidence];
  const details = [candidate.type,evidence];
  if (Number.isFinite(candidate.distanceMeters)) {
    const reference = candidate.evidence === "river-line" ? "до оси русла" : "до точки записи на карте ГВР";
    details.push(`${reference} ${Math.round(candidate.distanceMeters).toLocaleString("ru-RU")} м`);
  }
  if (details.some(Boolean)) append(card,"p",details.filter(Boolean).join(" · "),"hint");
  const fields = append(card,"dl");
  field(fields,"Код ГВР",candidate.code,candidate.sourceUrl);
  field(fields,"ВХУ",[candidate.wmaCode,wma?.name || candidate.wmaName].filter(Boolean).join(" — ") || "Требует сверки",wma?.sourceUrl);
  if (wma?.basinName) field(fields,"Округ",wma.basinName);
  field(fields,"БВУ",authority?.name || "Уточнить по справочнику Росводресурсов",authority?.url || WATER_AUTHORITY_DIRECTORY_URL);
  if (authority?.departmentName) field(fields,"Отдел",authority.departmentName,authority.departmentUrl);
  if (candidate.geometrySourceUrl) link(append(card,"p",null,"hint"),"Русло на карте",candidate.geometrySourceUrl);
}

function render(result, point) {
  const {candidates,waterFeature,waterFeatures,rivers,sourceDate,regions,failures} = result;
  if (candidates.length > 1) showStatus(`Вариантов ГВР — ${candidates.length}. Сверьте нужную запись перед использованием.`);
  else if (candidates.length === 1) showStatus(result.status === "identified" ? "Найден водный объект и запись ГВР." : "Найдена возможная запись ГВР. Сверьте принадлежность точки к объекту.");
  else if (rivers?.length) showStatus("На карте есть русло рядом. Сверьте запись в каталоге ГВР.");
  else showStatus(result.status === "unavailable" ? "Часть источников недоступна. Повторите поиск позже или проверьте точку на карте." : "По доступным источникам запись ГВР не найдена.");

  const region = regions.length === 1 ? regions[0] : undefined;
  for (const candidate of candidates) renderCandidate(candidate,result,region);
  const links = append(results,"div",null,"hint msk-sources");
  if (waterFeature) link(links,waterFeature.source || "Контур водоёма",waterFeature.sourceUrl);
  else if (waterFeatures?.length) link(links,"Контуры водоёмов",waterFeatures[0].sourceUrl);
  link(links,sourceDate ? `Карта ГВР · ${sourceDate.split("-").reverse().join(".")}` : "Карта ГВР",mapUrl);
  link(links,"Поиск в каталоге ГВР",catalogUrl);
  if (rivers?.length) link(links,"© OpenStreetMap contributors","https://www.openstreetmap.org/copyright");
  if (!candidates.length) {
    const {latitude,longitude} = point;
    link(links,"Точка на OpenStreetMap",`https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=16/${latitude}/${longitude}`);
  }
  if (waterFeature && !candidates.length) append(results,"p",`По справочному контуру — ${waterFeature.name}.`,"hint");
  if (!candidates.length) for (const river of rivers || []) {
    const distance = Math.round(river.distanceMeters).toLocaleString("ru-RU");
    link(append(results,"p",null,"hint"),`${river.name} · до оси русла ${distance} м`,river.sourceUrl);
  }
  if (waterFeatures?.length > 1) {
    append(results,"p",`Точка пересекает несколько справочных контуров. ${waterFeatures.map(feature => feature.name).join(", ")}.`,"hint");
  }
  if (failures.length && result.status !== "unavailable") {
    append(results,"p","Некоторые источники не ответили. Возможны дополнительные записи.","hint");
  }
  results.hidden = false;
}

async function run() {
  clear();
  let point;
  try {
    point = parseCoordinates(pointInput.value);
  } catch (error) {
    pointInput.setAttribute("aria-invalid","true");
    pointInput.focus();
    showStatus(error.message,true);
    return;
  }

  const request = new AbortController();
  pending = request;
  runButton.disabled = true;
  showStatus("Ищу водный объект по карте и каталогу ГВР…");
  try {
    const result = await lookupWater(point,{signal:request.signal});
    if (pending === request) render(result,point);
  } catch {
    if (pending === request) showStatus("Поиск не завершился. Повторите попытку.",true);
  } finally {
    if (pending === request) {
      pending = undefined;
      runButton.disabled = false;
    }
  }
}

runButton.addEventListener("click",run);
pointInput.addEventListener("input",clear);
pointInput.addEventListener("keydown",event => {
  if (event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  if (!runButton.disabled) void run();
});
document.getElementById("case-form").addEventListener("reset",clear);
