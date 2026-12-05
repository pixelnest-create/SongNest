// 从视频里取出声音：用代码拼出小小的「视频」，检查取出来的每一小块声音都没有错位。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractAudio } from '../js/video-audio.js';

const be16 = (n) => [(n >>> 8) & 255, n & 255];
const be32 = (...ns) => ns.flatMap((n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const str = (s) => [...s].map((c) => c.charCodeAt(0));
const zeros = (n) => new Array(n).fill(0);
const box = (type, ...parts) => { const body = parts.flat(); return [...be32(body.length + 8), ...str(type), ...body]; };

const ESDS = [0, 0, 0, 0, 3, 25, 0, 0, 0, 4, 17, 0x40, 0x15, ...zeros(11), 5, 2, 0x11, 0x90, 6, 1, 2];
const EDTS = box('elst', be32(0, 1, 900, 2112, 0x10000));

/** 第 i 个声音小包：长度各不相同，内容是自己的编号 */
const packet = (i) => new Array(3 + (i % 4)).fill(i + 1);

/** 拼一个视频：画面和声音交错，每块 2 个声音小包，最后一块 1 个 */
function makeVideo({ quicktime = false, co64 = false, fragmented = false, codec = 'mp4a', picture = true, packets = 5 } = {}) {
  const ftyp = box('ftyp', str('qt  '), be32(0));
  const mdat = [];
  const offsets = [];
  for (let i = 0; i < packets; i += 2) {
    mdat.push(...new Array(50).fill(0xee)); // 画面
    offsets.push(ftyp.length + 8 + mdat.length);
    for (let k = i; k < Math.min(i + 2, packets); k++) mdat.push(...packet(k));
  }
  const all = Array.from({ length: packets }, (_, i) => i);

  const head = [...zeros(6), ...be16(1), ...be16(quicktime ? 1 : 0), ...zeros(6), ...be16(2), ...be16(16), ...be16(quicktime ? 0xfffe : 0), 0, 0, ...be32(48000 * 65536)];
  const entry = quicktime
    ? box(codec, head, zeros(16), box('wave', box('frma', str('mp4a')), box('esds', ESDS), be32(8, 0)))
    : box(codec, head, box('esds', ESDS));
  const stbl = box('stbl',
    box('stsd', be32(0, 1), entry),
    box('stts', be32(0, 1, packets, 1024)),
    box('stsc', be32(0, 2, 1, 2, 1, offsets.length, 1, 1)),
    box('stsz', be32(0, 0, packets), all.flatMap((i) => be32(packet(i).length))),
    co64 ? box('co64', be32(0, offsets.length), offsets.flatMap((o) => be32(0, o))) : box('stco', be32(0, offsets.length), be32(...offsets)),
  );
  const trak = (handler, duration, ...rest) => box('trak',
    box('tkhd', be32(1, 0, 0, 1, 0, duration), zeros(60)), ...rest.slice(1),
    box('mdia', box('mdhd', be32(0, 0, 0, 48000, packets * 1024, 0)), box('hdlr', be32(0, 0), str(handler), zeros(13)), rest[0]));
  const moov = box('moov',
    box('mvhd', be32(0, 0, 0, 1000, 1000), zeros(80)),
    ...(picture ? [trak('vide', 1000, [])] : []),
    trak('soun', 900, box('minf', stbl), box('edts', EDTS)),
    ...(fragmented ? [box('mvex')] : []),
  );
  return new Blob([Uint8Array.from([...ftyp, ...box('mdat', mdat), ...moov])]);
}

// ---------- 读取取出来的文件 ----------
function find(bytes, ...path) {
  for (const name of path) {
    let pos = 0;
    let found = null;
    while (pos + 8 <= bytes.length && !found) {
      const size = bytes.readUInt32BE(pos);
      if (bytes.toString('latin1', pos + 4, pos + 8) === name) found = bytes.subarray(pos + 8, pos + size);
      pos += size;
    }
    if (!found) return null;
    bytes = found;
  }
  return bytes;
}

/** 按文件里的表，把声音小包一个个读出来 */
async function readPackets(blob) {
  const file = Buffer.from(await blob.arrayBuffer());
  const stbl = find(file, 'moov', 'trak', 'mdia', 'minf', 'stbl');
  const [stsz, stco, stsc] = ['stsz', 'stco', 'stsc'].map((n) => find(stbl, n));
  const out = [];
  for (let c = 1; c <= stco.readUInt32BE(4); c++) {
    let per = 0;
    for (let i = 0; i < stsc.readUInt32BE(4); i++) if (stsc.readUInt32BE(8 + i * 12) <= c) per = stsc.readUInt32BE(12 + i * 12);
    let pos = stco.readUInt32BE(4 + c * 4);
    for (let k = 0; k < per; k++) {
      const size = stsz.readUInt32BE(12 + out.length * 4);
      out.push([...file.subarray(pos, pos + size)]);
      pos += size;
    }
  }
  assert.equal(out.length, stsz.readUInt32BE(8));
  return out;
}

const ok = { canDecode: async () => true };
const expected = (n) => Array.from({ length: n }, (_, i) => packet(i));

for (const [name, options] of [
  ['MP4', {}],
  ['iPhone 的 MOV（声音描述多套一层）', { quicktime: true }],
  ['大文件用的 64 位位置表', { co64: true }],
]) {
  test(`取出声音：${name}`, async () => {
    const result = await extractAudio(makeVideo(options), ok);
    assert.equal(result.kind, 'audio');
    assert.equal(result.blob.type, 'audio/mp4');
    assert.deepEqual(await readPackets(result.blob), expected(5));

    const file = Buffer.from(await result.blob.arrayBuffer());
    assert.ok(!file.includes(Buffer.alloc(50, 0xee)), '画面没有留下');
    assert.deepEqual([...find(file, 'moov', 'trak', 'edts')], EDTS, '剪辑信息原样保留');
    assert.equal(find(file, 'moov', 'mvhd').readUInt32BE(16), 900, '时长用声音的');
    const entry = find(file, 'moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd').subarray(16);
    assert.equal(entry.readUInt16BE(8), 0, '声音描述改成标准写法');
    assert.deepEqual([...find(entry.subarray(28), 'esds')], ESDS);
  });
}

test('一个多小时的视频：表很长也不出错', async () => {
  const result = await extractAudio(makeVideo({ packets: 200_001 }), ok);
  assert.equal(result.kind, 'audio');
  const packets = await readPackets(result.blob);
  assert.equal(packets.length, 200_001);
  assert.deepEqual(packets.at(-1), [...Uint8Array.from(packet(200_000))]);
});

test('长视频：开头和结尾各检查一小段', async () => {
  const checked = [];
  await extractAudio(makeVideo({ packets: 2001 }), { canDecode: async (b) => { checked.push(await readPackets(b)); return true; } });
  assert.equal(checked.length, 2);
  assert.deepEqual(checked[0][0], packet(0));
  assert.deepEqual(checked[1].at(-1), [...Uint8Array.from(packet(2000))]);
  assert.ok(checked.every((c) => c.length < 300));
});

test('本来就只有声音的 MP4：不用处理', async () => {
  assert.equal((await extractAudio(makeVideo({ picture: false }), ok)).kind, 'no-video');
});

test('取不出来的情况都返回 unsupported，由调用的地方保留原视频', async () => {
  const video = makeVideo();
  const cases = {
    分段的MP4: makeVideo({ fragmented: true }),
    不是AAC: makeVideo({ codec: 'apac' }),
    不是视频: new Blob(['hello world, not a video']),
    空文件: new Blob([]),
    不完整: video.slice(0, video.size - 10),
  };
  for (const [name, file] of Object.entries(cases)) {
    assert.equal((await extractAudio(file, ok)).kind, 'unsupported', name);
  }
  assert.equal((await extractAudio(video, { canDecode: async () => false })).kind, 'unsupported', '解码不了');
});

test('读文件失败（不是格式问题）：抛出错误，以后可以再试', async () => {
  await assert.rejects(extractAudio(makeVideo(), { canDecode: async () => { throw new Error('超时'); } }), /超时/);
  const broken = { size: 1000, slice: () => ({ arrayBuffer: async () => { throw new DOMException('x', 'NotReadableError'); } }) };
  await assert.rejects(extractAudio(broken, ok), { name: 'NotReadableError' });
});
