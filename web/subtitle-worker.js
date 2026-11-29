/* 本地影片字幕提取 Worker
 *
 * 为什么需要它：浏览器 <video> 不会渲染 MKV 里封装的字幕轨，而「打开电脑本地文件」
 * 模式下服务器根本看不到这个文件。所以只能让浏览器自己读 File 的字节、解析容器，
 * 把文本字幕抽出来，再交给页面（页面会顺手回传给服务器，让 AI 也能读到）。
 *
 * 支持：
 *   - Matroska / WebM：S_TEXT/UTF8、S_TEXT/ASS、S_TEXT/SSA、S_TEXT/WEBVTT 文本轨；
 *   - MP4 / M4V / MOV：tx3g（mov_text）字幕轨。
 * 不支持（那是图片，只能 OCR）：
 *   - PGS / VobSub / DVB 位图字幕。
 *
 * 读文件的方式是 Blob.slice：只读需要的字节，视频数据基本跳过。
 */
"use strict";

const MAX_CUES = 200000;
const MAX_TRACKS_BYTES = 4 * 1024 * 1024;
const MAX_MOOV_BYTES = 64 * 1024 * 1024;
const MAX_SAMPLE_BYTES = 4 * 1024 * 1024;
const DEFAULT_CUE_MS = 4000;

const ID = {
  EBML: 0x1a45dfa3,
  SEGMENT: 0x18538067,
  TRACKS: 0x1654ae6b,
  CLUSTER: 0x1f43b675,
  TRACK_ENTRY: 0xae,
  TRACK_NUMBER: 0xd7,
  TRACK_TYPE: 0x83,
  CODEC_ID: 0x86,
  LANGUAGE: 0x22b59c,
  NAME: 0x536e,
  FLAG_DEFAULT: 0x88,
  FLAG_FORCED: 0x55aa,
  TIMESTAMP: 0xe7,
  SIMPLE_BLOCK: 0xa3,
  BLOCK_GROUP: 0xa0,
  BLOCK: 0xa1,
  BLOCK_DURATION: 0x9b,
};

const TEXT_CODECS = new Set(["S_TEXT/UTF8", "S_TEXT/WEBVTT", "S_TEXT/USF"]);
const ASS_CODECS = new Set(["S_TEXT/ASS", "S_TEXT/SSA"]);
const BITMAP_CODECS = new Set([
  "S_HDMV/PGS",
  "S_VOBSUB",
  "S_DVBSUB",
  "S_IMAGE/BMP",
]);

const ZH_LANGS = new Set([
  "chi", "zho", "zh", "zh-cn", "zh-hans", "zh-hant", "chs", "cht",
  "sc", "tc", "cn", "chinese", "中文", "简体", "繁体", "中字",
]);

const decoder = new TextDecoder("utf-8");

// ---------------------------------------------------------------- 字节工具

class FileSource {
  constructor(file) {
    this.file = file;
    this.size = file.size || 0;
  }

  async read(offset, length) {
    const start = Math.max(0, Math.min(Number(offset) || 0, this.size));
    const stop = Math.max(start, Math.min(this.size, start + (Number(length) || 0)));
    if (stop <= start) return new Uint8Array(0);
    const buffer = await this.file.slice(start, stop).arrayBuffer();
    return new Uint8Array(buffer);
  }
}

function readU8(buf, pos) {
  return pos >= 0 && pos < buf.length ? buf[pos] : 0;
}

function toUint(buf) {
  let value = 0;
  for (let i = 0; i < buf.length; i += 1) value = value * 256 + buf[i];
  return value;
}

function toStr(buf) {
  return decoder.decode(buf).replace(/\0+$/g, "");
}

function readU16(buf, pos) {
  return (readU8(buf, pos) << 8) | readU8(buf, pos + 1);
}

function readU32(buf, pos) {
  return (
    readU8(buf, pos) * 16777216 +
    (readU8(buf, pos + 1) << 16) +
    (readU8(buf, pos + 2) << 8) +
    readU8(buf, pos + 3)
  );
}

function readU64(buf, pos) {
  return readU32(buf, pos) * 4294967296 + readU32(buf, pos + 4);
}

function idLength(first) {
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && !(first & mask)) {
    mask >>= 1;
    len += 1;
  }
  return len <= 4 ? len : 4;
}

function readId(buf, pos) {
  if (!buf || pos >= buf.length) return null;
  const len = idLength(buf[pos]);
  if (pos + len > buf.length) return null;
  let value = 0;
  for (let i = 0; i < len; i += 1) value = value * 256 + buf[pos + i];
  return { value, len };
}

function readVint(buf, pos) {
  if (!buf || pos >= buf.length) return null;
  const first = buf[pos];
  if (!first) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && !(first & mask)) {
    mask >>= 1;
    len += 1;
  }
  if (len > 8 || pos + len > buf.length) return null;
  let value = first & (mask - 1);
  for (let i = 1; i < len; i += 1) value = value * 256 + buf[pos + i];
  const unknown = value === Math.pow(2, 7 * len) - 1;
  return { value, len, unknown };
}

// ---------------------------------------------------------------- 通用

function makeResult(cues, track, tracks, reason) {
  const list = [];
  let previous = null;
  for (const cue of cues) {
    if (!cue || !cue.text) continue;
    let end = cue.endMs;
    if (!end || end <= cue.startMs) end = cue.startMs + DEFAULT_CUE_MS;
    if (previous && (!cue.endMs || cue.endMs <= cue.startMs)) {
      if (cue.startMs > previous.startMs) previous.endMs = cue.startMs;
    }
    if (end - cue.startMs < 500) end = cue.startMs + 500;
    if (end - cue.startMs > 10000) end = cue.startMs + 10000;
    const item = { s: cue.startMs / 1000, e: end / 1000, t: cue.text };
    if (previous && item.t === previous.t && Math.abs(item.s - previous.s) < 0.35) {
      previous.e = Math.max(previous.e, item.e);
      continue;
    }
    list.push(item);
    previous = item;
    if (list.length >= MAX_CUES) break;
  }
  list.sort((a, b) => a.s - b.s);
  return { cues: list, track: track || null, tracks: tracks || [], reason: reason || "" };
}

function cleanText(text) {
  if (!text) return "";
  return String(text)
    .replace(/\\N/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\h/g, " ")
    .replace(/\{[^}]*\}/g, "")
    .replace(/<[^>]{1,120}>/g, "")
    .replace(/\r\n|\r/g, "\n")
    .replace(/[ \t\u3000]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function scoreTrack(track) {
  let score = 0;
  if (ZH_LANGS.has(String(track.language || "").toLowerCase())) score -= 10;
  if (/中|简|繁|chi|chs|cht/i.test(track.title || "")) score -= 4;
  if (track.isDefault) score -= 2;
  if (track.forced) score += 3;
  if (/utf8|subrip|srt/i.test(track.codec || "")) score -= 1;
  return score;
}

function pickTrack(tracks) {
  const text = tracks.filter((track) => track.text && !track.bitmap);
  if (!text.length) return null;
  return text.slice().sort((a, b) => scoreTrack(a) - scoreTrack(b))[0];
}

// ---------------------------------------------------------------- Matroska

async function readHeaderAt(src, pos, end) {
  if (pos + 2 > end) return null;
  const length = Math.min(12, end - pos);
  const buf = await src.read(pos, length);
  if (buf.length < 2) return null;
  const id = readId(buf, 0);
  if (!id) return null;
  const size = readVint(buf, id.len);
  if (!size) return null;
  return {
    id: id.value,
    size: size.unknown ? -1 : size.value,
    header: id.len + size.len,
    start: pos + id.len + size.len,
  };
}

async function readElement(src, header, limit) {
  const max = Math.min(header.size < 0 ? limit : header.size, limit);
  if (max <= 0) return new Uint8Array(0);
  return src.read(header.start, max);
}

async function parseTracks(src, start, end, progress) {
  const tracks = [];
  let pos = start;
  while (pos < end) {
    const item = await readHeaderAt(src, pos, end);
    if (!item) break;
    const bodyEnd = item.size < 0 ? end : Math.min(end, item.start + item.size);
    if (item.id === ID.TRACK_ENTRY) {
      if (item.size > 0 && item.size <= 65536) {
        const data = await src.read(item.start, item.size);
        const track = parseTrackEntry(data);
        if (track) tracks.push(track);
      }
    }
    if (item.size < 0) break;
    pos = bodyEnd;
    progress?.(pos / Math.max(1, end));
  }
  return tracks;
}

function parseTrackEntry(data) {
  const track = {
    number: 0,
    type: 0,
    codec: "",
    language: "",
    title: "",
    isDefault: false,
    forced: false,
  };
  let pos = 0;
  while (pos < data.length) {
    const id = readId(data, pos);
    if (!id) break;
    const size = readVint(data, pos + id.len);
    if (!size) break;
    const bodyStart = pos + id.len + size.len;
    const bodyEnd = Math.min(data.length, bodyStart + size.value);
    const body = data.subarray(bodyStart, bodyEnd);
    if (id.value === ID.TRACK_NUMBER) track.number = toUint(body);
    else if (id.value === ID.TRACK_TYPE) track.type = toUint(body);
    else if (id.value === ID.CODEC_ID) track.codec = toStr(body);
    else if (id.value === ID.LANGUAGE) track.language = toStr(body);
    else if (id.value === ID.NAME) track.title = toStr(body);
    else if (id.value === ID.FLAG_DEFAULT) track.isDefault = toUint(body) !== 0;
    else if (id.value === ID.FLAG_FORCED) track.forced = toUint(body) !== 0;
    if (size.value <= 0) break;
    pos = bodyEnd;
  }
  if (track.type !== 0x11) return null; // 0x11 = 字幕轨
  const codec = track.codec.toUpperCase();
  track.bitmap = BITMAP_CODECS.has(codec);
  track.text = !track.bitmap && (TEXT_CODECS.has(codec) || ASS_CODECS.has(codec));
  track.ass = ASS_CODECS.has(codec);
  return track;
}

/** Block / SimpleBlock 的公共头：轨道号 vint + 相对时间 int16 + flags。 */
function parseBlockHeader(buf) {
  const track = readVint(buf, 0);
  if (!track) return null;
  const pos = track.len;
  if (buf.length < pos + 3) return null;
  let relative = (readU8(buf, pos) << 8) | readU8(buf, pos + 1);
  if (relative & 0x8000) relative -= 0x10000;
  const flags = readU8(buf, pos + 2);
  return { track: track.value, relative, lacing: (flags >> 1) & 0x03, offset: pos + 3 };
}

async function parseCluster(src, start, end, wanted, cues, progress) {
  let pos = start;
  let clusterTime = 0;
  while (pos < end) {
    const header = await readHeaderAt(src, pos, end);
    if (!header) break;
    const bodyEnd = header.size < 0 ? end : Math.min(end, header.start + header.size);
    if (header.id === ID.TIMESTAMP) {
      const data = await src.read(header.start, Math.min(8, header.size));
      clusterTime = toUint(data);
    } else if (header.id === ID.SIMPLE_BLOCK) {
      await handleBlock(src, header.start, header.size, wanted, cues, clusterTime);
    } else if (header.id === ID.BLOCK_GROUP) {
      await handleBlockGroup(src, header.start, header.size, wanted, cues, clusterTime);
    }
    if (header.size < 0) break;
    pos = bodyEnd;
    progress?.(pos / Math.max(1, end));
  }
  return cues;
}

async function handleBlock(src, start, size, wanted, cues, clusterTime) {
  if (size <= 0) return;
  const head = await src.read(start, Math.min(16, size));
  const block = parseBlockHeader(head);
  if (!block || block.lacing !== 0) return;
  if (block.track !== wanted.number) return;
  const textLength = size - block.offset;
  if (textLength <= 0 || textLength > 65536) return;
  const body = await src.read(start + block.offset, textLength);
  pushCue(cues, clusterTime + block.relative, body, wanted, 0);
}

async function handleBlockGroup(src, start, size, wanted, cues, clusterTime) {
  let pos = start;
  const end = start + size;
  let duration = 0;
  let relative = 0;
  let hasBlock = false;
  let blockText = null;
  while (pos < end) {
    const header = await readHeaderAt(src, pos, end);
    if (!header) break;
    const bodyEnd = header.size < 0 ? end : Math.min(end, header.start + header.size);
    if (header.id === ID.BLOCK) {
      const head = await src.read(header.start, Math.min(16, header.size));
      const block = parseBlockHeader(head);
      if (block && block.track === wanted.number && block.lacing === 0) {
        hasBlock = true;
        relative = block.relative;
        const textLength = header.size - block.offset;
        if (textLength > 0 && textLength <= 65536) {
          blockText = await src.read(header.start + block.offset, textLength);
        }
      }
    } else if (header.id === ID.BLOCK_DURATION) {
      const data = await src.read(header.start, Math.min(8, header.size));
      duration = toUint(data);
    }
    if (header.size < 0) break;
    pos = bodyEnd;
  }
  if (hasBlock && blockText) {
    pushCue(cues, clusterTime + relative, blockText, wanted, duration);
  }
}

function pushCue(cues, timeMs, body, track, duration) {
  let text = toStr(body);
  if (track.ass) {
    const parts = text.split(",");
    text = parts.length > 8 ? parts.slice(8).join(",") : text;
  }
  const cleaned = cleanText(text);
  if (!cleaned) return;
  cues.push({
    startMs: Math.max(0, Math.round(timeMs)),
    endMs: duration > 0 ? Math.max(0, Math.round(timeMs + duration)) : 0,
    text: cleaned,
  });
}

async function extractMkv(file, onProgress) {
  const src = new FileSource(file);
  const size = src.size;
  const first = await readHeaderAt(src, 0, size);
  if (!first || first.id !== ID.EBML) {
    return makeResult([], null, [], "这个文件不像是 MKV（缺 EBML 头）");
  }
  let pos = first.size < 0 ? size : Math.min(size, first.start + first.size);
  let segment = null;
  let guard = 0;
  while (pos < size && guard < 64) {
    guard += 1;
    const header = await readHeaderAt(src, pos, size);
    if (!header) break;
    if (header.id === ID.SEGMENT) {
      segment = header;
      break;
    }
    if (header.size < 0) break;
    pos = header.start + header.size;
  }
  if (!segment) return makeResult([], null, [], "找不到 MKV 的 Segment");

  const segEnd = segment.size < 0 ? size : Math.min(size, segment.start + segment.size);
  let tracks = [];
  const cues = [];
  let wanted = null;
  pos = segment.start;
  guard = 0;

  while (pos < segEnd && guard < 1000000) {
    guard += 1;
    const header = await readHeaderAt(src, pos, segEnd);
    if (!header) break;
    const bodyEnd = header.size < 0 ? segEnd : Math.min(segEnd, header.start + header.size);
    if (header.id === ID.TRACKS) {
      if (header.size > 0 && header.size <= MAX_TRACKS_BYTES) {
        tracks = await parseTracks(src, header.start, bodyEnd);
        wanted = pickTrack(tracks);
        if (!wanted) {
          const bitmaps = tracks.filter((track) => track.bitmap);
          onProgress?.(1);
          return makeResult(
            [],
            null,
            tracks,
            bitmaps.length
              ? "内嵌的是图片字幕（PGS / VobSub），提取不出文本"
              : "文件里没有文本字幕轨"
          );
        }
      }
    } else if (header.id === ID.CLUSTER && wanted) {
      if (cues.length < MAX_CUES) {
        await parseCluster(src, header.start, bodyEnd, wanted, cues, (ratio) =>
          onProgress?.(Math.min(1, 0.05 + ratio * 0.95))
        );
      }
    }
    if (header.size < 0) break;
    pos = bodyEnd;
    onProgress?.(Math.min(1, pos / Math.max(1, segEnd)));
  }

  if (!wanted) return makeResult([], null, tracks, "没有找到字幕轨");
  return makeResult(cues, publicTrack(wanted), tracks.map(publicTrack), "");
}

function publicTrack(track) {
  return {
    index: track.number,
    codec: track.codec,
    language: track.language,
    title: track.title,
    bitmap: Boolean(track.bitmap),
    text: Boolean(track.text),
    forced: Boolean(track.forced),
    isDefault: Boolean(track.isDefault),
  };
}

// ---------------------------------------------------------------- MP4

function* boxes(buf, start, end) {
  let pos = start;
  let guard = 0;
  while (pos + 8 <= end && guard < 100000) {
    guard += 1;
    let size = readU32(buf, pos);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    let header = 8;
    if (size === 1) {
      if (pos + 16 > end) return;
      size = readU64(buf, pos + 8);
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header || pos + size > end) return;
    yield { type, start: pos + header, end: pos + size };
    pos += size;
  }
}

function findBox(buf, start, end, type) {
  for (const box of boxes(buf, start, end)) {
    if (box.type === type) return box;
  }
  return null;
}

function readTimescale(buf, mdhd) {
  const version = readU8(buf, mdhd.start);
  const base = mdhd.start + 4;
  const timescale = version === 1 ? readU32(buf, base + 16) : readU32(buf, base + 8);
  return timescale > 0 ? timescale : 1000;
}

function parseStbl(buf, stbl) {
  const stsd = findBox(buf, stbl.start, stbl.end, "stsd");
  const stts = findBox(buf, stbl.start, stbl.end, "stts");
  const stsc = findBox(buf, stbl.start, stbl.end, "stsc");
  const stsz = findBox(buf, stbl.start, stbl.end, "stsz");
  const stco = findBox(buf, stbl.start, stbl.end, "stco");
  const co64 = findBox(buf, stbl.start, stbl.end, "co64");
  if (!stsd || !stts || !stsc || !stsz) return null;

  // stsd：version/flags(4) + entry_count(4) + 第一个 sample entry（size + type）
  const entryType = String.fromCharCode(
    readU8(buf, stsd.start + 12),
    readU8(buf, stsd.start + 13),
    readU8(buf, stsd.start + 14),
    readU8(buf, stsd.start + 15)
  );
  if (entryType !== "tx3g" && entryType !== "text") return null;

  const sampleSizes = [];
  const uniform = readU32(buf, stsz.start + 4);
  const count = readU32(buf, stsz.start + 8);
  if (count <= 0 || count > 200000) return null;
  if (uniform > 0) {
    for (let i = 0; i < count; i += 1) sampleSizes.push(uniform);
  } else {
    for (let i = 0; i < count; i += 1) {
      sampleSizes.push(readU32(buf, stsz.start + 12 + i * 4));
    }
  }

  const deltas = [];
  const sttsCount = readU32(buf, stts.start + 4);
  for (let i = 0; i < sttsCount; i += 1) {
    const repeat = readU32(buf, stts.start + 8 + i * 8);
    const delta = readU32(buf, stts.start + 12 + i * 8);
    for (let j = 0; j < repeat && deltas.length < count; j += 1) deltas.push(delta);
  }
  while (deltas.length < count) deltas.push(deltas.length ? deltas[deltas.length - 1] : 1000);

  const chunkOffsets = [];
  if (stco) {
    const total = readU32(buf, stco.start + 4);
    for (let i = 0; i < total; i += 1) chunkOffsets.push(readU32(buf, stco.start + 8 + i * 4));
  } else if (co64) {
    const total = readU32(buf, co64.start + 4);
    for (let i = 0; i < total; i += 1) chunkOffsets.push(readU64(buf, co64.start + 8 + i * 8));
  }
  if (!chunkOffsets.length) return null;

  const stscEntries = [];
  const stscCount = readU32(buf, stsc.start + 4);
  for (let i = 0; i < stscCount; i += 1) {
    stscEntries.push({
      firstChunk: readU32(buf, stsc.start + 8 + i * 12),
      perChunk: readU32(buf, stsc.start + 12 + i * 12),
    });
  }
  if (!stscEntries.length) return null;

  const offsets = [];
  let sampleIndex = 0;
  for (let chunk = 1; chunk <= chunkOffsets.length && sampleIndex < count; chunk += 1) {
    let perChunk = stscEntries[0].perChunk;
    for (const entry of stscEntries) {
      if (entry.firstChunk <= chunk) perChunk = entry.perChunk;
    }
    let offset = chunkOffsets[chunk - 1];
    for (let i = 0; i < perChunk && sampleIndex < count; i += 1) {
      offsets[sampleIndex] = offset;
      offset += sampleSizes[sampleIndex];
      sampleIndex += 1;
    }
  }

  return { sampleSizes, deltas, offsets, entryType };
}

async function extractMp4(file, onProgress) {
  const src = new FileSource(file);
  const size = src.size;
  let pos = 0;
  let moov = null;
  let guard = 0;
  while (pos + 8 <= size && guard < 10000) {
    guard += 1;
    const head = await src.read(pos, 16);
    if (head.length < 8) break;
    let boxSize = readU32(head, 0);
    const type = String.fromCharCode(head[4], head[5], head[6], head[7]);
    let header = 8;
    if (boxSize === 1) {
      if (head.length < 16) break;
      boxSize = readU64(head, 8);
      header = 16;
    } else if (boxSize === 0) {
      boxSize = size - pos;
    }
    if (boxSize < header) break;
    if (type === "moov") {
      moov = { start: pos + header, end: Math.min(size, pos + boxSize) };
      break;
    }
    pos += boxSize;
    onProgress?.((pos / Math.max(1, size)) * 0.3);
  }
  if (!moov) return makeResult([], null, [], "这个 MP4 找不到 moov（文件可能不完整）");
  const length = moov.end - moov.start;
  if (length <= 0 || length > MAX_MOOV_BYTES) {
    return makeResult([], null, [], "MP4 的 moov 太大或损坏");
  }
  const data = await src.read(moov.start, length);

  const tracks = [];
  for (const trak of boxes(data, 0, data.length)) {
    if (trak.type !== "trak") continue;
    const mdia = findBox(data, trak.start, trak.end, "mdia");
    if (!mdia) continue;
    const hdlr = findBox(data, mdia.start, mdia.end, "hdlr");
    if (!hdlr) continue;
    const handler = String.fromCharCode(
      readU8(data, hdlr.start + 8),
      readU8(data, hdlr.start + 9),
      readU8(data, hdlr.start + 10),
      readU8(data, hdlr.start + 11)
    );
    if (handler !== "sbtl" && handler !== "text" && handler !== "subp") continue;
    const mdhd = findBox(data, mdia.start, mdia.end, "mdhd");
    const timescale = mdhd ? readTimescale(data, mdhd) : 1000;
    const minf = findBox(data, mdia.start, mdia.end, "minf");
    if (!minf) continue;
    const stbl = findBox(data, minf.start, minf.end, "stbl");
    if (!stbl) continue;
    const table = parseStbl(data, stbl);
    if (!table) continue;
    tracks.push({ handler, timescale, ...table });
  }

  if (!tracks.length) {
    return makeResult([], null, [], "MP4 里没有 mov_text 字幕轨");
  }
  const track = tracks[0];
  const cues = [];
  let time = 0;
  for (let i = 0; i < track.sampleSizes.length && cues.length < MAX_CUES; i += 1) {
    const sampleSize = track.sampleSizes[i];
    const duration = track.deltas[i] || 0;
    const startSeconds = time / track.timescale;
    time += duration;
    const endSeconds = time / track.timescale;
    if (!sampleSize || sampleSize > MAX_SAMPLE_BYTES) continue;
    const offset = track.offsets[i];
    if (offset === undefined) continue;
    const sample = await src.read(offset, sampleSize);
    if (sample.length < 3) continue;
    const textLength = readU16(sample, 0);
    const body = sample.subarray(2, Math.min(sample.length, 2 + textLength));
    const text = cleanText(toStr(body));
    if (!text) continue;
    cues.push({
      startMs: Math.round(startSeconds * 1000),
      endMs: Math.round(endSeconds * 1000),
      text,
    });
    if (i % 200 === 0) onProgress?.(Math.min(1, i / track.sampleSizes.length));
  }
  onProgress?.(1);
  return makeResult(cues, null, [], "");
}

// ---------------------------------------------------------------- 入口

async function extractFromFile(file, onProgress) {
  const name = String((file && file.name) || "").toLowerCase();
  const dot = name.lastIndexOf(".");
  const suffix = dot >= 0 ? name.slice(dot) : "";
  if (!file || !file.size) return makeResult([], null, [], "文件是空的");
  if ([".mkv", ".mkm", ".webm"].includes(suffix)) return extractMkv(file, onProgress);
  if ([".mp4", ".m4v", ".mov"].includes(suffix)) return extractMp4(file, onProgress);
  return makeResult([], null, [], `暂不支持 ${suffix || "这种"} 格式，请手动加载字幕文件`);
}

function cuesToSrt(cues) {
  const clock = (seconds) => {
    const ms = Math.max(0, Math.round(seconds * 1000));
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const milli = ms % 1000;
    const pad = (value, width) => String(value).padStart(width, "0");
    return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(milli, 3)}`;
  };
  const lines = [];
  cues.forEach((cue, index) => {
    lines.push(String(index + 1));
    lines.push(`${clock(cue.s)} --> ${clock(cue.e)}`);
    lines.push(cue.t);
    lines.push("");
  });
  return lines.join("\n");
}

// 页面（普通 <script>）里用 Worker 加载；Node 里跑测试时导出函数。
if (typeof self !== "undefined" && typeof self.postMessage === "function") {
  self.onmessage = async (event) => {
    const data = event.data || {};
    if (data.type !== "extract") return;
    const id = data.id;
    try {
      const result = await extractFromFile(data.file, (ratio) => {
        const percent = Math.round(Math.max(0, Math.min(1, ratio)) * 100);
        self.postMessage({ type: "progress", id, percent });
      });
      self.postMessage({
        type: "done",
        id,
        cues: result.cues,
        track: result.track,
        tracks: result.tracks,
        reason: result.reason,
      });
    } catch (error) {
      self.postMessage({ type: "error", id, message: String((error && error.message) || error) });
    }
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    extractFromFile,
    extractMkv,
    extractMp4,
    cuesToSrt,
    pickTrack,
    parseBlockHeader,
    readVint,
    readId,
  };
}