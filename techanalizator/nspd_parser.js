(function (target) {
  "use strict";

  const groups = new Map([
    ["пункты государственной сети", "Пункты государственной сети"],
    ["административно-территориальные границы", "Административно-территориальные границы"],
    ["оопт и иные природные территории", "ООПТ и иные природные территории"],
    ["водные объекты", "Водные объекты"],
    ["береговая линия", "Береговая линия"],
    ["береговые линии", "Береговая линия"],
    ["береговые линии егрн", "Береговая линия"],
    ["береговая линия (граница водного объекта)", "Береговая линия"],
    ["иные природные территории", "Иные природные территории"],
    ["зоуит", "ЗОУИТ"],
    ["инженерные сети", "Инженерные сети"],
    ["инженерные изыскания", "Инженерные изыскания"],
    ["иные зоны и территории", "Иные зоны и территории"],
  ]);

  const subgroups = new Set([
    "пункты государственной геодезической сети", "пункты государственной нивелирной сети",
    "муниципальные образования", "населенные пункты", "особо охраняемые природные территории",
    "оопт егрн", "лесничества", "лесничества егрн", "охотничьи угодья егрн росреестра",
    "зоуит егрн", "территории объекта культурного наследия", "особые экономические зоны",
    "территории опережающего социально-экономического развития", "зоны территориального развития в российской федерации",
    "игорные зоны", "утвержденный проект межевания территории",
  ]);

  const fieldNames = new Map([
    ["наименование зоны или территории", "name"], ["наименование", "name"], ["название", "name"],
    ["реестровый номер", "number"], ["номер", "number"], ["вид", "type"],
    ["нпа", "act"], ["ограничение", "restriction"], ["источник", "source"],
    ["расстояние до территории изыскания", "distanceLabel"],
    ["площадь пересечения", "areaLabel"], ["процент пересечения", "percentLabel"],
    ["назначение", "purpose"], ["протяженность", "length"],
    ["обозначение", "designation"], ["пропускная способность", "capacity"],
    ["сведения", "information"],
  ]);

  const tableHeader = /^параметры(?: значения)?$/i;
  const reportHeader = /^национальная система пространственных данных$/i;
  const pageLabel = /^страница (\d+) из (\d+)$/i;
  const distanceField = /^([\d\s.,]+)\s*(км|м)(?:\.)?$/i;

  function clean(value) {
    return value.replace(/[\u00a0\u202f]/g, " ").replace(/\s+/g, " ").trim();
  }

  function key(value) {
    return clean(value).toLowerCase().replace(/ё/g, "е").replace(/:$/, "").trim();
  }

  function quantity(value, unit) {
    const match = value.match(/^([\d\s.,]+)\s*(.*)$/);
    if (!match || !unit.test(match[2])) return null;
    const digits = match[1].replace(/\s/g, "").replace(",", ".");
    const result = /^\d+(?:\.\d+)?$/.test(digits) ? Number(digits) : NaN;
    return Number.isFinite(result) ? result : null;
  }

  function flatten(pages, warnings) {
    const lines = [];
    let pageCount = null;
    let blankCount = 0;
    const footerPages = new Map();
    for (const [index, page] of pages.entries()) {
      if (typeof page !== "string" || !page.trim()) {
        blankCount++;
        continue;
      }
      for (const rawLine of page.split(/\r?\n/)) {
        const value = clean(rawLine);
        if (!value || reportHeader.test(value) || value === "rr") continue;
        const footer = value.match(pageLabel);
        if (footer) {
          footerPages.set(index + 1, Number(footer[1]));
          pageCount = Number(footer[2]);
          continue;
        }
        lines.push({value, page: index + 1});
      }
    }
    if (blankCount || (pageCount && pageCount !== pages.length) ||
        [...footerPages].some(([position, printed]) => position !== printed)) {
      warnings.push("Доступен неполный текст PDF. Сверьте страницы с исходным отчётом НСПД.");
    }
    return {lines, pageCount: pageCount || pages.length};
  }

  function readHeader(lines) {
    const firstPage = lines.filter(line => line.page === 1).map(line => line.value).join("\n");
    const title = firstPage.match(/справочная информация о территории изысканий\.?/i)?.[0] || "";
    const dated = firstPage.match(/сформировано по состоянию на\s*(\d{2})\.(\d{2})\.(\d{4})(?:\s+(\d{2}:\d{2}))?/i);
    const date = dated ? `${dated[3]}-${dated[2]}-${dated[1]}` : null;
    const time = dated?.[4] || null;
    const area = firstPage.match(/^площадь\s+([\d .,]+\s*(?:кв\.?\s*м\.?|м²))\s*$/im);
    const areaM2 = area ? quantity(clean(area[1]), /^(?:кв\.?\s*м\.?|м²)$/i) : null;
    const coordinates = firstPage.match(/^система координат\s+([^№]+?)(?=^№\s+[XХ]\s+[YУ]\s*$)/im);
    const crs = coordinates ? clean(coordinates[1]) : "";
    const coordinateTable = firstPage.split(/^№\s+[XХ]\s+[YУ]\s*$/im)[1] || "";
    const points = [];
    for (const line of coordinateTable.trim().split("\n")) {
      const point = line.match(/^(\d+)\s+(-?\d+(?:[.,]\d+)?)\s+(-?\d+(?:[.,]\d+)?)$/);
      if (!point) break;
      points.push({number: Number(point[1]), x: Number(point[2].replace(",", ".")), y: Number(point[3].replace(",", "."))});
    }
    const last = points.at(-1);
    const closed = points.length >= 4 && points[0].x === last.x && points[0].y === last.y;
    const scaleLabel = firstPage.match(/^масштаб\s*1\s*:\s*([\d ]+)$/im);
    const mapScale = scaleLabel ? Number(scaleLabel[1].replaceAll(" ", "")) : null;
    const searchRadius = firstPage.match(/^(?:радиус поиска|радиус буфера для поиска)\s*:?\s*(\d[\d .,]*\s*(?:км|м)\.?)$/im);
    const searchArea = firstPage.match(/^площадь (?:области|зоны) поиска\s*:?\s*(\d[\d .,]*\s*(?:кв\.?\s*м\.?|м²))$/im);
    const bounds = firstPage.match(/^границы (?:области |зоны )?поиска\s*:\s*([^\n]+)$/im);
    const radiusMatch = searchRadius?.[1].match(distanceField);
    const radius = radiusMatch ? quantity(radiusMatch[1], /^$/) : null;
    const scope = {
      status: searchRadius || searchArea || bounds ? "declared" : "not_stated",
      radiusM: radius === null ? null : radius * (radiusMatch[2].toLowerCase() === "км" ? 1000 : 1),
      areaM2: searchArea ? quantity(searchArea[1], /^(?:кв\.?\s*м\.?|м²)$/i) : null,
      boundsText: bounds?.[1] || "",
      page: searchRadius || searchArea || bounds ? 1 : null,
    };
    return {title, date, time, mapScale, searchArea: scope, contour: {areaM2, crs, points, closed, page: area || coordinates ? 1 : null}};
  }

  function readField(value) {
    const normalized = value.toLowerCase().replace(/ё/g, "е");
    for (const [label, name] of fieldNames) {
      if (normalized === label || normalized.startsWith(`${label} `) || normalized.startsWith(`${label}:`)) {
        return [name, value.slice(label.length).replace(/^[: ]+/, "")];
      }
    }
    return null;
  }

  function relation(record, areaOfContour) {
    const distanceText = record.distanceLabel || "";
    const distance = distanceText.match(distanceField);
    const distanceValue = distance ? quantity(distance[1], /^$/) : null;
    const distanceM = distanceValue === null ? null : distanceValue * (distance[2].toLowerCase() === "км" ? 1000 : 1);
    const areaM2 = quantity(record.areaLabel || "", /^(?:кв\.?\s*м\.?|м²)$/i);
    const percent = quantity(record.percentLabel || "", /^%$/);
    const numbers = {distanceM, areaM2, percent, contourAreaM2: null, contourPercent: null};
    if (distanceM > 0) return {...numbers, relation: "nearby", percentScope: "search_area"};

    const distanceAllowsOverlap = distanceM === 0 || /^(?:[-–—]|0(?:[.,]0+)?)$/.test(distanceText);
    if (!distanceAllowsOverlap) return {...numbers, relation: "unresolved", percentScope: "unknown"};
    const fullyWithin = /^полностью (?:расположен(?:а|о|ы)?|входит)$/i.test(record.areaLabel || "");
    if (fullyWithin && (percent === 100 || percent === null)) {
      return {...numbers, relation: "intersection", percentScope: "contour", contourAreaM2: areaOfContour, contourPercent: 100};
    }
    if (areaOfContour > 0 && areaM2 > 0 && areaM2 <= areaOfContour + 0.05 && percent >= 0 && percent <= 100 &&
        percent !== null && Math.abs(percent - 100 * areaM2 / areaOfContour) < 0.15) {
      return {...numbers, relation: "intersection", percentScope: "contour", contourAreaM2: areaM2, contourPercent: percent};
    }
    return {...numbers, relation: "unresolved", percentScope: "unknown"};
  }

  function readTables(lines, areaOfContour) {
    const sections = [];
    const results = [];
    let section = null;
    let subsection = "";
    let sourceGroup = "";
    let record = null;
    let field = null;

    function endRecord() {
      if (record && ["name", "number", "type", "distanceLabel"].some(name => record[name])) {
        record.pages = [...record.pages];
        results.push({...record, ...relation(record, areaOfContour)});
        section.recordCount++;
      }
      field = null;
      record = null;
    }

    function startRecord(page, entry) {
      endRecord();
      record = {section: section.name, subsection, sourceGroup, entry, pages: new Set([page])};
    }

    for (const [index, {value, page}] of lines.entries()) {
      const name = key(value);
      if (groups.has(name)) {
        endRecord();
        section = {name: groups.get(name), pages: new Set([page]), recordCount: 0, emptyPageSet: new Set()};
        sections.push(section);
        subsection = "";
        sourceGroup = "";
        continue;
      }
      if (!section) continue;
      section.pages.add(page);
      if (subgroups.has(name)) {
        endRecord();
        subsection = value.replace(/:$/, "");
        sourceGroup = "";
        continue;
      }
      if (/^по сведениям /.test(name)) {
        endRecord();
        sourceGroup = value;
        continue;
      }
      if (name === "информация отсутствует") {
        endRecord();
        section.emptyPageSet.add(page);
        continue;
      }
      const nextLine = lines[index + 1]?.value || "";
      if (/^\d{1,4}$/.test(value) && tableHeader.test(nextLine)) {
        startRecord(page, Number(value));
        continue;
      }
      if (tableHeader.test(value)) {
        if (!record) startRecord(page, null);
        record.pages.add(page);
        continue;
      }
      if (!record || name === "значения") continue;
      const reading = readField(value);
      record.pages.add(page);
      if (reading) {
        const [fieldName, fieldValue] = reading;
        field = fieldName;
        record[field] = fieldValue;
      } else if (field) {
        const join = field === "source" && /[?&]$/.test(record[field]) ? "" : " ";
        record[field] = record[field] ? `${record[field]}${join}${value}` : value;
      }
    }
    endRecord();
    return {sections: sections.map(item => ({
      name: item.name, status: item.recordCount ? "reported" : "empty",
      recordCount: item.recordCount, pages: [...item.pages], emptyPages: [...item.emptyPageSet],
    })), results};
  }

  function parseNspdReport(pages) {
    if (!Array.isArray(pages) || !pages.length) throw new Error("Для разбора нужны строки по страницам PDF НСПД.");
    const warnings = [];
    const {lines, pageCount} = flatten(pages, warnings);
    const head = readHeader(lines);
    if (!head.title) throw new Error("Не распознан текст отчёта «Справочная информация о территории изысканий». Проверьте исходный PDF.");
    if (!head.date) warnings.push("Дата формирования отчёта не прочитана.");
    if (!head.contour.closed || !head.contour.crs || !(head.contour.areaM2 > 0)) {
      warnings.push("Исходный контур, его система координат или площадь извлечены не полностью.");
    }
    const {sections, results} = readTables(lines, head.contour.areaM2);
    if (!results.length) warnings.push("Табличные записи не распознаны. Результаты проверок остаются открытыми.");
    const waterGroups = sections.filter(item => item.name === "Водные объекты" || item.name === "Береговая линия");
    const hasShoreline = sections.some(item => item.name === "Береговая линия") ||
      results.some(item => item.section === "Водные объекты" && /берегов[а-яё]* лини[а-яё]*/i.test(`${item.name || ""} ${item.type || ""}`));
    const shoreline = {
      status: hasShoreline ? "requires_check" : "not_reported",
      pages: [...new Set(waterGroups.flatMap(item => item.pages))],
      note: hasShoreline
        ? "В отчёте есть запись о береговой линии. Координаты линии и пересечение с контуром проверяются отдельно."
        : "Сведения о береговой линии в отчёте не извлечены. Проверьте слой НСПД и точную геометрию по нужному отрезку.",
    };
    if (results.some(item => item.relation === "nearby" && (item.areaM2 !== null || item.percent !== null))) {
      warnings.push("Проценты и площади строк с ненулевым расстоянием относятся к зоне поиска вокруг контура. Для пересечения с контуром их не используем.");
    }
    if (results.some(item => item.relation === "unresolved")) {
      warnings.push("Строки с недостаточными или несогласованными полями требуют сверки с оригиналом.");
    }
    if (head.searchArea.status === "not_stated") {
      warnings.push("Размер и границы области поиска не указаны в извлечённом тексте PDF.");
    }
    warnings.push("Пустые разделы отчёта оставляют соответствующую проверку открытой.");
    return {...head, pageCount, sections, results, shoreline, warnings};
  }

  target.parseNspdReport = parseNspdReport;
  if (typeof module === "object" && module.exports) module.exports = parseNspdReport;
})(typeof window !== "undefined" ? window : globalThis);
