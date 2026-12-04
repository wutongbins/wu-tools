// pdf.mjs —— PDF 转 TXT / EPUB 小工具 v8.2（部署在德国盒子，监听 127.0.0.1:7801）
// 功能：多文件批量上传，可选输出 TXT 或 EPUB（EPUB 带章节切分/目录/段落重排，构建器在 epub.mjs）；
// v8 新增：每个未完成任务有红色“终止转换”按钮（给转换循环打取消标记，当前页结束后停下并删光该任务全部文件）；
// 只要有任务在转换中，页面禁用文件选择/上传按钮，服务端也拒绝新上传（终止按钮是唯一逃生口）。
// v8.1：上传失败（网络中断/5xx/响应损坏）前端自动重试 3 次才报失败（409 锁定不重试，立即提示）；
// 服务端上传流一断就立刻删半截 .upload 临时文件，清扫再兜底清 10 分钟以上的游离 .upload 残片。
// v8.2：关闭页面即停——页面 pagehide 时用 sendBeacon 发 /pageclosed 信号，服务端给任务打 pageClosedAt 标记；
// 标记超过 15 秒且期间没有任何该任务的 status 轮询，就删光该任务数据；正在转的还会让进程退出重来
// （单页可能卡在渲染/识别里出不来，靠页边界取消等不起），其他未完成任务靠 job.json 在新进程里恢复。
// 刷新页面不会误杀：新页面马上恢复轮询，轮询一到就清掉标记，转换照常继续。
// 逐页转换（有文字层直接提取，没文字层自动 OCR 中英文）；
// 逐页缓存 + 断点续转：一页出错自动重试，连续失败 3 次就暂停并在前端提示，可点“继续”从暂停页续上；
// 服务重启后未完成的任务自动从缓存页续转。转完给一次性下载链接，下载完立刻全删；1 小时没下自动删。
// 对外路径带 /pdf 前缀（launcher 代理时剥掉），所以页面里的链接都写完整的 /pdf/... 。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PDFParse } from 'pdf-parse';
import { createWorker } from 'tesseract.js';
import { buildEpub } from './epub.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = 7801;
const MAX_UPLOAD = 300 * 1024 * 1024; // 单个 PDF 上限 300MB
const KEEP_MS = 60 * 60 * 1000;       // 已转完未下载的文件保留 1 小时
const STALE_MS = 24 * 60 * 60 * 1000; // 未完成任务的残留最多保留 24 小时
const UPLOAD_STALE_MS = 10 * 60 * 1000; // 游离的 .upload 半截文件超过 10 分钟就清
const PAGE_RETRIES = 3;               // 一页最多尝试 3 次，仍失败就暂停
const PAGE_CLOSE_GRACE_MS = 15 * 1000; // 关页标记超过 15 秒且无人轮询，才认定页面真关了

const DIR = path.join(HERE, 'files');
fs.mkdirSync(DIR, { recursive: true });

// 任务表：id -> { status: queued|converting|paused|done|error, page, total, phase, ocr, meta, error, srcName }
const jobs = new Map();
// 正在接收中的上传 id 集合：清扫时跳过它们，其余 .upload 都是残片
const activeUploads = new Set();

const jobJsonPath = (id) => path.join(DIR, id + '.job.json');
const cacheDir = (id) => path.join(DIR, id + '.cache');
const cachePagePath = (id, i) => path.join(cacheDir(id), i + '.txt');

function saveJobState(job) {
  try {
    fs.writeFileSync(jobJsonPath(job.id), JSON.stringify({
      srcName: job.srcName, total: job.total, status: job.status,
      page: job.page, ocr: !!job.ocr, format: job.format === 'epub' ? 'epub' : 'txt',
    }));
  } catch {}
}

function removeJob(id) {
  for (const ext of ['.pdf', '.txt', '.epub', '.json', '.job.json', '.upload']) {
    try { fs.unlinkSync(path.join(DIR, id + ext)); } catch {}
  }
  try { fs.rmSync(cacheDir(id), { recursive: true, force: true }); } catch {}
}

// ---------- 过期清理 ----------
function sweep() {
  const now = Date.now();
  let names = [];
  try { names = fs.readdirSync(DIR); } catch { return; }
  // 游离 .upload 残片兜底：不在接收中的、超过 10 分钟的半截上传文件直接删
  for (const name of names) {
    if (!name.endsWith('.upload')) continue;
    const uid = name.slice(0, -'.upload'.length);
    if (activeUploads.has(uid)) continue;
    const up = path.join(DIR, name);
    try { if (now - fs.statSync(up).mtimeMs > UPLOAD_STALE_MS) fs.unlinkSync(up); } catch {}
  }
  const ids = new Set(names.map((f) => f.split('.')[0]).filter((s) => /^[a-f0-9]{16}$/.test(s)));
  for (const id of ids) {
    const jp = jobJsonPath(id);
    try {
      if (fs.existsSync(jp)) {
        // 有任务状态文件：残留超过 24 小时才清
        if (now - fs.statSync(jp).mtimeMs > STALE_MS) removeJob(id);
      } else {
        // 已转完（或老版本）的成品：超过 1 小时清
        for (const ext of ['.txt', '.epub', '.upload']) {
          const tp = path.join(DIR, id + ext);
          if (fs.existsSync(tp) && now - fs.statSync(tp).mtimeMs > KEEP_MS) removeJob(id);
        }
      }
    } catch {}
  }
}
setInterval(sweep, 10 * 60 * 1000);
sweep();

// ---------- 关页面停转换：pageClosedAt 标记过期检查（每 2 秒） ----------
// 页面还开着时 status 轮询会不断清掉标记；标记能攒满 15 秒 = 页面真关了（或任务页被丢弃）。
// 排队/暂停的任务立刻删光。正在转的任务：某一页可能正卡在渲染/识别里、靠页边界的取消标记
// 要等它整页跑完（最坏要等单页 120 秒超时），等不起——先把它的文件删干净，再让本进程退出，
// 由 launcher 拉起新进程；其他未完成任务靠 job.json 在新进程里自动恢复，这个任务文件已删、不会被恢复。
function pageCloseSweep() {
  const now = Date.now();
  let killedConverting = false;
  for (const job of [...jobs.values()]) {
    if (!job.pageClosedAt) continue;
    if (now - job.pageClosedAt < PAGE_CLOSE_GRACE_MS) continue;
    if (job.status === 'queued' || job.status === 'paused') {
      const qi = convQueue.indexOf(job.id);
      if (qi !== -1) convQueue.splice(qi, 1);
      removeJob(job.id);
      jobs.delete(job.id);
    } else if (job.status === 'converting') {
      removeJob(job.id);
      jobs.delete(job.id);
      killedConverting = true;
    } else {
      job.pageClosedAt = null; // done/error：关页面不清成品，沿用下载即删 / 1 小时清扫
    }
  }
  if (killedConverting) {
    console.log('关页清扫：页面已关闭，正在转的任务已停止、数据已清除，进程退出等待 launcher 拉起');
    process.exit(0);
  }
}
setInterval(pageCloseSweep, 2000);

// ---------- OCR（扫描页识别，中英文） ----------
// 安全网：OCR 的 worker 线程偶尔会把异常抛成未捕获错误，不能让它带走整个服务
process.on('uncaughtException', (e) => { console.error('uncaughtException:', e && e.message); });
process.on('unhandledRejection', (e) => { console.error('unhandledRejection:', e && e.message); });

let ocrWorkerPromise = null;
function getOcrWorker() {
  if (!ocrWorkerPromise) {
    // 先查语言包在不在：缺文件时 tesseract 的 worker 会直接把进程搞崩，必须提前拦住
    for (const f of ['chi_sim.traineddata.gz', 'eng.traineddata.gz']) {
      if (!fs.existsSync(path.join(HERE, 'tessdata', f))) {
        return Promise.reject(new Error('OCR 语言包缺失：' + f));
      }
    }
    ocrWorkerPromise = createWorker('chi_sim+eng', 1, {
      langPath: path.join(HERE, 'tessdata'),
      cachePath: path.join(HERE, '.tess-cache'),
      logger: () => {},
    }).catch((e) => { ocrWorkerPromise = null; throw e; });
  }
  return ocrWorkerPromise;
}
function resetOcrWorker() {
  const p = ocrWorkerPromise;
  ocrWorkerPromise = null;
  if (p) p.then((w) => w.terminate()).catch(() => {});
}
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label + '超时')), ms)),
  ]);
}
// tesseract 识别中文会在字与字之间加空格，后处理去掉（只动中文字符之间的空格，不碰换行）
function fixCjkSpacing(text) {
  const CJK = '[\\u3400-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]';
  return text.replace(new RegExp('(' + CJK + ')[ \\t]+(?=' + CJK + ')', 'g'), '$1');
}
async function ocrPageInner(parser, pageNum) {
  const shot = await parser.getScreenshot({ partial: [pageNum], scale: 3 });
  const pg = shot.pages[0];
  if (!pg || !pg.data) return '';
  const worker = await getOcrWorker();
  const { data } = await worker.recognize(Buffer.from(pg.data));
  return fixCjkSpacing(((data && data.text) || '')).trim();
}
async function ocrPage(parser, pageNum) {
  try {
    // 整页（渲染 + 识别）120 秒超时：卡死算一次失败，worker 一并重置，走重试/暂停流程
    return await withTimeout(ocrPageInner(parser, pageNum), 120000, 'OCR');
  } catch (e) {
    resetOcrWorker();
    throw e;
  }
}

// ---------- 转换队列（一次只转一个，盒子 CPU 就这么多） ----------
const convQueue = [];
let convRunning = false;
function enqueueJob(id) {
  if (!convQueue.includes(id)) convQueue.push(id);
  pumpQueue();
}
function pumpQueue() {
  if (convRunning) return;
  const id = convQueue.shift();
  if (!id) return;
  const job = jobs.get(id);
  if (!job) { pumpQueue(); return; }
  convRunning = true;
  job.status = 'converting';
  saveJobState(job);
  convertJob(id).finally(() => { convRunning = false; pumpQueue(); });
}

// ---------- 逐页转换：带缓存、重试、暂停 ----------
async function convertJob(id) {
  const job = jobs.get(id);
  const pdfPath = path.join(DIR, id + '.pdf');
  // 终止检查：被打了取消标记就删光这个任务的全部文件并退出（调用点都在页边界，不硬杀进程）
  const bailIfCancelled = () => {
    if (!job.cancelled) return false;
    removeJob(id);
    jobs.delete(id);
    return true;
  };
  try {
    const data = fs.readFileSync(pdfPath);
    fs.mkdirSync(cacheDir(id), { recursive: true });
    const parser = new PDFParse({ data });
    try {
      const info = await parser.getInfo();
      job.total = info.total || 0;
      saveJobState(job);
      for (let i = 1; i <= job.total; i++) {
        if (bailIfCancelled()) return;
        const cp = cachePagePath(id, i);
        if (fs.existsSync(cp)) { job.page = i; continue; } // 缓存命中：这一页转过了
        let lastErr = null;
        let ok = false;
        for (let attempt = 1; attempt <= PAGE_RETRIES && !ok; attempt++) {
          if (bailIfCancelled()) return;
          try {
            const r = await parser.getText({ partial: [i] });
            let t = (r.pages[0] && r.pages[0].text || '').trim();
            if (t.length < 20) {
              job.phase = 'ocr';
              const ocrText = await ocrPage(parser, i);
              if (ocrText.length > t.length) { t = ocrText; job.ocr = true; }
            } else {
              job.phase = 'text';
            }
            fs.writeFileSync(cp, t);
            ok = true;
          } catch (e) {
            lastErr = e;
            if (attempt < PAGE_RETRIES) await new Promise((res) => setTimeout(res, 1000));
          }
        }
        if (!ok) {
          if (bailIfCancelled()) return;
          job.status = 'paused';
          job.error = '第 ' + i + ' 页连续失败 ' + PAGE_RETRIES + ' 次，已暂停。点“继续”会从这一页接着转。' + (lastErr ? '（' + (lastErr.message || String(lastErr)).slice(0, 80) + '）' : '');
          saveJobState(job);
          return;
        }
        job.page = i;
        if (i % 5 === 0) saveJobState(job);
      }
      if (bailIfCancelled()) return;
      // 全部页完成：收集逐页文本，按所选格式出成品
      const parts = [];
      for (let i = 1; i <= job.total; i++) {
        try {
          const t = fs.readFileSync(cachePagePath(id, i), 'utf8').trim();
          if (t) parts.push(t);
        } catch {}
      }
      const baseName = (job.srcName || 'file.pdf').replace(/\.pdf$/i, '');
      const meta = {
        srcName: job.srcName,
        pages: job.total,
        ocr: !!job.ocr,
        format: job.format === 'epub' ? 'epub' : 'txt',
      };
      if (meta.format === 'epub') {
        if (!parts.length) throw new Error('没能识别出文字：页面可能是空白的，或者扫描图太模糊。换个更清晰的版本试试。');
        const buf = buildEpub({ title: baseName, pages: parts });
        meta.name = baseName + '.epub';
        meta.chars = parts.join('').length;
        fs.writeFileSync(path.join(DIR, id + '.epub'), buf);
      } else {
        const text = parts.join('\n\n');
        if (!text) throw new Error('没能识别出文字：页面可能是空白的，或者扫描图太模糊。换个更清晰的版本试试。');
        meta.name = baseName + '.txt';
        meta.chars = text.length;
        fs.writeFileSync(path.join(DIR, id + '.txt'), text + '\n');
      }
      fs.writeFileSync(path.join(DIR, id + '.json'), JSON.stringify(meta));
      job.meta = meta;
      job.status = 'done';
      // 收尾：原 PDF 和逐页缓存都不再需要，只留成品等下载
      try { fs.unlinkSync(pdfPath); } catch {}
      try { fs.rmSync(cacheDir(id), { recursive: true, force: true }); } catch {}
      try { fs.unlinkSync(jobJsonPath(id)); } catch {}
    } finally {
      await parser.destroy();
    }
  } catch (e) {
    if (job.status !== 'paused') {
      job.status = 'error';
      job.error = (e && e.message) || String(e);
      removeJob(id);
      jobs.delete(id);
    }
  }
}

// ---------- 启动恢复：上次没转完的任务从缓存续上 ----------
function recoverJobs() {
  let names = [];
  try { names = fs.readdirSync(DIR); } catch { return; }
  for (const f of names) {
    const m = /^([a-f0-9]{16})\.job\.json$/.exec(f);
    if (!m) continue;
    const id = m[1];
    try {
      const st = JSON.parse(fs.readFileSync(jobJsonPath(id), 'utf8'));
      if (!fs.existsSync(path.join(DIR, id + '.pdf'))) continue; // 原文件没了，没法续
      const job = {
        id, status: st.status === 'paused' ? 'paused' : 'queued',
        page: st.page || 0, total: st.total || 0, phase: 'text',
        ocr: !!st.ocr, meta: null, error: st.status === 'paused' ? '已暂停（服务重启前）。点“继续”从第 ' + ((st.page || 0) + 1) + ' 页接着转。' : null,
        srcName: st.srcName || 'file.pdf', format: st.format === 'epub' ? 'epub' : 'txt', pageClosedAt: null,
      };
      jobs.set(id, job);
      if (job.status === 'queued') enqueueJob(id);
    } catch {}
  }
}

// ---------- 页面 ----------
const POLL_FN = [
  'function el(i){return document.getElementById(i);}',
  'var __stopped=false;',
  'function sendClose(id){',
  '  var url="/pdf/pageclosed/"+id;',
  '  try{ if(navigator.sendBeacon){ if(navigator.sendBeacon(url,"closed")) return; } }catch(e){}',
  '  try{ fetch(url,{method:"POST",keepalive:true,body:"closed"}); }catch(e){}',
  '}',
  'function showTerm(id){',
  '  var tb=el("termbtn"); if(!tb) return;',
  '  tb.style.display="inline-block"; tb.disabled=false; tb.textContent="终止转换";',
  '  tb.onclick=function(){',
  '    if(!confirm("确定终止这个任务吗？任务文件和缓存会被全部删除。")) return;',
  '    tb.disabled=true; tb.textContent="正在终止…";',
  '    fetch("/pdf/cancel/"+id,{method:"POST"}).then(function(r){return r.json();}).then(function(d){',
  '      if(d && d.ok){ __stopped=true; el("msg").textContent="🛑 已终止，任务和缓存已删除。"; el("fill").style.width="0%"; tb.style.display="none"; var rb=el("resumebtn"); if(rb) rb.style.display="none"; }',
  '      else { tb.disabled=false; tb.textContent="终止转换"; el("msg").textContent="😕 "+((d && d.error) || "终止失败，请重试。"); }',
  '    }).catch(function(){ tb.disabled=false; tb.textContent="终止转换"; });',
  '  };',
  '}',
  'function hideTerm(){ var tb=el("termbtn"); if(tb) tb.style.display="none"; }',
  'function poll(id){',
  '  if(__stopped) return;',
  '  fetch("/pdf/status/"+id).then(function(r){return r.json();}).then(function(s){',
  '    if(__stopped) return;',
  '    var fill=el("fill"), msg=el("msg");',
  '    if(s.status==="converting" || s.status==="queued"){',
  '      showTerm(id);',
  '      var doing = s.status==="queued" ? "排队中" : (s.phase==="ocr" ? "正在识别扫描页（OCR 较慢）" : "正在转换");',
  '      if(s.total>0){ var p=Math.round(s.page/s.total*100); fill.style.width=p+"%"; msg.textContent=doing+"… 第 "+s.page+" / "+s.total+" 页（"+p+"%）"; }',
  '      else { msg.textContent=doing+"…"; }',
  '      setTimeout(function(){poll(id);},800);',
  '    } else if(s.status==="paused"){',
  '      showTerm(id);',
  '      msg.textContent="⚠️ "+s.error;',
  '      var rb=el("resumebtn"); if(rb){ rb.style.display="inline-block"; rb.onclick=function(){ rb.style.display="none"; msg.textContent="继续转换…"; fetch("/pdf/resume/"+id,{method:"POST"}).then(function(){ poll(id); }); }; }',
  '    } else if(s.status==="done"){',
  '      hideTerm();',
  '      fill.style.width="100%";',
  '      msg.textContent="✅ 转换成功：共 "+s.pages+" 页，提取 "+s.chars+" 字。";',
  '      var a=document.createElement("a"); a.className="dl"; a.href="/pdf/get/"+id; a.textContent="⬇ 下载 "+s.name; el("done").appendChild(a);',
  '    } else if(s.status==="error"){',
  '      hideTerm();',
  '      msg.textContent="😕 "+s.error;',
  '    } else {',
  '      hideTerm();',
  '      msg.textContent="链接已失效，请重新上传。";',
  '    }',
  '  }).catch(function(){ setTimeout(function(){poll(id);},1500); });',
  '}',
].join('\n');

const STYLE = 'body{font-family:system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;color:#222}'
  + '.box{border:1px solid #ddd;border-radius:10px;padding:24px}'
  + 'input[type=file]{display:block;margin:16px 0}'
  + 'button,.dl{background:#c0392b;color:#fff;border:0;border-radius:6px;padding:10px 22px;font-size:16px;cursor:pointer;text-decoration:none;display:inline-block}'
  + '.tip{color:#888;font-size:13px;line-height:1.7}'
  + '.bar{display:none;height:12px;background:#eee;border-radius:6px;overflow:hidden;margin:10px 0 6px}'
  + '.fill{height:100%;width:0%;background:#c0392b;transition:width .2s}'
  + '.row{border-top:1px solid #eee;padding:12px 0}'
  + '.row .nm{font-weight:600;word-break:break-all}'
  + '.row .st{color:#555;font-size:14px;margin-top:4px}'
  + '.row .bar{display:block}'
  + '#resumebtn{display:none;margin-top:10px}'
  + 'button:disabled{opacity:.5;cursor:not-allowed}'
  + '.termbtn{background:#c0392b;margin-left:8px}'
  + '#locktip{display:none;color:#c0392b;font-size:14px;margin:8px 0 0}';

const PAGE = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PDF 转 TXT / EPUB</title>
<style>${STYLE}</style>
</head>
<body>
<h1>📄 PDF 转 TXT / EPUB</h1>
<div class="box">
  <form id="f">
    <input type="file" id="fi" accept=".pdf,application/pdf" multiple required>
    <p style="margin:4px 0">输出格式：
      <label><input type="radio" name="fmt" value="txt" checked> TXT（纯文本）</label>
      <label><input type="radio" name="fmt" value="epub"> EPUB（分章节带目录，适合阅读器）</label>
    </p>
    <button type="submit" id="upbtn">上传并转换</button>
  </form>
  <p id="locktip">正在转换中，暂时不能上传新文件。可以等它转完，或点任务旁边的“终止转换”后再上传。</p>
  <p id="overall"></p>
  <div id="list"></div>
  <p class="tip">可以一次选多个文件，自动排队逐个转。上传时网络中断会自动重试（最多 3 次），3 次都失败才会报失败。每一页转完都会存下来：中途出错会自动重试，同一页连错 3 次会暂停并提示，点“继续”从出错页接着转，不用重头来。转换进行中不能再上传新文件；不想转了点任务旁边的红色“终止转换”，会停掉该任务并删掉它的全部文件和缓存。关闭页面将停止转换并清除数据（刷新不影响，转换会继续）。<br>
  有文字层的页直接提取（快）；扫描页自动 OCR 识别中英文（慢）。EPUB 会自动去页眉页码、把硬换行并回自然段、按“第 X 章 / 第 X 条”分章节并生成目录，代码段保留等宽排版。转好后点下载，<b>下载完成文件立刻从服务器删除</b>；1 小时没下载也会自动删。</p>
</div>
<script>
function el(i){return document.getElementById(i);}
var doneCount = 0, totalFiles = 0;
function setOverall(){ if(totalFiles>0) el('overall').textContent = '共 ' + totalFiles + ' 个文件，已完成 ' + doneCount + ' 个。'; }
var rowStates = {};
var serverBusy = false;
function refreshLock(){
  var busy = serverBusy;
  for(var k in rowStates){ if(rowStates[k] === 'converting') busy = true; }
  el('fi').disabled = busy;
  el('upbtn').disabled = busy;
  var rs = document.querySelectorAll('input[name="fmt"]');
  for(var i = 0; i < rs.length; i++) rs[i].disabled = busy;
  el('locktip').style.display = busy ? 'block' : 'none';
}
function busyPoll(){
  fetch('/pdf/busy').then(function(r){ return r.json(); }).then(function(d){
    serverBusy = !!(d && d.converting); refreshLock();
    setTimeout(busyPoll, 1500);
  }).catch(function(){ setTimeout(busyPoll, 2000); });
}
busyPoll();
function sendClose(id){
  var url = '/pdf/pageclosed/' + id;
  try{ if(navigator.sendBeacon){ if(navigator.sendBeacon(url, 'closed')) return; } }catch(e){}
  try{ fetch(url, {method:'POST', keepalive:true, body:'closed'}); }catch(e){}
}
window.addEventListener('pagehide', function(){
  for(var id in rowStates){
    var s = rowStates[id];
    if(s === 'queued' || s === 'converting' || s === 'paused') sendClose(id);
  }
});
function ensureTermBtn(id, actEl, stEl, fillEl){
  var b = actEl.querySelector('.termbtn');
  if(b) return;
  b = document.createElement('button'); b.className = 'termbtn'; b.type = 'button'; b.textContent = '终止转换';
  b.onclick = function(){
    if(!confirm('确定终止这个任务吗？任务文件和缓存会被全部删除。')) return;
    b.disabled = true; b.textContent = '正在终止…';
    fetch('/pdf/cancel/' + id, {method:'POST'}).then(function(r){ return r.json(); }).then(function(d){
      if(d && d.ok){
        rowStates[id] = 'cancelled'; refreshLock();
        stEl.textContent = '🛑 已终止，任务和缓存已删除。';
        fillEl.style.width = '0%';
        actEl.innerHTML = '';
      } else {
        b.disabled = false; b.textContent = '终止转换';
        stEl.textContent = '😕 ' + ((d && d.error) || '终止失败，请重试。');
      }
    }).catch(function(){ b.disabled = false; b.textContent = '终止转换'; });
  };
  actEl.appendChild(b);
}
function dropTermBtn(actEl){ var b = actEl.querySelector('.termbtn'); if(b) b.remove(); }
function rowPoll(id, stEl, fillEl, actEl){
  if(rowStates[id] === 'cancelled') return;
  fetch('/pdf/status/' + id).then(function(r){ return r.json(); }).then(function(s){
    if(rowStates[id] === 'cancelled') return;
    rowStates[id] = s.status; refreshLock();
    if(s.status === 'converting' || s.status === 'queued'){
      ensureTermBtn(id, actEl, stEl, fillEl);
      var doing = s.status === 'queued' ? '排队中' : (s.phase === 'ocr' ? '正在识别扫描页（OCR 较慢）' : '正在转换');
      if(s.total > 0){ var p = Math.round(s.page / s.total * 100); fillEl.style.width = p + '%'; stEl.textContent = doing + '… 第 ' + s.page + ' / ' + s.total + ' 页（' + p + '%）'; }
      else { stEl.textContent = doing + '…'; }
      setTimeout(function(){ rowPoll(id, stEl, fillEl, actEl); }, 800);
    } else if(s.status === 'paused'){
      ensureTermBtn(id, actEl, stEl, fillEl);
      stEl.textContent = '⚠️ ' + s.error;
      var b = document.createElement('button'); b.textContent = '继续';
      b.onclick = function(){ b.remove(); stEl.textContent = '继续转换…'; fetch('/pdf/resume/' + id, {method:'POST'}).then(function(){ rowPoll(id, stEl, fillEl, actEl); }); };
      actEl.appendChild(b);
    } else if(s.status === 'done'){
      dropTermBtn(actEl);
      fillEl.style.width = '100%';
      stEl.textContent = '✅ 转换成功：共 ' + s.pages + ' 页，提取 ' + s.chars + ' 字。';
      var a = document.createElement('a'); a.className = 'dl'; a.href = '/pdf/get/' + id; a.textContent = '⬇ 下载 ' + s.name; actEl.appendChild(a);
      doneCount++; setOverall();
    } else if(s.status === 'error'){
      dropTermBtn(actEl);
      stEl.textContent = '😕 ' + s.error;
    } else {
      dropTermBtn(actEl);
      stEl.textContent = '链接已失效，请重新上传。';
    }
  }).catch(function(){ setTimeout(function(){ rowPoll(id, stEl, fillEl, actEl); }, 1500); });
}
function uploadOne(file, idx){
  var row = document.createElement('div'); row.className = 'row';
  var nm = document.createElement('div'); nm.className = 'nm'; nm.textContent = (idx + 1) + '. ' + file.name;
  var bar = document.createElement('div'); bar.className = 'bar';
  var fill = document.createElement('div'); fill.className = 'fill'; bar.appendChild(fill);
  var st = document.createElement('div'); st.className = 'st'; st.textContent = '等待上传…';
  var act = document.createElement('div');
  row.appendChild(nm); row.appendChild(bar); row.appendChild(st); row.appendChild(act);
  el('list').appendChild(row);
  var MAX_UPLOAD_RETRY = 3; // 上传失败自动重试次数：3 次都失败才报最终失败
  return new Promise(function(resolve){
    var failed = 0;
    function failRetryable(){
      failed++;
      if(failed <= MAX_UPLOAD_RETRY){
        fill.style.width = '0%';
        st.textContent = '上传失败，自动重试中（第 ' + failed + '/' + MAX_UPLOAD_RETRY + ' 次）…';
        setTimeout(tryOnce, 3000);
      } else {
        st.textContent = '😕 上传失败，已自动重试 ' + MAX_UPLOAD_RETRY + ' 次仍不成功，请检查网络后再重新上传。';
        resolve();
      }
    }
    function tryOnce(){
      var xhr = new XMLHttpRequest();
      xhr.open('POST', '/pdf/upload');
      xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
      xhr.upload.onprogress = function(e){
        if(e.lengthComputable){ var p = Math.round(e.loaded / e.total * 100); fill.style.width = p + '%'; st.textContent = '正在上传… ' + p + '%'; }
      };
      xhr.onload = function(){
        if(xhr.status === 409){
          // 转换中锁定不是失败：不重试，立即提示
          var m409 = '正在转换中，请等当前任务转完（或先终止它）再上传。';
          try { var d409 = JSON.parse(xhr.responseText); if(d409 && d409.error) m409 = d409.error; } catch(e){}
          st.textContent = '😕 ' + m409;
          resolve(); return;
        }
        if(xhr.status >= 500){ failRetryable(); return; }
        try {
          var d = JSON.parse(xhr.responseText);
          if(!d.id){ st.textContent = '😕 ' + (d.error || '上传失败。'); resolve(); return; }
          fill.style.width = '0%'; st.textContent = '上传完成，排队转换…';
          rowPoll(d.id, st, fill, act);
          resolve();
        } catch(e){ failRetryable(); }
      };
      xhr.onerror = function(){ failRetryable(); };
      xhr.onabort = function(){ failRetryable(); };
      var fd = new FormData(); fd.append('file', file);
      var checked = document.querySelector('input[name="fmt"]:checked');
      fd.append('format', checked ? checked.value : 'txt');
      xhr.send(fd);
    }
    tryOnce();
  });
}
el('f').addEventListener('submit', function(ev){
  ev.preventDefault();
  var files = el('fi').files;
  if(!files || files.length === 0) return;
  totalFiles = files.length; doneCount = 0; setOverall();
  var chain = Promise.resolve();
  for(var i = 0; i < files.length; i++){
    (function(f, idx){ chain = chain.then(function(){ return uploadOne(f, idx); }); })(files[i], i);
  }
});
</script>
</body>
</html>`;

function statusPage(id) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>正在转换</title>
<style>${STYLE}.bar{display:block}</style>
</head>
<body>
<h1>📄 PDF 转 TXT / EPUB</h1>
<div class="box">
  <div class="bar"><div class="fill" id="fill"></div></div>
  <p id="msg">上传完成，正在转换…</p>
  <p><button id="resumebtn">继续</button><button id="termbtn" class="termbtn" style="display:none">终止转换</button></p>
  <p id="done"></p>
  <p class="tip">关闭本页将停止转换并清除数据（刷新不影响，转换会继续）。</p>
</div>
<script>
${POLL_FN}
poll('${id}');
window.addEventListener('pagehide', function(){ sendClose('${id}'); });
</script>
</body>
</html>`;
}

function errorPage(msg) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>出错了</title></head>
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 16px">
<h1>😕 出错了</h1><p>${msg}</p><p><a href="/pdf">← 返回重新选文件</a></p></body></html>`;
}

// ---------- multipart 拆包 ----------
function extractFile(body, contentType) {
  const m = /boundary=(.+)$/.exec(contentType || '');
  if (!m) return null;
  const boundary = Buffer.from('--' + m[1].trim());
  let start = body.indexOf(boundary);
  while (start !== -1) {
    const headerEnd = body.indexOf('\r\n\r\n', start);
    if (headerEnd === -1) return null;
    const headerBuf = body.subarray(start, headerEnd);
    const header = headerBuf.toString('utf8');
    const dataStart = headerEnd + 4;
    const next = body.indexOf(boundary, dataStart);
    if (next === -1) return null;
    const data = body.subarray(dataStart, next - 2);
    if (/name="file"/.test(header)) {
      let name = 'file.pdf';
      const key = Buffer.from('filename="');
      const ks = headerBuf.indexOf(key);
      if (ks !== -1) {
        const ke = headerBuf.indexOf('"', ks + key.length);
        if (ke !== -1) name = headerBuf.subarray(ks + key.length, ke).toString('utf8');
      }
      return { name, data };
    }
    start = next;
  }
  return null;
}

// 从 multipart 里取一个普通文本字段（如 format）
function extractField(body, contentType, fieldName) {
  const m = /boundary=(.+)$/.exec(contentType || '');
  if (!m) return null;
  const boundary = Buffer.from('--' + m[1].trim());
  let start = body.indexOf(boundary);
  while (start !== -1) {
    const headerEnd = body.indexOf('\r\n\r\n', start);
    if (headerEnd === -1) return null;
    const header = body.subarray(start, headerEnd).toString('utf8');
    const dataStart = headerEnd + 4;
    const next = body.indexOf(boundary, dataStart);
    if (next === -1) return null;
    if (header.includes('name="' + fieldName + '"')) {
      return body.subarray(dataStart, next - 2).toString('utf8').trim();
    }
    start = next;
  }
  return null;
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(PAGE);
    return;
  }

  // 全局状态：有没有任务正在转换（给前端做上传锁定用）
  if (req.method === 'GET' && url.pathname === '/busy') {
    const converting = [...jobs.values()].some((j) => j.status === 'converting');
    return sendJson(res, 200, { converting });
  }

  // 上传：边收边写盘，存下就返回 id，转换排队在后台逐页跑
  if (req.method === 'POST' && url.pathname === '/upload') {
    const isXhr = req.headers['x-requested-with'] === 'XMLHttpRequest';
    // 转换中锁定：有任务在转就拒绝新上传（请求体照常收完丢弃，保证前端能拿到明确提示）
    if ([...jobs.values()].some((j) => j.status === 'converting')) {
      req.on('error', () => {});
      req.resume();
      req.on('end', () => {
        const msg = '正在转换中，请等当前任务转完（或先终止它）再上传。';
        if (isXhr) return sendJson(res, 409, { error: msg });
        res.writeHead(409, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(errorPage(msg));
      });
      return;
    }
    const id = crypto.randomBytes(8).toString('hex');
    const tmpPath = path.join(DIR, id + '.upload');
    activeUploads.add(id);
    const ws = fs.createWriteStream(tmpPath);
    let size = 0, tooBig = false, ended = false;
    // 半截上传立刻清：流一出错/断开就删临时文件，不等清扫
    const dropTmp = () => {
      activeUploads.delete(id);
      try { ws.destroy(); } catch {}
      try { fs.unlinkSync(tmpPath); } catch {}
    };
    ws.on('error', dropTmp);
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_UPLOAD) { tooBig = true; return; }
      ws.write(c);
    });
    req.on('error', dropTmp);
    req.on('close', () => { if (!ended) dropTmp(); });
    req.on('end', () => {
      ended = true;
      ws.end(() => {
        activeUploads.delete(id);
        if (tooBig) {
          try { fs.unlinkSync(tmpPath); } catch {}
          if (isXhr) return sendJson(res, 413, { error: '文件太大了，单个 PDF 上限 300MB。' });
          res.writeHead(413, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end(errorPage('文件太大了，单个 PDF 上限 300MB。'));
        }
        let body;
        try { body = fs.readFileSync(tmpPath); } catch { body = null; }
        try { fs.unlinkSync(tmpPath); } catch {}
        const file = body && extractFile(body, req.headers['content-type']);
        if (!file || file.data.length === 0) {
          if (isXhr) return sendJson(res, 400, { error: '没有收到 PDF 文件。' });
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end(errorPage('没有收到 PDF 文件，请重新选择。'));
        }
        fs.writeFileSync(path.join(DIR, id + '.pdf'), file.data);
        const format = extractField(body, req.headers['content-type'], 'format') === 'epub' ? 'epub' : 'txt';
        const job = { id, status: 'queued', page: 0, total: 0, meta: null, error: null, phase: 'text', ocr: false, srcName: file.name, format, pageClosedAt: null };
        jobs.set(id, job);
        saveJobState(job);
        enqueueJob(id);
        if (isXhr) return sendJson(res, 200, { id });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(statusPage(id));
      });
    });
    return;
  }

  // 页面关闭信号（sendBeacon / fetch keepalive）：给任务打 pageClosedAt 标记，
  // 之后 15 秒内没有该任务的 status 轮询，pageCloseSweep 就按终止流程清掉它（刷新会恢复轮询，不误杀）
  const pm = /^\/pageclosed\/([a-f0-9]{16})$/.exec(url.pathname);
  if (req.method === 'POST' && pm) {
    req.on('error', () => {});
    req.resume();
    req.on('end', () => {
      const job = jobs.get(pm[1]);
      if (job) job.pageClosedAt = Date.now();
      res.writeHead(204);
      res.end();
    });
    return;
  }

  // 终止转换：排队/暂停的立刻删光；正在转的打取消标记，转换循环在当前页结束后删光并退出
  const cm = /^\/cancel\/([a-f0-9]{16})$/.exec(url.pathname);
  if (req.method === 'POST' && cm) {
    const job = jobs.get(cm[1]);
    if (!job) return sendJson(res, 404, { ok: false, error: '任务不存在或已经删掉了。' });
    if (job.status === 'done') return sendJson(res, 400, { ok: false, error: '这个任务已经转完了，不用终止。' });
    if (job.status === 'converting') {
      job.cancelled = true;
      return sendJson(res, 200, { ok: true, pending: true });
    }
    const qi = convQueue.indexOf(job.id);
    if (qi !== -1) convQueue.splice(qi, 1);
    removeJob(job.id);
    jobs.delete(job.id);
    return sendJson(res, 200, { ok: true });
  }

  // 继续（暂停后从出错页续转）
  const rm = /^\/resume\/([a-f0-9]{16})$/.exec(url.pathname);
  if (req.method === 'POST' && rm) {
    const job = jobs.get(rm[1]);
    if (!job) return sendJson(res, 404, { ok: false });
    if (job.status === 'paused') {
      job.status = 'queued';
      job.error = null;
      saveJobState(job);
      enqueueJob(job.id);
    }
    return sendJson(res, 200, { ok: true });
  }

  // 进度查询
  const sm = /^\/status\/([a-f0-9]{16})$/.exec(url.pathname);
  if (req.method === 'GET' && sm) {
    const id = sm[1];
    const job = jobs.get(id);
    if (job) job.pageClosedAt = null; // 有轮询 = 页面还开着，清掉关页标记
    if (!job) {
      const metaPath = path.join(DIR, id + '.json');
      if (fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        return sendJson(res, 200, { status: 'done', pages: meta.pages, chars: meta.chars, name: meta.name });
      }
      return sendJson(res, 404, { status: 'gone' });
    }
    if (job.status === 'done') {
      const prodExt = job.meta && job.meta.format === 'epub' ? '.epub' : '.txt';
      if (!fs.existsSync(path.join(DIR, id + prodExt))) {
        return sendJson(res, 200, { status: 'gone' });
      }
    }
    const out = { status: job.status, page: job.page, total: job.total, phase: job.phase || 'text', ocr: !!job.ocr };
    if (job.status === 'done' && job.meta) Object.assign(out, job.meta);
    if (job.error) out.error = job.error;
    return sendJson(res, 200, out);
  }

  // 下载：发完立刻删
  const gm = /^\/get\/([a-f0-9]{16})$/.exec(url.pathname);
  if (req.method === 'GET' && gm) {
    const id = gm[1];
    const metaPath = path.join(DIR, id + '.json');
    if (!fs.existsSync(metaPath)) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(errorPage('这个链接已经失效：文件已下载并删除，或超过 1 小时被自动清理了。重新上传一次即可。'));
      return;
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const isEpub = meta.format === 'epub';
    const filePath = path.join(DIR, id + (isEpub ? '.epub' : '.txt'));
    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(errorPage('这个链接已经失效：文件已下载并删除，或超过 1 小时被自动清理了。重新上传一次即可。'));
      return;
    }
    res.writeHead(200, {
      'Content-Type': isEpub ? 'application/epub+zip' : 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
      'Content-Length': fs.statSync(filePath).size,
    });
    let done = false;
    const cleanup = () => { if (!done) { done = true; removeJob(id); jobs.delete(id); } };
    res.on('finish', cleanup);
    res.on('close', cleanup);
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`pdf-tool v8.2 启动：http://127.0.0.1:${PORT}`);
  recoverJobs();
});
