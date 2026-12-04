// epub.mjs —— 最小 EPUB 3 构建器（零依赖：手写 ZIP，压缩用 node:zlib）
// 输入：逐页纯文本（现有转换管线的产物）。处理：去页眉页脚/页码 → 段落重排 →
// 章节识别（第 X 章 = 一级标题并切分文件，第 X 条 / 条目 X = 二级标题）→ 代码行包 <pre>。
// 已知限制（v1）：代码块是文字 <pre>，不是原页截图；不含图片。
import zlib from 'node:zlib';
import crypto from 'node:crypto';

// ---------- ZIP 写入（mimetype 必须第一条且不压缩） ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d) {
  const year = Math.max(1980, d.getFullYear());
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

// entries: [{ name, data: Buffer, store?: boolean }]，按给定顺序写入
export function makeZip(entries) {
  const now = dosDateTime(new Date());
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.data);
    const method = e.store ? 0 : 8;
    const payload = e.store ? e.data : zlib.deflateRawSync(e.data, { level: 9 });
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);              // version needed
    local.writeUInt16LE(0x0800, 6);          // UTF-8 文件名
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(now.time, 10);
    local.writeUInt16LE(now.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, payload);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);                // version made by
    cen.writeUInt16LE(20, 6);                // version needed
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(now.time, 12);
    cen.writeUInt16LE(now.date, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(payload.length, 20);
    cen.writeUInt32LE(e.data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }
  const cenBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cenBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cenBuf, end]);
}

// ---------- 文本清洗与结构化 ----------
function escXml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

const RE_PAGE_NUM = /^\s*\d{1,4}\s*$/;                       // 独占一行的页码
const RE_PAGE_MARK = /^--\s*\d+\s*(of|\/)\s*\d+\s*--$/;      // pdf 解析器留下的页标记
const RE_CHAPTER = /^第\s*([0-9一二三四五六七八九十百零]+)\s*章(?:[\s:：、.．]+(.+))?$/;
const RE_ITEM_A = /^第\s*(\d+)\s*条(?:[\s:：、.．]+(.+))?$/;
const RE_ITEM_B = /^条目\s*(\d+)(?:[\s:：、.．]+(.+))?$/;
const RE_PREFACE = /^(前言|序言|后记|参考文献|目录|附录.*)$/;
const SENT_END = /[。！？…][」』”’）)]*$/;                    // 句末标点（一句话说完了）

function headerKey(line) {
  // 页眉页脚比对键：去掉数字（页码会变）、空白和竖线噪声
  return line.replace(/[0-9０-９]/g, '').replace(/[\s　|｜]/g, '');
}

function matchHeading(rawLine) {
  const line = rawLine.replace(/^[|\s]+/, '').replace(/[|\s]+$/, '');
  if (line.length > 40 || /。$/.test(line)) return null;
  let m = RE_CHAPTER.exec(line);
  if (m) {
    const title = (m[2] || '').trim();
    if (title.length > 30 || /。/.test(title)) return null;
    return { level: 1, text: '第 ' + m[1] + ' 章' + (title ? ' ' + title : '') };
  }
  m = RE_ITEM_A.exec(line) || RE_ITEM_B.exec(line);
  if (m) {
    const title = (m[2] || '').trim();
    if (title.length > 32 || /。/.test(title)) return null;
    return { level: 2, text: '第 ' + m[1] + ' 条' + (title ? '：' + title : '') };
  }
  if (line.length <= 20 && RE_PREFACE.test(line)) return { level: 1, text: line };
  return null;
}

function isCodeLine(line) {
  if (/^[\s　]{2,}\S/.test(line)) return true; // 缩进开头
  const t = line.trim();
  if (/^[{}()\[\];,.]+$/.test(t)) return true; // 纯括号/标点行（如单独的 }、});）
  if (/^(public|private|protected|static|final|abstract|class|interface|enum|import|package|return|void|boolean|byte|char|short|int|long|float|double|new|if|else|for|while|do|switch|case|break|continue|try|catch|finally|throw|throws|extends|implements|super|this)\b/.test(t)) return true;
  if (/^@\w+/.test(t) && !/[\u3400-\u9fff]{2,}/.test(t)) return true; // 注解（避开中文列表的 @）
  if (/[{}]\s*$/.test(t) && /[A-Za-z0-9_.)("']/.test(t) && !/[\u3400-\u9fff]{6,}/.test(t)) return true;
  if (/;\s*$/.test(t) && /[A-Za-z]/.test(t) && !/[\u3400-\u9fff]{4,}/.test(t)) return true;
  return false;
}

function isListLine(line) {
  return /^[\s　]*[•・▪·@*\-—–]\s*\S/.test(line) || /^[\s　]*(\d{1,2}[.、)]|（\d{1,2}）)\s*\S/.test(line);
}

// 逐页文本 → 块序列：{type:'h1'|'h2'|'p'|'pre'|'list', text}
export function pagesToBlocks(pages) {
  const pageLines = pages.map((p) => String(p).split(/\r?\n/));
  // 页眉页脚：统计每页首/尾非空行的比对键，重复够多就整批删
  const headKeys = new Map(), tailKeys = new Map();
  const bump = (map, k) => { if (k) map.set(k, (map.get(k) || 0) + 1); };
  for (const lines of pageLines) {
    const ne = lines.filter((l) => l.trim());
    if (ne.length) { bump(headKeys, headerKey(ne[0])); bump(tailKeys, headerKey(ne[ne.length - 1])); }
  }
  const threshold = Math.max(2, Math.ceil(pageLines.length * 0.3));
  const headSet = new Set([...headKeys].filter(([, n]) => pageLines.length >= 3 && n >= threshold).map(([k]) => k));
  const tailSet = new Set([...tailKeys].filter(([, n]) => pageLines.length >= 3 && n >= threshold).map(([k]) => k));

  // 拉平成一行流（页界不插空行，让跨页段落能接上）
  const stream = [];
  for (const lines of pageLines) {
    let firstDone = false, lastIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) { if (lines[i].trim()) { lastIdx = i; break; } }
    lines.forEach((raw, i) => {
      const t = raw.trim();
      if (t && !firstDone) {
        firstDone = true;
        if (headSet.has(headerKey(raw))) return;
      }
      if (i === lastIdx && t && tailSet.has(headerKey(raw))) return;
      if (t && RE_PAGE_NUM.test(t)) return;
      if (t && RE_PAGE_MARK.test(t)) return;
      stream.push(raw);
    });
    // 页与页之间如果上一页末行明显没说完，靠重排规则自然衔接
  }

  const blocks = [];
  let para = '';
  const flushPara = () => { if (para) { blocks.push({ type: 'p', text: para }); para = ''; } };
  const joinLine = (buf, line) => {
    if (!buf) return line;
    const cjkJoin = /[\u3400-\u9fff]$/.test(buf) || /^[\u3400-\u9fff]/.test(line);
    return buf + (cjkJoin ? '' : ' ') + line;
  };

  let i = 0;
  while (i < stream.length) {
    const raw = stream[i];
    const line = raw.trim();
    if (!line) { flushPara(); i++; continue; }
    const h = matchHeading(raw);
    if (h) {
      flushPara();
      blocks.push({ type: h.level === 1 ? 'h1' : 'h2', text: h.text });
      i++; continue;
    }
    if (isCodeLine(raw)) {
      flushPara();
      const code = [];
      while (i < stream.length) {
        const r = stream[i];
        if (r.trim() && isCodeLine(r)) { code.push(r.replace(/\s+$/, '')); i++; continue; }
        if (!r.trim()) {
          // 代码块里的空行：后面还接着代码行才保留
          let j = i + 1;
          while (j < stream.length && !stream[j].trim()) j++;
          if (j < stream.length && isCodeLine(stream[j])) { code.push(''); i++; continue; }
        }
        break;
      }
      while (code.length && code[code.length - 1] === '') code.pop();
      if (code.length) blocks.push({ type: 'pre', text: code.join('\n') });
      continue;
    }
    if (isListLine(raw)) {
      flushPara();
      blocks.push({ type: 'list', text: line });
      i++; continue;
    }
    // 正文行：全角缩进开头视为新段落（CSS 会统一加首行缩进，这里去掉原缩进）
    const bodyLine = line.replace(/^　+/, '');
    if (/^　/.test(raw) && para) flushPara();
    para = joinLine(para, bodyLine);
    if (SENT_END.test(bodyLine)) flushPara();
    i++;
  }
  flushPara();
  return blocks;
}

// ---------- XHTML / OPF / NCX 生成 ----------
const CSS = [
  'body{font-family:"Songti SC","STSong","SimSun",serif;line-height:1.9;margin:5%;color:#1a1a1a}',
  'h1{font-size:1.5em;text-align:center;line-height:1.5;margin:1.2em 0 1em;page-break-before:always}',
  'h1.booktitle{page-break-before:avoid}',
  'h2{font-size:1.2em;line-height:1.5;margin:1.4em 0 .7em}',
  'p{text-indent:2em;margin:0 0 .55em;text-align:justify}',
  'p.list{text-indent:0;margin-left:1em}',
  'pre{font-family:"Courier New",monospace;font-size:.82em;line-height:1.55;background:#f4f4f4;border:1px solid #ddd;border-radius:4px;padding:.7em .9em;white-space:pre-wrap;word-wrap:break-word}',
].join('\n');

function sectionXhtml(title, blocks, showBookTitle) {
  const out = [];
  out.push('<?xml version="1.0" encoding="utf-8"?>');
  out.push('<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh" lang="zh">');
  out.push('<head><title>' + escXml(title) + '</title><link rel="stylesheet" type="text/css" href="style.css"/></head>');
  out.push('<body>');
  if (showBookTitle) out.push('<h1 class="booktitle">' + escXml(title) + '</h1>');
  for (const b of blocks) {
    if (b.type === 'h1') out.push('<h1>' + escXml(b.text) + '</h1>');
    else if (b.type === 'h2') out.push('<h2 id="' + b.anchor + '">' + escXml(b.text) + '</h2>');
    else if (b.type === 'pre') out.push('<pre>' + escXml(b.text) + '</pre>');
    else if (b.type === 'list') out.push('<p class="list">' + escXml(b.text) + '</p>');
    else out.push('<p>' + escXml(b.text) + '</p>');
  }
  out.push('</body></html>');
  return out.join('\n');
}

export function buildEpub({ title, pages }) {
  const bookTitle = (title || '未命名').trim() || '未命名';
  const blocks = pagesToBlocks(pages);
  // 按 h1 切分章节；第一个 h1 之前的内容算卷首
  const sections = [];
  let cur = { title: bookTitle, blocks: [], fromH1: false };
  sections.push(cur);
  let anchorN = 0;
  for (const b of blocks) {
    if (b.type === 'h1') {
      cur = { title: b.text, blocks: [b], fromH1: true };
      sections.push(cur);
    } else {
      if (b.type === 'h2') b.anchor = 'h2-' + (++anchorN);
      cur.blocks.push(b);
    }
  }
  // 卷首一点内容都没有（书一上来就是第一章）就丢掉空卷首
  const usable = sections.filter((s, idx) => idx !== 0 || s.blocks.length > 0 || !sections[1]);
  usable.forEach((s, idx) => { s.file = 'section' + String(idx + 1).padStart(4, '0') + '.xhtml'; });

  const uuid = 'urn:uuid:' + crypto.randomUUID();
  const modified = new Date().toISOString().replace(/\.\d+Z$/, 'Z');

  const manifest = [
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="css" href="style.css" media-type="text/css"/>',
    ...usable.map((s, idx) => '<item id="sec' + (idx + 1) + '" href="' + s.file + '" media-type="application/xhtml+xml"/>'),
  ];
  const spine = usable.map((s, idx) => '<itemref idref="sec' + (idx + 1) + '"/>');
  const opf = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0">',
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">',
    '<dc:identifier id="bookid">' + uuid + '</dc:identifier>',
    '<dc:title>' + escXml(bookTitle) + '</dc:title>',
    '<dc:language>zh</dc:language>',
    '<meta property="dcterms:modified">' + modified + '</meta>',
    '</metadata>',
    '<manifest>' + manifest.join('') + '</manifest>',
    '<spine toc="ncx">' + spine.join('') + '</spine>',
    '</package>',
  ].join('\n');

  // NCX：章节一级，条目二级嵌套
  let playOrder = 0;
  const navPoints = [];
  for (const s of usable) {
    playOrder++;
    const h2s = s.blocks.filter((b) => b.type === 'h2');
    let inner = '';
    for (const h of h2s) {
      playOrder++;
      inner += '<navPoint id="np-' + playOrder + '" playOrder="' + playOrder + '"><navLabel><text>' + escXml(h.text) + '</text></navLabel><content src="' + s.file + '#' + h.anchor + '"/></navPoint>';
    }
    navPoints.push('<navPoint id="np-' + playOrder + '" playOrder="' + playOrder + '"><navLabel><text>' + escXml(s.title) + '</text></navLabel><content src="' + s.file + '"/>' + inner + '</navPoint>');
  }
  const ncx = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">',
    '<head><meta name="dtb:uid" content="' + uuid + '"/><meta name="dtb:depth" content="2"/><meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head>',
    '<docTitle><text>' + escXml(bookTitle) + '</text></docTitle>',
    '<navMap>' + navPoints.join('') + '</navMap>',
    '</ncx>',
  ].join('\n');

  const navItems = usable.map((s) => {
    const h2s = s.blocks.filter((b) => b.type === 'h2');
    const sub = h2s.length ? '<ol>' + h2s.map((h) => '<li><a href="' + s.file + '#' + h.anchor + '">' + escXml(h.text) + '</a></li>').join('') + '</ol>' : '';
    return '<li><a href="' + s.file + '">' + escXml(s.title) + '</a>' + sub + '</li>';
  });
  const nav = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh" lang="zh">',
    '<head><title>目录</title><link rel="stylesheet" type="text/css" href="style.css"/></head>',
    '<body><nav epub:type="toc"><h1>目录</h1><ol>' + navItems.join('') + '</ol></nav></body></html>',
  ].join('\n');

  const container = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">',
    '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>',
    '</container>',
  ].join('\n');

  const entries = [
    { name: 'mimetype', data: Buffer.from('application/epub+zip', 'ascii'), store: true },
    { name: 'META-INF/container.xml', data: Buffer.from(container, 'utf8') },
    { name: 'OEBPS/content.opf', data: Buffer.from(opf, 'utf8') },
    { name: 'OEBPS/toc.ncx', data: Buffer.from(ncx, 'utf8') },
    { name: 'OEBPS/nav.xhtml', data: Buffer.from(nav, 'utf8') },
    { name: 'OEBPS/style.css', data: Buffer.from(CSS, 'utf8') },
    ...usable.map((s, idx) => ({
      name: 'OEBPS/' + s.file,
      data: Buffer.from(sectionXhtml(s.title, s.blocks, idx === 0 && !s.fromH1), 'utf8'),
    })),
  ];
  return makeZip(entries);
}
