import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const profile = await mkdtemp(join(tmpdir(), "gvr-chrome-"));
const downloads = join(profile, "downloads");
const site = "http://127.0.0.1:8765";
const server = spawn("python3", ["-m", "http.server", "8765", "--bind", "127.0.0.1", "--directory", "_site"], {stdio:"ignore"});
const chrome = spawn(process.env.CHROME_BIN || "google-chrome", ["--headless=new", "--no-sandbox", "--disable-dev-shm-usage", "--disable-extensions", "--disable-background-networking", "--no-first-run", "--remote-debugging-port=9222", "--user-data-dir="+profile, "--window-size=1440,900", "about:blank"], {stdio:"ignore"});
let socket, chromeError, nextId=0;
chrome.on("error", err => {chromeError=err;});
const pending = new Map();
async function until(fn, timeout=30000, label="condition"){
  const start=Date.now();
  let last;
  while(Date.now()-start<timeout){
    if(chromeError)throw chromeError;
    try{const value=await fn();if(value)return value;}catch(error){last=error;}
    await sleep(250);
  }
  throw Error("Timeout: "+label+(last?"; "+last.message:""));
}
function send(method, params={}){
  return new Promise((resolve,reject)=>{
    const id=++nextId;
    const timeout=setTimeout(()=>{pending.delete(id);reject(Error("CDP timeout: "+method));},15000);
    pending.set(id,{resolve,reject,timeout});
    socket.send(JSON.stringify({id,method,params}));
  });
}
async function evaluate(expression){
  const out=await send("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});
  if(out.exceptionDetails)throw Error(out.exceptionDetails.text+" "+(out.exceptionDetails.exception?.description||""));
  return out.result.value;
}
async function click(x,y){
  await send("Input.dispatchMouseEvent",{type:"mouseMoved",x,y});
  await send("Input.dispatchMouseEvent",{type:"mousePressed",x,y,button:"left",clickCount:1});
  await send("Input.dispatchMouseEvent",{type:"mouseReleased",x,y,button:"left",clickCount:1});
}
try{
  const target=await until(async()=>{
    const r=await fetch("http://127.0.0.1:9222/json/list");return (await r.json()).find(t=>t.type==="page");
  },20000,"Chrome startup");
  socket=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.addEventListener("open",resolve,{once:true});socket.addEventListener("error",reject,{once:true});});
  socket.addEventListener("message", event=>{
    const msg=JSON.parse(event.data), task=pending.get(msg.id);
    if(!task)return;
    pending.delete(msg.id);clearTimeout(task.timeout);
    if(msg.error)task.reject(Error(msg.error.message));else task.resolve(msg.result);
  });
  await send("Page.enable");
  await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  await send("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await until(async()=>{const r=await fetch(`${site}/release.json`);return r.ok;},10000,"local static site");
  await send("Page.navigate",{url:`${site}/karta-gvr/`});
  await until(()=>evaluate("Boolean(document.querySelector('.leaflet-container .leaflet-map-pane')) && Boolean(document.querySelector('.explorer-search-box input'))"),45000,"GVR map hydration");
  const currentManifest=JSON.parse(await readFile("_site/data/gvr/map/manifest.json","utf8"));
  const total=String(currentManifest.counts.sourceRecords);
  await until(()=>evaluate("Boolean(document.querySelector('.explorer-top-stats b')?.textContent.replace(/[^0-9]/g,'').includes("+JSON.stringify(total)+"))"),30000,"current GVR overview");
  const legend=await evaluate("document.querySelector('.explorer-map-legend').textContent");
  assert.ok(!legend.includes("Водоканал")&&!legend.includes("Торги"),legend);
  assert.match(legend,/Координаты|координаты/);
  await evaluate("Array.from(document.querySelectorAll('.explorer-search-modes button')).find(b=>b.textContent.trim()==='Координаты').click()");
  await until(()=>evaluate("document.querySelector('.explorer-search-box button[type=submit]')?.textContent.includes('Показать')"),5000,"coordinate tab");
  // Click inside the 115-point Vodokanal record, clear of the coordinate search marker.
  const targetLat=55.8042362338625,targetLon=49.09040784124039,searchLon=targetLon+0.00035;
  const query=targetLat+", "+searchLon;
  await evaluate("(function(){const input=document.querySelector('.explorer-search-box input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,"+JSON.stringify(query)+");input.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await sleep(250);
  await evaluate("document.querySelector('.explorer-search-box button[type=submit]').click()");
  await until(()=>evaluate("Boolean(document.querySelector('.leaflet-historical-source-geometry-pane canvas'))"),45000,"historical geometry at detail zoom");
  await sleep(1800);
  const rect=await evaluate("(function(){const r=document.querySelector('.federal-map-canvas').getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};})()");
  const x=rect.x+rect.w/2-(searchLon-targetLon)*256*2**16/360,y=rect.y+rect.h/2;
  for(let attempt=0;attempt<5;attempt++){
    await click(x+(attempt===1?4:attempt===2?-4:0),y+(attempt===3?4:attempt===4?-4:0));
    await sleep(500);
    const found=await evaluate("(function(){const card=document.querySelector('.explorer-record-card');if(card?.querySelector('.record-holder')?.textContent.includes('Водоканал'))return true;const row=Array.from(document.querySelectorAll('.hit-inspector-row .hit-open')).find(b=>b.textContent.includes('11010000121412100000010')&&b.textContent.includes('Архивные точки'));if(row){row.click();return true;}return false;})()");
    if(found)break;
    await sleep(700);
  }
  await until(()=>evaluate("document.querySelector('.explorer-record-card.pass .record-holder')?.textContent.includes('Водоканал')"),15000,"historical source standard record card");
  const result=await evaluate("(function(){const c=document.querySelector('.explorer-record-card');const details=c.querySelector('.record-technical-details');return {text:c.innerText,technical:details.textContent,kmlDisabled:c.querySelector('.record-kml-export button').disabled};})()");
  assert.match(result.text,/22\.10\.2026/);
  assert.match(result.technical,/22\.10\.2026/);
  assert.match(result.technical,/gvr-a-63ce6b670b9f3f21faab233e/);
  assert.match(result.text,/Водоканал/);
  assert.match(result.text,/Архивная выписка/iu);
  assert.match(result.text,/115 исходных точек/);
  assert.match(result.text,/Срок в архивной выписке до\s+30\.11\.2033/);
  assert.equal(result.kmlDisabled, false);
  const position = await evaluate(`(() => {
    const button = document.querySelector(".explorer-record-card .record-kml-export button");
    button.scrollIntoView({ block: "center" });
    const bounds = button.getBoundingClientRect();
    return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  })()`);
  await click(position.x, position.y);
  const file = await until(async () => {
    const names = await readdir(downloads);
    if (names.some(name => name.endsWith(".crdownload"))) return false;
    return names.find(name => name.endsWith(".kml"));
  }, 15000, "KML file downloaded by Chrome");
  const content = await readFile(join(downloads, file), "utf8");
  const response = await fetch(site + "/data/archives/kazan-vodokanal-2026-10-22.json");
  assert.ok(response.ok);
  const archive = await response.json();
  const recordId = "gvr-a-63ce6b670b9f3f21faab233e";
  const record = archive.records.find(entry => entry.id === recordId);
  assert.ok(record);
  const sourceShape = record.shapes.find(shape => !shape.calculated && shape.type === "multi_point");
  assert.ok(sourceShape);
  const expected = sourceShape.coordinates.map(([lon, lat]) => [lon, lat, 0]);
  const points = [...content.matchAll(/<Point><coordinates>([^<]+)<\/coordinates><\/Point>/gu)]
    .map(match => match[1].split(",").map(Number));
  assert.equal(expected.length, 115);
  assert.deepEqual(points, expected);
  assert.doesNotMatch(content, /<(?:Polygon|LineString|LinearRing)(?:\s|>)/u);
  assert.match(content, /<SimpleData name="source_date">2026-10-22<\/SimpleData>/u);
  assert.ok(content.includes(`<SimpleData name="record_id">${recordId}</SimpleData>`));
  assert.ok(file.endsWith(recordId + ".kml"));
  console.log("BROWSER VERIFIED: downloaded all 115 original points in source order");
  await send("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await send("Page.navigate",{url:site+"/karta-gvr/?check=filters"});
  await until(()=>evaluate("location.search.includes('check=filters') && document.querySelectorAll('.explorer-select-grid select')[0]?.options.length>=90"),45000,"mobile region list");
  const select = async (index,value) => {
    await evaluate("(()=>{const s=document.querySelectorAll('.explorer-select-grid select')["+index+"];s.value="+JSON.stringify(value)+";s.dispatchEvent(new Event('change',{bubbles:true}));return s.value;})()");
    await sleep(250);
  };
  await select(0,"Республика Татарстан");
  await select(1,"point");
  await evaluate("document.querySelector('.explorer-status-filters button[aria-pressed=true]').click()");
  await sleep(300);
  await evaluate("Array.from(document.querySelectorAll('.explorer-search-modes button')).find(b=>b.textContent.trim()==='Реестр ГВР').click()");
  await sleep(300);
  const search = async () => {
    await evaluate("(()=>{const input=document.querySelector('.explorer-search-box input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'gvr');input.dispatchEvent(new Event('input',{bubbles:true}));})()");
    await sleep(900);
  };
  await search();
  await until(()=>evaluate("document.querySelector('.explorer-search-total')?.textContent.includes('Найдено 0')"),25000,"hints excluded from point results");
  await select(1,"all");
  await until(()=>evaluate("document.querySelector('.explorer-search-total')?.textContent.includes('Найдено 42')"),25000,"42 regional entries across all types");
  await evaluate("Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Каталог без геометрии')).click()");
  await until(()=>evaluate("document.querySelectorAll('.anchor-catalog-row').length===42"),20000,"open the complete 42-record catalog");
  console.log("BROWSER VERIFIED: mobile, 0 false points, 42 registry matches and 42 catalog rows");
  // The four source pairs became only three retained points. Do not reconnect or export.
  await evaluate("document.querySelector('.anchor-catalog-close').click()");
  await sleep(350);
  await evaluate("document.querySelector('.explorer-control-restore')?.click()");
  await sleep(300);
  await evaluate("document.querySelector('.explorer-status-filters button').click()");
  await sleep(350);
  await evaluate("(()=>{const input=document.querySelector('.explorer-search-box input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'gvr-a-c52184a88a0799b04e163a28');input.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await until(()=>evaluate("document.querySelector('.explorer-search-results [role=option]')?.textContent.includes('НА СВЕРКЕ')"),25000,"review required in search results");
  await evaluate("document.querySelector('.explorer-search-results [role=option]').click()");
  await until(()=>evaluate("document.querySelector('.explorer-record-card .record-technical-details')?.textContent.includes('43472')"),20000,"reviewed card hydration");
  const held=await evaluate("(()=>{const c=document.querySelector('.explorer-record-card');return {reason:c.querySelector('.record-warning')?.textContent,kml:c.querySelector('.record-kml-export button').disabled};})()");
  assert.match(held.reason,/пар координат — 4.*точек — 3/);
  assert.equal(held.kml,true);
  console.log("BROWSER VERIFIED: missing fourth point explained and unsafe KML disabled");
  // Review only. The original card remains non-exportable.
  await evaluate("document.querySelector('.rv-card-launch').click()");
  const drawn = async n=>until(()=>evaluate("document.querySelector('.rv-head')?.textContent.includes('"+n+"') && document.querySelectorAll('.leaflet-recovery-review-pane svg path').length>0"),18000,"separate review layer "+n);
  await drawn(43472);
  const review = await evaluate("(()=>{const box=document.querySelector('.gvr-recovery'); const d=box.getBoundingClientRect();return [box.textContent,document.querySelectorAll('.rv-detail li').length,document.querySelectorAll('.record-kml-export').length,d.right,d.left,document.documentElement.scrollWidth,innerWidth,location.search];})()");
  assert.match(review[0],/2320828,944/);
  assert.match(review[0],/Официальная граница не подтверждена/);
  assert.equal(review[1],4);
  assert.equal(review[2],0);
  assert.ok(review[4]>=0&&review[3]<=review[6]+1&&review[5]<=review[6]+1,JSON.stringify(review.slice(3)));
  assert.match(review[7],/gvrReview=43472/);
  const changed=async (n,raw=false)=>until(()=>evaluate("document.querySelectorAll('.rv-detail li').length==="+n+"&&document.querySelectorAll('.leaflet-recovery-review-pane .rv-new-point').length==="+(raw?0:1)),9000,"original and restored points");
  await changed(4);
  await evaluate("document.querySelector('.rv-tabs button:first-child').click()");
  await changed(3,true);
  await evaluate("document.querySelector('.rv-tabs button:last-child').click()");
  await changed(4);
  await evaluate("document.querySelector('[aria-label=\"К списку сверки\"]').click()");
  await until(()=>evaluate("document.querySelector('.rv-list [role=status]')?.textContent==='Найдено 98'"),5000,"isolated 67-record Tatarstan catalog");
  await evaluate("(()=>{const input=document.querySelector('.rv-list input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'44512');input.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await until(()=>evaluate("document.querySelectorAll('.rv-entry').length===1"),5000,"single historical reference");
  await evaluate("document.querySelector('.rv-entry').click()");
  await drawn(44512);
  assert.match(await evaluate("document.querySelector('.rv-detail').textContent"),/22\.10\.2026.*44006/);
  await evaluate("document.querySelector('[aria-label=\"Закрыть сверку\"]').click()");
  await until(()=>evaluate("!document.querySelector('.gvr-recovery') && !document.querySelector('.leaflet-recovery-review-pane svg') && document.querySelector('.record-kml-export button')?.disabled"),7500,"clean exit and blocked source KML");
  await send("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await send("Page.navigate",{url:site+"/karta-gvr/?gvrReview=44271&sheet=2026-12-17"});
  await drawn(44271);
  assert.match(await evaluate("document.querySelector('.rv-detail').textContent"),/1297454 м/);
  assert.equal(await evaluate("document.querySelectorAll('.rv-detail li').length"),4);
  await send("Page.navigate",{url:site+"/karta-gvr/?gvrReview=43029&sheet=2026-12-17"});
  await drawn(43029);await changed(11);
  await evaluate("document.querySelector('.rv-tabs button:first-child').click()");
  await changed(11,true);
  await send("Page.navigate",{url:site+"/karta-gvr/?gvrReview=43491&sheet=2026-12-17"});
  await drawn(43491);await changed(77,true);
  assert.equal(await evaluate("document.querySelectorAll('.rv-compare option').length"),4);
  const pickVariant=async i=>evaluate("(()=>{const e=document.querySelector('.rv-compare select');e.value='"+i+"';e.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await pickVariant(0);await changed(78);
  const pos=await evaluate("document.querySelector('.rv-edited').textContent");
  await pickVariant(1);await until(()=>evaluate("document.querySelector('.rv-edited')?.textContent!=="+JSON.stringify(pos)),7500,"select alternative");
  await changed(78);
  await pickVariant("raw");await changed(77,true);
  assert.equal(await evaluate("document.querySelectorAll('.record-kml-export').length"),0);
  console.log("COMPARE VERIFIED: mobile original vs proposed 43472, 43029 vertex, 43491 alternatives and reset");
  console.log("BROWSER RECOVERY VERIFIED: mobile, retained KML restrictions, RT 98, 43472, archive 44512 and deep link 44271");
}catch(error){
  if(socket?.readyState===WebSocket.OPEN){
    const state=await evaluate("(function(){return {map:!!document.querySelector('.leaflet-map-pane'),historical:!!document.querySelector('.leaflet-historical-source-geometry-pane canvas'),card:document.querySelector('.record-card-head')?.textContent,hitCount:document.querySelectorAll('.hit-inspector-row').length,layer:document.querySelector('.explorer-load-state')?.textContent,legend:document.querySelector('.explorer-map-legend')?.textContent};})()").catch(()=>null);
    console.log("BROWSER DEBUG",JSON.stringify(state));
  }
  throw error;
}finally{
  if(socket?.readyState===WebSocket.OPEN)socket.close();
  chrome.kill("SIGTERM");server.kill("SIGTERM");
  await sleep(300);
  await rm(profile,{recursive:true,force:true}).catch(()=>{});
}
