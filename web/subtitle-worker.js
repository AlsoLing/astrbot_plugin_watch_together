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
 * 读文件的方式是 Blob.slice：只读需要的字节，视频数据靠"跳过 payload"略过。
 * 小读会顺手多读几 KB（READ_AHEAD）——MKV 里相邻块头常常只隔几百字节，
 * 这样能把几百万次 slice 往返压到十万量级。
 */
"use strict";

const MAX_CUES = 200000;
const MAX_TRACKS_BYTES = 4 * 1024 * 1024;
const MAX_MOOV_BYTES = 64 * 1024 * 1024;
const MAX_SAMPLE_BYTES = 4 * 1024 * 1024;
const MAX_BLOCK_BYTES = 4 * 1024 * 1024;
const DEFAULT_CUE_MS = 4000;
const MAX_CUE_MS = 8000;
const MIN_CUE_MS = 450;
const READ_AHEAD = 8 * 1024;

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

/** Worker 里被 cancel 时置位，长循环靠它退出。 */
let cancelled = false;

// ---------------------------------------------------------------- 字节工具

class FileSource {
  constructor(file) {
    this.file = file;
    this.size = file.size || 0;
    this.cache = new Uint8Array(0);
    this.cacheStart = 0;
    this.reads = 0;
    this.bytes = 0;
  }

  _clamp(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return 0;
    return Math.min(this.size, Math.floor(number));
  }

  async _load(start, length) {
    if (length <= 0) return new Uint8Array(0);
    this.reads += 1;
    this.bytes += length;
    const buffer = await this.file.slice(start, start + length).arrayBuffer();
    return new Uint8Array(buffer);
  }

  async read(offset, length) {
    const start = this._clamp(offset);
    const stop = Math.min(this.size, start + Math.max(0, Math.floor(Number(length) || 0)));
    if (stop <= start) return new Uint8Array(0);

    const cacheEnd = this.cacheStart + this.cache.length;
    if (this.cache.length && start >= this.cacheStart && stop <= cacheEnd) {
      return this.cache.subarray(start - this.cacheStart, stop - this.cacheStart);
    }

    const wanted = stop - start;
    // 小块读（元素头 / 轨道号）顺手多读几 KB，后续十来个块头就不用再往返一次。
    if (wanted <= 64) {
      const gap = start - cacheEnd;
      if (gap >= 0 && gap <= READ_AHEAD * 8) {
        const ahead = Math.min(this.size, stop + READ_AHEAD);
        const data = await this._load(start, ahead - start);
        this.cache = data;
        this.cacheStart = start;
        return data.subarray(0, wanted);
      }
    }
    return this._load(start, wanted);
  }

  /** 精确读取（不带读放大）：字幕载荷用这条，窗口化解析下不需要顺带多读。 */
  async readExact(offset, length) {
    const start = this._clamp(offset);
    const stop = Math.min(this.size, start + Math.max(0, Math.floor(Number(length) || 0)));
    if (stop <= start) return new Uint8Array(0);
    this.reads += 1;
    this.bytes += stop - start;
    const buffer = await this.file.slice(start, stop).arrayBuffer();
    return new Uint8Array(buffer);
  }

  stats() {
    return { reads: this.reads, bytes: this.bytes };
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

/**
 * 收尾：补齐没有显式时长的字幕。
 *
 * MKV 的 SimpleBlock 字幕没有时长，播放器一般是"显示到下一条字幕出现"。
 * 这里就按这个规则补，比统一给 4 秒自然得多，也不会两条字幕叠一起。
 */
function makeResult(cues, track, tracks, reason) {
  const items = [];
  for (const cue of cues) {
    if (!cue || !cue.text) continue;
    const explicit = cue.endMs && cue.endMs > cue.startMs;
    let end = explicit ? Math.min(cue.endMs, cue.startMs + MAX_CUE_MS) : 0;
    items.push({ s: cue.startMs / 1000, e: end / 1000, t: cue.text, fixed: Boolean(explicit) });
    if (items.length >= MAX_CUES) break;
  }
  items.sort((a, b) => a.s - b.s);

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item.fixed) {
      const next = items[i + 1];
      const limit = item.s + MAX_CUE_MS / 1000;
      item.e = next ? Math.min(next.s, limit + 0.5) : Math.min(item.s + DEFAULT_CUE_MS / 1000, limit);
    }
    if (!item.e || item.e <= item.s) item.e = item.s + DEFAULT_CUE_MS / 1000;
    if (item.e - item.s < MIN_CUE_MS / 1000) item.e = item.s + MIN_CUE_MS / 1000;
  }

  // 完全重复的相邻行合并（ASS 里同一句常被拆成多行）
  const list = [];
  for (const item of items) {
    const last = list[list.length - 1];
    if (last && last.t === item.t && Math.abs(item.s - last.s) < 0.35) {
      last.e = Math.max(last.e, item.e);
      continue;
    }
    list.push({ s: Math.round(item.s * 1000) / 1000, e: Math.round(item.e * 1000) / 1000, t: item.t });
  }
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
  const buf = await src.readExact(pos, length);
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

async function parseTracks(src, start, end) {
  const tracks = [];
  let pos = start;
  let guard = 0;
  while (pos < end && guard < 10000) {
    guard += 1;
    const item = await readHeaderAt(src, pos, end);
    if (!item) break;
    const bodyEnd = item.size < 0 ? end : Math.min(end, item.start + item.size);
    if (item.id === ID.TRACK_ENTRY && item.size > 0 && item.size <= 65536) {
      const data = await src.readExact(item.start, item.size);
      const track = parseTrackEntry(data);
      if (track) tracks.push(track);
    }
    if (item.size < 0) break;
    pos = bodyEnd;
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
  let guard = 0;
  while (pos < data.length && guard < 200) {
    guard += 1;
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
  return {
    track: track.value,
    relative,
    lacing: (flags >> 1) & 0x03,
    flags,
    offset: pos + 3,
  };
}

/**
 * 拆连块（lacing）。mkvmerge 有时把多行字幕连成一个 Block，
 * 不拆的话整条字幕轨会被跳过——表现就是"明明有字幕，抽出来 0 条"。
 *
 * 1 = Xiph（每帧长度用 0xFF 续写），2 = 固定长度，3 = EBML（长度差量编码）。
 */
function splitLaces(buf, start, total, lacing) {
  if (!lacing) return [{ offset: start, length: total }];
  if (total < 2) return [];
  const count = readU8(buf, start) + 1;
  if (count < 2 || count > 64) return [{ offset: start + 1, length: total - 1 }];
  const pos0 = start + 1;
  const limit = start + total;
  const sizes = [];

  if (lacing === 2) {
    const each = Math.floor((limit - pos0) / count);
    if (each <= 0) return [];
    for (let i = 0; i < count; i += 1) sizes.push(each);
    const frames = [];
    for (let i = 0; i < sizes.length; i += 1) {
      frames.push({ offset: pos0 + i * each, length: sizes[i] });
    }
    return frames;
  }

  let pos = pos0;
  if (lacing === 1) {
    for (let i = 0; i < count - 1 && pos < limit; i += 1) {
      let size = 0;
      let byte = 0;
      do {
        byte = readU8(buf, pos);
        size += byte;
        pos += 1;
      } while (byte === 0xff && pos < limit);
      sizes.push(size);
    }
  } else {
    let previous = 0;
    for (let i = 0; i < count - 1 && pos < limit; i += 1) {
      const vint = readVint(buf, pos);
      if (!vint) break;
      pos += vint.len;
      if (i === 0) {
        previous = vint.value;
      } else {
        const bias = Math.pow(2, 7 * vint.len - 1) - 1;
        previous += vint.value - bias;
      }
      if (previous < 0) previous = 0;
      sizes.push(previous);
    }
  }

  const frames = [];
  let offset = pos;
  for (const size of sizes) {
    if (size <= 0) continue;
    if (offset + size > limit) break;
    frames.push({ offset, length: size });
    offset += size;
  }
  const rest = limit - offset;
  if (rest > 0) frames.push({ offset, length: rest });
  return frames;
}

async function parseCluster(src, start, end, wanted, cues) {
  // 窗口化解析：进入 Cluster 一次读 1MB，块头全在内存里解析；
  // 视频载荷不读，直接按 size 算术跳过。旧版每个块头都单独 slice 一次，
  // 2GB 的片子要 5 万次往返（实测 3 分钟）；窗口化后只剩几千次。
  let pos = start;
  let clusterTime = 0;
  let buf = new Uint8Array(0);
  let bufStart = start;
  const WINDOW = 1024 * 1024;

  const need = async (p, len) => {
    if (p >= bufStart && p + len <= bufStart + buf.length) return true;
    buf = await src.read(p, Math.min(end, p + WINDOW) - p);
    bufStart = p;
    return p + len <= bufStart + buf.length;
  };
  const at = (p) => p - bufStart;

  while (pos < end) {
    if (cancelled || cues.length >= MAX_CUES) break;
    if (!(await need(pos, 12))) break;
    const off = at(pos);
    const id = readId(buf, off);
    if (!id) break;
    const size = readVint(buf, off + id.len);
    if (!size) break;
    const bodyStart = pos + id.len + size.len;
    const bodyEnd = size.unknown ? end : Math.min(end, bodyStart + size.value);

    if (id.value === ID.TIMESTAMP) {
      const len = Math.min(8, Math.max(0, bodyEnd - bodyStart));
      if (len > 0 && await need(pos, bodyStart - pos + len)) {
        clusterTime = toUint(buf.subarray(at(bodyStart), at(bodyStart) + len));
      }
    } else if (id.value === ID.SIMPLE_BLOCK) {
      const headLen = Math.min(16, Math.max(0, bodyEnd - bodyStart));
      if (headLen > 0 && await need(pos, bodyStart - pos + headLen)) {
        const block = parseBlockHeader(
          buf.subarray(at(bodyStart), at(bodyStart) + headLen)
        );
        if (block && block.track === wanted.number) {
          const textLength = bodyEnd - bodyStart - block.offset;
          if (textLength > 0 && textLength <= MAX_BLOCK_BYTES) {
            const body = await src.readExact(bodyStart + block.offset, textLength);
            const frames = splitLaces(body, 0, textLength, block.lacing);
            for (const frame of frames) {
              pushCue(cues, clusterTime + block.relative, body.subarray(frame.offset, frame.offset + frame.length), wanted, 0);
            }
          }
        }
      }
    } else if (id.value === ID.BLOCK_GROUP) {
      const groupLen = bodyEnd - bodyStart;
      if (groupLen > 0 && groupLen <= 256 * 1024 && await need(pos, bodyStart - pos + groupLen)) {
        parseBlockGroupBuffer(
          buf.subarray(at(bodyStart), at(bodyStart) + groupLen),
          wanted,
          cues,
          clusterTime
        );
      }
    }
    if (size.unknown) break;
    pos = bodyEnd;
  }
  return cues;
}

/** BlockGroup 的内容已经在内存里（BLOCK + 可选 BLOCK_DURATION），直接解析。 */
function parseBlockGroupBuffer(data, wanted, cues, clusterTime) {
  let pos = 0;
  let duration = 0;
  let relative = 0;
  let lacing = 0;
  let blockText = null;
  let guard = 0;
  while (pos < data.length && guard < 64) {
    guard += 1;
    const id = readId(data, pos);
    if (!id) break;
    const size = readVint(data, pos + id.len);
    if (!size) break;
    const bodyStart = pos + id.len + size.len;
    const bodyEnd = Math.min(data.length, bodyStart + size.value);
    const body = data.subarray(bodyStart, bodyEnd);
    if (id.value === ID.BLOCK) {
      const block = parseBlockHeader(body.subarray(0, Math.min(16, body.length)));
      if (block && block.track === wanted.number) {
        relative = block.relative;
        lacing = block.lacing;
        blockText = body.subarray(block.offset);
      }
    } else if (id.value === ID.BLOCK_DURATION) {
      duration = toUint(body);
    }
    if (size.value <= 0) break;
    pos = bodyEnd;
  }
  if (blockText) {
    const frames = splitLaces(blockText, 0, blockText.length, lacing);
    for (const frame of frames) {
      pushCue(
        cues,
        clusterTime + relative,
        blockText.subarray(frame.offset, frame.offset + frame.length),
        wanted,
        duration
      );
    }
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

async function extractMkv(file, onProgress, onCues) {
  const src = new FileSource(file);
  const size = src.size;
  const report = (ratio, stage, cueCount) => onProgress?.(ratio, stage || "scan", src, cueCount || 0);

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
  const span = Math.max(1, segEnd - segment.start);
  const cues = [];
  let tracks = [];
  let wanted = null;
  let emitted = 0;
  pos = segment.start;
  guard = 0;

  // 单遍顺序扫描：TRACKS 先解析，Cluster 窗口化解析（视频载荷不读字节）
  while (pos < segEnd && guard < 2000000) {
    guard += 1;
    if (cancelled) break;
    const header = await readHeaderAt(src, pos, segEnd);
    if (!header) break;
    const bodyEnd = header.size < 0 ? segEnd : Math.min(segEnd, header.start + header.size);
    if (header.id === ID.TRACKS) {
      if (header.size > 0 && header.size <= MAX_TRACKS_BYTES) {
        tracks = await parseTracks(src, header.start, bodyEnd);
        wanted = pickTrack(tracks);
        if (!wanted) {
          const bitmaps = tracks.filter((track) => track.bitmap);
          report(1, "done", 0);
          return makeResult(
            [],
            null,
            tracks,
            bitmaps.length
              ? "内嵌的是图片字幕（PGS / VobSub），提取不出文本"
              : "文件里没有文本字幕轨"
          );
        }
        report(0.02, "scan", 0);
      }
    } else if (header.id === ID.CLUSTER && wanted) {
      if (cues.length < MAX_CUES) {
        await parseCluster(src, header.start, bodyEnd, wanted, cues);
        // 边扫边给：大文件要扫几十秒，让人先有字幕看
        if (onCues && cues.length - emitted >= 150) {
          const batch = makeResult(cues.slice(emitted), null, [], "").cues;
          emitted = cues.length;
          if (batch.length) onCues(batch);
        }
      }
    }
    if (header.size < 0) break;
    pos = bodyEnd;
    report(Math.min(0.995, (pos - segment.start) / span), "scan", cues.length);
  }

  if (!wanted) return makeResult([], null, tracks, "没有找到字幕轨");
  report(1, "done", cues.length);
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

async function extractMp4(file, onProgress, onCues) {
  const src = new FileSource(file);
  const size = src.size;
  const report = (ratio, stage, cueCount) =>
    onProgress?.(ratio, stage || "scan", src, cueCount || 0);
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
    report(Math.min(0.3, (pos / Math.max(1, size)) * 0.3), "tracks");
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
    if (cancelled) break;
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
    if (i % 200 === 0) report(Math.min(0.98, 0.3 + (i / track.sampleSizes.length) * 0.7), "scan");
  }
  report(1, "done");
  return makeResult(cues, null, [], "");
}

// ---------------------------------------------------------------- 入口

async function extractFromFile(file, onProgress, onCues) {
  const name = String((file && file.name) || "").toLowerCase();
  const dot = name.lastIndexOf(".");
  const suffix = dot >= 0 ? name.slice(dot) : "";
  if (!file || !file.size) return makeResult([], null, [], "文件是空的");
  if ([".mkv", ".mkm", ".webm"].includes(suffix)) return extractMkv(file, onProgress, onCues);
  if ([".mp4", ".m4v", ".mov"].includes(suffix)) return extractMp4(file, onProgress, onCues);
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

/**
 * 带节流的进度回调：真正耗时的是一百万次 slice，进度消息本身不能成为负担。
 * 主线程每收到一条都要改 DOM，所以最多 4 条/秒、且百分比要有变化。
 */
function throttleProgress(emit) {
  let lastAt = 0;
  let lastPercent = -1;
  let lastStage = "";
  return (ratio, stage, src, cueCount) => {
    const percent = Math.round(Math.max(0, Math.min(1, Number(ratio) || 0)) * 100);
    const now = Date.now();
    const sameStage = (stage || "") === lastStage;
    if (sameStage && percent === lastPercent) return;
    if (sameStage && percent - lastPercent < 2 && now - lastAt < 350) return;
    if (now - lastAt < 200 && percent < 100) return;
    lastAt = now;
    lastPercent = percent;
    lastStage = stage || "";
    emit(percent, lastStage, src ? src.stats() : null, cueCount || 0);
  };
}

async function runJob(data, post) {
  cancelled = false;
  const id = data.id;
  const started = Date.now();
  let collected = 0;
  const report = throttleProgress((percent, stage, stats, cueCount) =>
    post({ type: "progress", id, percent, stage, stats, cues: cueCount })
  );
  const onCues = (batch) => {
    collected += batch.length;
    post({ type: "cues", id, cues: batch, count: collected });
  };
  const startedSource = { reads: 0, bytes: 0 };
  try {
    // 先报一条"开始"，让页面立刻有反馈
    post({ type: "progress", id, percent: 0, stage: "open", stats: startedSource, cues: 0 });
    const result = await extractFromFile(data.file, report, onCues);
    post({
      type: "done",
      id,
      cues: result.cues,
      track: result.track,
      tracks: result.tracks,
      reason: result.reason,
      elapsed: Date.now() - started,
    });
  } catch (error) {
    post({ type: "error", id, message: String((error && error.message) || error) });
  }
}

// 页面（普通 <script>）里用 Worker 加载；Node 里跑测试时导出函数。
if (typeof self !== "undefined" && typeof self.postMessage === "function") {
  self.onmessage = (event) => {
    const data = event.data || {};
    if (data.type === "ping") {
      self.postMessage({ type: "pong", id: data.id });
      return;
    }
    if (data.type === "cancel") {
      cancelled = true;
      return;
    }
    if (data.type !== "extract") return;
    runJob(data, (message) => self.postMessage(message));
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
    splitLaces,
    readVint,
    readId,
    FileSource,
    MAX_CUES,
  };
}

// 主线程兜底用：Worker 建不起来时，页面用 <script> 加载本文件，直接调 extractFromFile。
// （Worker 环境里没有 window，Node 环境里没有 window，这里天然不会互相干扰。）
if (typeof window !== "undefined") {
  window.__watchSubtitleExtract = { extractFromFile, extractMkv, extractMp4, MAX_CUES };
}