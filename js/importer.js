// 导入流程：选择文件 → 读取元数据 → 生成封面缩略图 → 存入数据库
import { addSong, hasFileKey, newId } from './db.js';
import { parseMetadata } from './metadata.js';
import { toast } from './ui.js';
import { extractAudio } from './video-audio.js';

const MIME_BY_EXT = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  // 视频：只取出里面的声音来存（iPhone 拍的视频是 .mov）
  mov: 'video/quicktime',
  m4v: 'video/mp4',
};
// 带上 video/*，iPhone 才会让你从「相册」里选视频
const ACCEPT = 'audio/*,video/*,.mp3,.m4a,.aac,.wav,.flac,.mp4,.mov,.m4v';
const BIG_FILE = 30 * 1024 * 1024; // 超过 30MB 的视频，只读文件头尾的信息，不整个读进内存
const COVER_SIZE = 300; // 封面缩略图的最长边（像素）

class ImportError extends Error {}

let importing = false;

/**
 * 打开系统的文件选择器（iPhone 上是「文件」App），返回选中的文件数组。
 * 必须在点击事件里直接调用，否则 iOS 不会弹出选择器。
 * 用户取消时，返回的 Promise 可能永远不会完成（有的浏览器不通知「取消」），这不影响使用。
 */
export function pickFiles({ multiple = true, accept = ACCEPT } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    if (accept) input.accept = accept; // 传空字符串 = 不限制文件类型（选备份文件时用）
    input.multiple = multiple;
    input.hidden = true;
    const done = () => {
      const files = [...input.files];
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', done);
    input.addEventListener('cancel', done);
    document.body.append(input); // iOS 上 input 要在页面里才能可靠地弹出选择器
    input.click();
  });
}

/** 「导入」按钮：选文件，选完自动导入 */
export function pickAndImport() {
  pickFiles().then((files) => {
    if (files.length) importFiles(files);
  });
}

/**
 * 依次导入多个文件。完成后在 window 上发出 'library:change' 事件。
 * @param {File[]} files
 */
export async function importFiles(files) {
  if (importing) {
    toast('正在导入，请稍等');
    return null;
  }
  importing = true;
  const result = { added: 0, duplicate: 0, failed: [] };

  // 请求「持久存储」，降低浏览器清理数据的可能（不支持时忽略）
  navigator.storage?.persist?.().catch(() => {});

  try {
    for (const [i, file] of files.entries()) {
      if (files.length > 1) toast(`正在导入 ${i + 1}/${files.length}…`, { sticky: true });
      try {
        result[await importOne(file)]++;
      } catch (err) {
        console.error(`导入失败：${file.name}`, err);
        result.failed.push({ name: file.name, reason: reasonFor(err) });
        if (err?.name === 'QuotaExceededError') break; // 空间满了，后面的也存不下
      }
    }
  } finally {
    importing = false;
  }

  if (result.added) window.dispatchEvent(new Event('library:change'));
  toast(summary(result), { duration: result.failed.length ? 5000 : 2500 });
  return result;
}

/** 导入单个文件，返回 'added' 或 'duplicate' */
async function importOne(file) {
  if (await hasFileKey(fileKeyOf(file))) return 'duplicate';
  const { blob, ...info } = await readAudioFile(file);
  await addSong({ id: newId(), ...info, addedAt: Date.now() }, blob);
  return 'added';
}

export function fileKeyOf(file) {
  return `${file.name}|${file.size}`;
}

/**
 * 读取一个音频文件：检查格式、读出标题/歌手/专辑/封面/时长。
 * 导入和「替换音频文件」都用它。
 * 视频只留下声音；取不出来（少见的格式）就照旧存整个视频。
 * fileSize 是实际存下的大小；fileKey 始终按原文件算，这样同一个视频不会重复导入。
 * @returns {Promise<{blob, title, artist, album, duration, cover, fileName, fileSize, fileKey, mimeType, audioOnly}>}
 */
export async function readAudioFile(file) {
  const mimeType = mimeOf(file);
  const tester = document.createElement(mimeType?.startsWith('video/') ? 'video' : 'audio');
  if (!mimeType || !tester.canPlayType(mimeType)) {
    throw new ImportError('不支持这种格式');
  }

  const buffer = await metadataBuffer(file);
  const meta = parseMetadata(buffer);
  // 大文件直接引用原文件，不复制一份到内存里（视频可能很大）
  const original = new Blob([file.size <= BIG_FILE ? buffer : file], { type: mimeType });
  const { blob, audioOnly } = maybeVideo({ mimeType, fileName: file.name })
    ? await withoutPicture(original)
    : { blob: original, audioOnly: true };

  return {
    blob,
    title: meta.title || file.name.replace(/\.[^.]+$/, ''),
    artist: meta.artist,
    album: meta.album,
    duration: meta.duration ?? (await durationFromAudio(blob)),
    cover: meta.cover ? await makeThumbnail(new Blob([meta.cover.data], { type: meta.cover.mime })) : null,
    fileName: file.name,
    fileSize: blob.size,
    fileKey: fileKeyOf(file),
    mimeType: blob.type,
    audioOnly,
  };
}

/** 从类型和文件名看，可能是视频（.mp4 也可能只有声音，要打开文件才知道） */
export function maybeVideo({ mimeType, fileName }) {
  return Boolean(mimeType?.startsWith('video/')) || /.(mp4|mov|m4v)$/i.test(fileName ?? '');
}

/**
 * 去掉画面，只留声音。返回 { blob, audioOnly }，记在歌曲上的 audioOnly：
 *   true  只有声音了
 *   false 取不出来，保留整个视频，以后也不用再试
 *   没有  还没处理过（v14 以前导入的，或者这次读取出错），以后可以在「更多」里再处理
 */
async function withoutPicture(original) {
  try {
    const result = await extractAudio(original);
    if (result.kind === 'audio') return { blob: result.blob, audioOnly: true };
    return { blob: original, audioOnly: result.kind === 'no-video' };
  } catch (err) {
    console.error('取出声音时出错，先保留整个视频：', err);
    return { blob: original };
  }
}

/** 优先按扩展名判断类型（不同系统给的 file.type 不统一） */
function mimeOf(file) {
  const ext = file.name.split('.').pop()?.toLowerCase();
  return MIME_BY_EXT[ext] ?? (/^(audio|video)\//.test(file.type) ? file.type : null);
}

/**
 * 读出用来解析标题、时长等信息的数据。
 * 小文件整个读；大的 MP4/MOV 视频只读开头的 ftyp 和 moov 两个盒子
 * （时长和标签都在 moov 里），免得几百 MB 的视频把手机内存撑爆。
 */
async function metadataBuffer(file) {
  if (file.size <= BIG_FILE) return file.arrayBuffer();

  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  if (String.fromCharCode(...head.subarray(4, 8)) !== 'ftyp') {
    return file.arrayBuffer(); // 不是 MP4/MOV，只能整个读
  }

  const parts = [];
  let pos = 0;
  while (pos + 8 <= file.size) {
    const h = new DataView(await file.slice(pos, pos + 16).arrayBuffer());
    let size = h.getUint32(0);
    const type = String.fromCharCode(h.getUint8(4), h.getUint8(5), h.getUint8(6), h.getUint8(7));
    if (size === 1) size = h.getUint32(8) * 2 ** 32 + h.getUint32(12);
    else if (size === 0) size = file.size - pos;
    if (size < 8) break;
    if (type === 'ftyp' || type === 'moov') parts.push(file.slice(pos, pos + size));
    if (type === 'moov') break;
    pos += size;
  }
  return new Blob(parts).arrayBuffer();
}

/**
 * 解析器算不出时长时，让浏览器自己加载试试。
 * iOS 可能不在没有点击的情况下加载音频，所以最多等 5 秒，拿不到就留空，
 * 等第一次播放时再补上（阶段 4）。
 */
function durationFromAudio(blob) {
  return new Promise((resolve) => {
    const audio = document.createElement('audio');
    const url = URL.createObjectURL(blob);
    const done = (value) => {
      clearTimeout(timer);
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(value) ? value : null);
    };
    const timer = setTimeout(() => done(null), 5000);
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => done(audio.duration);
    audio.onerror = () => done(null);
    audio.src = url;
  });
}

/**
 * 从相册选一张图片做封面：打开选择器（必须在点击的那一刻调用），
 * 返回压缩好的封面；取消返回 null，图片无法读取时抛出 ImportError。
 */
export async function pickCoverImage(picking) {
  const [file] = await picking;
  if (!file) return null;
  const cover = await makeThumbnail(file);
  if (!cover) throw new ImportError('这张图片无法读取');
  return cover;
}

export const IMAGE_ACCEPT = 'image/*';

/** 把封面缩小到 300px 以内，转成 JPEG，节省存储空间 */
async function makeThumbnail(imageBlob) {
  const url = URL.createObjectURL(imageBlob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, COVER_SIZE / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF'; // 透明的 PNG 转成 JPEG 时，透明部分是白色而不是黑色
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  } catch {
    return null; // 图片损坏就不要封面了，不影响导入
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 把导入出错的原因转成给用户看的一句话 */
export function reasonFor(err) {
  if (err instanceof ImportError) return err.message;
  if (err?.name === 'QuotaExceededError') return '手机存储空间不足';
  if (err?.name === 'ConstraintError') return '这个文件已经在歌曲库里了';
  return '文件无法读取';
}

function summary({ added, duplicate, failed }) {
  const parts = [];
  if (added) parts.push(`已导入 ${added} 首`);
  if (duplicate) parts.push(`${duplicate} 首已存在`);
  if (failed.length) {
    const first = failed[0];
    parts.push(`${failed.length} 首失败（${first.name}：${first.reason}${failed.length > 1 ? ' 等' : ''}）`);
  }
  return parts.join('，') || '没有导入新歌曲';
}
