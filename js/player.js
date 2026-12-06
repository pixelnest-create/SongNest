// 播放器：应用里其他文件都通过这里控制播放。
// 真正的工作分在两个文件里：
//   play-queue.js    —— 队列规则：下一首、上一首、随机、删歌后放哪首（纯逻辑，有自动测试）
//   player-engine.js —— 操作 <audio>：装歌、静音桥、自动补救（有自动测试，用假的 <audio> 模拟锁屏）
// 这个文件只负责把它们接到真正的 <audio>、数据库和页面上。
//
// 界面通过下面导出的函数控制播放，通过监听事件得知变化：
//   'player:change'  歌曲、播放/暂停、模式等状态变了（detail 是 getState() 的结果）
//   'player:time'    播放进度变了（每秒触发几次）
//   'player:error'   某首歌无法播放
import { getAllSongs, getAudio, onDBTrouble, updateSong } from './db.js';
import { logEvent } from './play-log.js';
import { MODES, MODE_LABELS } from './play-queue.js';
import { createPlayer } from './player-engine.js';

export { MODES, MODE_LABELS };

const MODE_KEY = 'songnest.mode';

onDBTrouble(logEvent);

const player = createPlayer({
  audio: new Audio(),
  bridgeAudio: new Audio(),
  getAudio,
  updateSong,
  log: logEvent,
  emit: (type, detail) => window.dispatchEvent(new CustomEvent(type, { detail })),
  isVisible: () => document.visibilityState === 'visible',
  mode: loadMode(),
  saveMode: (mode) => {
    try { localStorage.setItem(MODE_KEY, mode); } catch { /* 隐私模式下可能无法保存，忽略 */ }
  },
});

export const { getState, getQueue, jumpTo, playQueue, play, pause, toggle, next, prev, seek, refreshSong, removeSong, isBridging } = player;

/** 切换到下一种播放模式，返回新模式 */
export function cycleMode() {
  const { mode } = getState();
  const nextMode = MODES[(MODES.indexOf(mode) + 1) % MODES.length];
  player.setMode(nextMode);
  return nextMode;
}

/**
 * 应用启动时调用：像网易云那样，把整个歌曲库打乱，切到「随机播放」，装好第一首，然后开始播放。
 * iPhone 和大多数浏览器不允许网页没经过用户点击就出声，
 * 被拦下的话，就等用户在页面上随便点一下时再开始（见 startOnFirstTap）。
 * onReady：第一首装好后调用（应用用它打开大屏播放页）
 */
export async function startShuffleAll({ onReady } = {}) {
  if (getState().song) return;
  const songs = await getAllSongs();
  const result = await player.startShuffled(songs, { onReady });
  if (result === 'blocked') startOnFirstTap();
}

/**
 * 等用户第一次点页面时开始播放。
 * 点的是某首歌、播放/上一首/下一首按钮、底部播放栏或输入框，就交给它们自己处理，这里不管。
 * 点大屏播放页的封面、空白处也会开始播放
 */
const SELF_HANDLED = '[data-action="play"], [data-action="jump"],[data-action="toggle"], [data-action="prev"], [data-action="next"], #player-bar, input, label';
function startOnFirstTap() {
  const handler = (e) => {
    document.removeEventListener('click', handler, true);
    if (player.unlocked) return; // 用户已经自己按过播放了
    if (e.target.closest?.(SELF_HANDLED)) return;
    play();
  };
  document.addEventListener('click', handler, true);
}

function loadMode() {
  try {
    const saved = localStorage.getItem(MODE_KEY);
    if (MODES.includes(saved)) return saved;
  } catch { /* 读不到就用默认值 */ }
  return 'loop';
}

// v8 以前会记住上次的播放队列和进度，v8 改成每次打开都随机播放后就没再用了：清掉旧数据
try {
  localStorage.removeItem('songnest.session');
  localStorage.removeItem('songnest.position');
} catch { /* 忽略 */ }
