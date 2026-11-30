const libraryUrl = new URL("./pdf_vendor/pdf.min.mjs", import.meta.url).href;
const workerUrl = new URL("./pdf_vendor/pdf.worker.min.mjs", import.meta.url).href;

function pageText(content, viewport, transform) {
  const spans = [];
  for (const item of content.items) {
    if (typeof item.str !== "string" || !item.str.trim()) {
      continue;
    }
    const position = transform(viewport.transform, item.transform);
    spans.push({
      text: item.str.replace(/[\r\n\t]+/g, " "),
      x: position[4],
      y: position[5],
      width: item.width,
      height: item.height,
      endsLine: item.hasEOL,
    });
  }

  spans.sort((left, right) => left.y - right.y || left.x - right.x);
  const lines = [];
  for (const span of spans) {
    const last = lines.at(-1);
    const tolerance = Math.min(2, Math.max(0.8, span.height * 0.18));
    if (last && Math.abs(span.y - last.y) <= tolerance) {
      last.spans.push(span);
    } else {
      lines.push({ y: span.y, spans: [span] });
    }
  }

  return lines.map(({ spans: line }) => {
    line.sort((left, right) => left.x - right.x);
    let result = line[0].text;
    for (let index = 1; index < line.length; index += 1) {
      const previous = line[index - 1];
      const next = line[index];
      const gap = next.x - previous.x - previous.width;
      const textHeight = Math.max(previous.height, next.height);
      const columnGap = Math.max(previous.endsLine ? 8 : 12, textHeight * 1.15);
      if (gap >= columnGap) {
        result = `${result.trimEnd()}\t${next.text.trimStart()}`;
      } else {
        if (gap >= Math.max(0.9, textHeight * 0.12) && !/\s$/.test(result) && !/^\s/.test(next.text)) {
          result += " ";
        }
        result += next.text;
      }
    }
    return result.trim();
  }).join("\n");
}

export async function readPdfPages(file, onProgress) {
  const pdfjs = await import(libraryUrl);
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const task = pdfjs.getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    isEvalSupported: false,
    enableXfa: false,
    useWasm: false,
    useWorkerFetch: false,
    disableFontFace: true,
    useSystemFonts: false,
    disableRange: true,
    disableStream: true,
    disableAutoFetch: true,
  });

  try {
    const document = await task.promise;
    const pages = [];
    onProgress?.(0, document.numPages);
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      try {
        const content = await page.getTextContent();
        pages.push(pageText(content, page.getViewport({ scale: 1 }), pdfjs.Util.transform));
      } finally {
        page.cleanup();
      }
      onProgress?.(number, document.numPages);
    }
    return pages;
  } finally {
    await task.destroy();
  }
}
