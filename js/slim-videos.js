// 给以前导入的视频「瘦身」：v14 以前存的是整个视频，这里一首一首换成只有声音的文件。
// 歌曲 id 不变，所以歌名、封面、歌单都不受影响。取不出声音的保留原视频。
import { getAllSongs, getAudio, getSongsByIds, replaceSongAudio, updateSong } from './db.js';
import { maybeVideo } from './importer.js';
import { refreshSong } from './player.js';
import { extractAudio } from './video-audio.js';

let running = false;
export const isSlimming = () => running;

/** 还没处理过的视频歌曲（audioOnly 的含义见 importer.js 的 withoutPicture） */
export function videosToSlim(songs) {
  return songs.filter((s) => s.audioOnly === undefined && maybeVideo(s));
}

/**
 * 依次处理。每首单独保存，中途关掉应用也不会坏，下次接着处理剩下的。
 * 返回 { slimmed 瘦身了几首, kept 取不出声音的, failed 出错可以再试的, saved 省下多少字节 }
 */
export async function slimVideos(onProgress = () => {}) {
  const result = { slimmed: 0, kept: 0, failed: 0, saved: 0 };
  if (running) return result;
  running = true;
  try {
    const songs = videosToSlim(await getAllSongs());
    for (const [i, song] of songs.entries()) {
      onProgress(i, songs.length);
      try {
        await slimOne(song, result);
      } catch (err) {
        console.error(`瘦身失败：${song.title}`, err);
        result.failed++;
      }
    }
  } finally {
    running = false;
  }
  return result;
}

async function slimOne(song, result) {
  const original = await getAudio(song.id);
  if (!original) throw new Error('找不到音频文件');
  const extracted = await extractAudio(original);

  // 处理期间用户可能删掉了这首歌，或者换了音频文件：那就不动它
  const [now] = await getSongsByIds([song.id]);
  if (!now || now.fileKey !== song.fileKey) return;

  if (extracted.kind !== 'audio') {
    await updateSong(song.id, { audioOnly: extracted.kind === 'no-video' });
    if (extracted.kind === 'unsupported') result.kept++;
    return;
  }
  const { blob } = extracted;
  const updated = await replaceSongAudio(song.id, blob, { mimeType: blob.type, fileSize: blob.size, audioOnly: true });
  result.slimmed++;
  result.saved += original.size - blob.size;
  refreshSong(updated, { audioChanged: true });
}
