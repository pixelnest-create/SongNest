// 从视频（MP4 / MOV）里取出声音，存成普通的 m4a。
//
// 视频文件里，画面和声音是两条分开的「轨道」，各自切成很多小块交错存放（都在 mdat 里），
// moov 里的几张表记着每一小块在文件的什么位置。这里把声音的小块原样抄出来、重新写一份表。
// 没有重新压缩，所以音质不变，也很快；只读声音那部分，几百 MB 的视频也不会撑爆内存。
//
// 只处理最常见的 AAC 声音（iPhone 拍的视频就是）。其他情况返回 'unsupported'，由调用的地方保留原视频。
// 这个文件不碰页面和数据库，可以自动测试（tests/video-audio.test.mjs）。

const MAX_MOOV = 64 * 1024 * 1024;
const READ_BATCH = 200;   // 一次最多拼多少小块来读
const CHECK_SECONDS = 5;  // 检查能不能播放时，开头和结尾各试多少秒
const AAC_TYPES = [0x40, 0x66, 0x67, 0x68];

/** 这个文件我们处理不了（和「读取失败」区分开：读取失败以后可以再试） */
class Unsupported extends Error {}

/**
 * @param {Blob} file
 * @param {{ canDecode?: (blob: Blob) => Promise<boolean> }} options 检查取出的声音能不能播放（测试时可以换掉）
 * @returns {Promise<{ kind: 'audio', blob: Blob } | { kind: 'no-video' } | { kind: 'unsupported' }>}
 *   'audio'：取出来了；'no-video'：本来就没有画面，不用处理；'unsupported'：取不出来
 *   读文件本身失败时会抛出错误
 */
export async function extractAudio(file, { canDecode = decodes } = {}) {
  try {
    const moov = await readMoov(file);
    const tracks = [...boxes(moov)].filter((b) => b.type === 'trak').map(readTrack);
    if (!tracks.some((t) => t.handler === 'vide')) return { kind: 'no-video' };
    if (find(moov, 'mvex')) throw new Unsupported('分段的 MP4');

    const track = tracks.find((t) => t.esds && t.enabled) ?? tracks.find((t) => t.esds);
    if (!track) throw new Unsupported('没有 AAC 声音');
    const mvhd = need(moov, 'mvhd');
    const { chunks, timescale } = readSamples(track, file.size);

    // 先拿开头和结尾各几秒试一下能不能解码，免得存下放不出来的文件
    for (const part of samplesToCheck(chunks, timescale)) {
      if (!(await canDecode(await build(file, mvhd, track, part, { whole: false })))) {
        throw new Unsupported('取出的声音无法播放');
      }
    }
    return { kind: 'audio', blob: await build(file, mvhd, track, chunks, { whole: true }) };
  } catch (err) {
    // RangeError：表里的数字不对，读到了范围外面
    if (!(err instanceof Unsupported || err instanceof RangeError)) throw err;
    console.warn('不能从这个视频里取出声音：', err.message);
    return { kind: 'unsupported' };
  }
}

// ================= 读 =================

const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const typeAt = (v, i) => String.fromCharCode(v.getUint8(i), v.getUint8(i + 1), v.getUint8(i + 2), v.getUint8(i + 3));
const getU64 = (v, i) => v.getUint32(i) * 2 ** 32 + v.getUint32(i + 4);

/** 依次列出里面的盒子。raw 是整个盒子，body 是去掉开头「长度 + 名字」之后的内容 */
function* boxes(bytes, start = 0) {
  const v = view(bytes);
  let pos = start;
  while (pos + 8 <= bytes.length) {
    let size = v.getUint32(pos);
    let header = 8;
    if (size === 1) {
      size = getU64(v, pos + 8);
      header = 16;
    } else if (size === 0) {
      size = bytes.length - pos;
    }
    if (size < header || pos + size > bytes.length) return;
    yield { type: typeAt(v, pos + 4), raw: bytes.subarray(pos, pos + size), body: bytes.subarray(pos + header, pos + size) };
    pos += size;
  }
}

/** 按路径往里找，例如 find(trak, 'mdia', 'hdlr')。返回内容，找不到返回 null */
function find(bytes, ...path) {
  for (const name of path) {
    let next = null;
    for (const b of boxes(bytes)) {
      if (b.type === name) { next = b.body; break; }
    }
    if (!next) return null;
    bytes = next;
  }
  return bytes;
}

function need(bytes, ...path) {
  const found = find(bytes, ...path);
  if (!found) throw new Unsupported(`缺少 ${path.join('/')}`);
  return found;
}

/** 找到 moov 并读进来（跳过很大的 mdat，不读它） */
async function readMoov(file) {
  let pos = 0;
  while (pos + 8 <= file.size) {
    const v = new DataView(await file.slice(pos, pos + 16).arrayBuffer());
    let size = v.getUint32(0);
    let header = 8;
    const type = typeAt(v, 4);
    if (size === 1) {
      size = getU64(v, 8);
      header = 16;
    } else if (size === 0) {
      size = file.size - pos;
    }
    if (size < header || pos + size > file.size) break;
    if (type === 'moov') {
      if (size > MAX_MOOV) break;
      return new Uint8Array(await file.slice(pos + header, pos + size).arrayBuffer());
    }
    pos += size;
  }
  throw new Unsupported('不是 MP4/MOV，或者文件不完整');
}

function readTrack({ body: trak }) {
  const handler = typeAt(view(need(trak, 'mdia', 'hdlr')), 8);
  const enabled = Boolean(need(trak, 'tkhd')[3] & 1);
  return { trak, handler, enabled, ...(handler === 'soun' ? readAAC(trak) : null) };
}

/** 读出 AAC 的解码参数（esds）。不是 AAC 就返回 null */
function readAAC(trak) {
  const stsd = need(trak, 'mdia', 'minf', 'stbl', 'stsd');
  const entries = [...boxes(stsd, 8)];
  if (entries.length !== 1 || entries[0].type !== 'mp4a') return null;
  const entry = entries[0].body;
  const v = view(entry);
  const version = v.getUint16(8);
  if (version > 1) return null;
  // MOV 的第 1 版描述多 16 字节，而且 esds 常常再套一层 wave
  const inner = entry.subarray(version === 1 ? 44 : 28);
  const esds = find(inner, 'esds') ?? find(inner, 'wave', 'esds');
  if (!esds || !AAC_TYPES.includes(objectType(esds))) return null;
  return { esds, channels: v.getUint16(16), sampleRate: v.getUint32(24) };
}

/** esds 里写的编码类型 */
function objectType(esds) {
  let pos = 4;
  const header = () => { // 1 字节标签 + 1~4 字节长度
    const tag = esds[pos++];
    for (let i = 0; i < 4 && esds[pos++] & 0x80; i++);
    return tag;
  };
  if (header() !== 3) return null;
  const flags = esds[pos + 2];
  pos += 3;
  if (flags & 0x80) pos += 2;
  if (flags & 0x40) pos += 1 + esds[pos];
  if (flags & 0x20) pos += 2;
  return header() === 4 ? esds[pos] : null;
}

/** 把几张表合起来，算出每一小块声音的位置：{ offset, size, sizes, durations } */
function readSamples({ trak }, fileSize) {
  const stbl = need(trak, 'mdia', 'minf', 'stbl');
  const mdhd = view(need(trak, 'mdia', 'mdhd'));
  const timescale = mdhd.getUint32(mdhd.getUint8(0) === 1 ? 20 : 12);

  const stsz = view(need(stbl, 'stsz'));
  const count = stsz.getUint32(8);
  if (stsz.getUint32(4) !== 0 || !count || !timescale || 12 + count * 4 > stsz.byteLength) throw new Unsupported('声音的格式少见');

  const stts = view(need(stbl, 'stts'));
  const durations = [];
  for (let i = 0; i < stts.getUint32(4); i++) {
    const n = stts.getUint32(8 + i * 8);
    const each = stts.getUint32(12 + i * 8);
    if (durations.length + n > count) throw new Unsupported('时间表对不上');
    for (let k = 0; k < n; k++) durations.push(each);
  }
  if (durations.length !== count) throw new Unsupported('时间表对不上');

  const stco = find(stbl, 'stco');
  const offsets = view(stco ?? need(stbl, 'co64'));
  const chunkCount = offsets.getUint32(4);
  const stsc = view(need(stbl, 'stsc'));
  const runs = stsc.getUint32(4);

  const chunks = [];
  let sample = 0;
  for (let run = 0; run < runs; run++) {
    const first = stsc.getUint32(8 + run * 12);
    const perChunk = stsc.getUint32(12 + run * 12);
    const end = run + 1 < runs ? stsc.getUint32(20 + run * 12) : chunkCount + 1;
    if (first !== chunks.length + 1 || stsc.getUint32(16 + run * 12) !== 1) throw new Unsupported('位置表对不上');
    for (let c = first; c < end; c++) {
      const chunk = {
        offset: stco ? offsets.getUint32(4 + c * 4) : getU64(offsets, c * 8),
        size: 0,
        sizes: [],
        durations: durations.slice(sample, sample + perChunk),
      };
      for (let k = 0; k < perChunk; k++) {
        const size = stsz.getUint32(12 + sample++ * 4);
        chunk.sizes.push(size);
        chunk.size += size;
      }
      if (chunk.offset + chunk.size > fileSize) throw new Unsupported('文件不完整');
      chunks.push(chunk);
    }
  }
  if (sample !== count) throw new Unsupported('位置表对不上');
  return { chunks, timescale };
}

/** 选出要试着解码的部分：短的整段试，长的试开头和结尾 */
function samplesToCheck(chunks, timescale) {
  const take = (list) => {
    const out = [];
    let time = 0;
    for (const c of list) {
      if (time >= CHECK_SECONDS * timescale) break;
      out.push(c);
      for (const d of c.durations) time += d;
    }
    return out;
  };
  const head = take(chunks);
  if (head.length === chunks.length) return [chunks];
  return [head, take([...chunks].reverse()).reverse()];
}

// ================= 写 =================

const u16 = (...n) => Uint8Array.from(n.flatMap((x) => [x >>> 8, x]));
const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

const u32 = (...numbers) => u32List(numbers);

/** 一长串数字用这个：一小时的声音有十几万项，当成参数传 Safari 会报错 */
function u32List(numbers) {
  const out = new Uint8Array(numbers.length * 4);
  const v = view(out);
  numbers.forEach((n, i) => v.setUint32(i * 4, n));
  return out;
}

function box(type, ...parts) {
  const size = parts.reduce((sum, p) => sum + p.length, 8);
  const out = new Uint8Array(size);
  out.set(u32(size));
  out.set(ascii(type), 4);
  let pos = 8;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

/** 把相同的连续项合并成 [个数, 值]（stts 表的写法） */
function runLength(values) {
  const runs = [];
  for (const v of values) {
    const last = runs.at(-1);
    if (last?.[1] === v) last[0]++;
    else runs.push([1, v]);
  }
  return runs;
}

/** 用这些小块写出一个 m4a。whole: false 表示只是截一段来检查，不带剪辑信息（edts） */
async function build(file, mvhd, track, chunks, { whole }) {
  const { trak } = track;
  const data = [];
  for (let i = 0; i < chunks.length; i += READ_BATCH) {
    const slices = chunks.slice(i, i + READ_BATCH).map((c) => file.slice(c.offset, c.offset + c.size));
    data.push(await new Blob(slices).arrayBuffer());
  }
  const dataSize = chunks.reduce((sum, c) => sum + c.size, 0);

  const stsd = box('stsd', u32(0, 1), box('mp4a',
    new Uint8Array(6), u16(1), new Uint8Array(8),
    u16(track.channels, 16, 0, 0), u32(track.sampleRate),
    box('esds', track.esds),
  ));
  const stts = runLength(chunks.flatMap((c) => c.durations));
  const stsc = [];
  chunks.forEach((c, i) => {
    if (stsc.at(-1)?.[1] !== c.sizes.length) stsc.push([i + 1, c.sizes.length, 1]);
  });
  const sizes = chunks.flatMap((c) => c.sizes);

  const tkhd = need(trak, 'tkhd').slice();
  tkhd[3] |= 7; // 标成「启用」
  const movie = mvhd.slice();
  let mdhd = need(trak, 'mdia', 'mdhd');
  let edts = null;
  if (whole) {
    edts = find(trak, 'edts'); // 开头要跳过多少、视频有没有剪短过，都记在这里，原样保留
    copyDuration(tkhd, movie);
  } else {
    mdhd = mdhd.slice();
    const total = chunks.reduce((sum, c) => c.durations.reduce((s, d) => s + d, sum), 0);
    setDuration(mdhd, mdhd[0] === 1 ? 24 : 16, total);
  }

  const ftyp = box('ftyp', ascii('M4A '), u32(0), ascii('M4A mp42isom'));
  /** start：声音数据从文件的第几个字节开始 */
  const moov = (start) => {
    let pos = start;
    const offsets = chunks.map((c) => (pos += c.size) - c.size);
    return box('moov', box('mvhd', movie), box('trak',
      box('tkhd', tkhd),
      ...(edts ? [box('edts', edts)] : []),
      box('mdia',
        box('mdhd', mdhd),
        box('hdlr', u32(0, 0), ascii('soun'), new Uint8Array(13)),
        box('minf',
          box('smhd', u32(0, 0)),
          box('dinf', box('dref', u32(0, 1), box('url ', u32(1)))),
          box('stbl',
            stsd,
            box('stts', u32(0, stts.length), u32List(stts.flat())),
            box('stsc', u32(0, stsc.length), u32List(stsc.flat())),
            box('stsz', u32(0, 0, sizes.length), u32List(sizes)),
            box('stco', u32(0, offsets.length), u32List(offsets)),
          ),
        ),
      ),
    ));
  };
  // moov 的长度和里面写的位置无关，所以先写一遍量出长度，再用正确的位置重写
  const start = ftyp.length + moov(0).length + 8;
  return new Blob([ftyp, moov(start), u32(dataSize + 8), ascii('mdat'), ...data], { type: 'audio/mp4' });
}

/** 整个文件的时长改成声音轨道的时长（原来可能是画面的） */
function copyDuration(tkhd, mvhd) {
  const v = view(tkhd);
  const long = tkhd[0] === 1;
  const duration = long ? getU64(v, 28) : v.getUint32(20);
  if (duration > 0 && duration < 0xffffffff) setDuration(mvhd, mvhd[0] === 1 ? 24 : 16, duration);
}

function setDuration(bytes, pos, value) {
  const v = view(bytes);
  if (bytes[0] === 1) {
    v.setUint32(pos, Math.floor(value / 2 ** 32));
    pos += 4;
  }
  v.setUint32(pos, value % 2 ** 32);
}

// ================= 检查 =================

/** 浏览器能不能解码这段声音。不会出声，也不需要用户点击 */
async function decodes(blob) {
  const context = new OfflineAudioContext(1, 1, 44100);
  const data = await blob.arrayBuffer();
  let timer;
  try {
    return await Promise.race([
      context.decodeAudioData(data).then((decoded) => decoded.length > 0, () => false),
      // 太久没结果（比如中途锁屏）不代表格式不行，报错让以后再试
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('检查声音超时')), 10_000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
