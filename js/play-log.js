// 播放记录：记下最近发生的播放事件（按了什么、<audio> 报告了什么、App 是否在屏幕上），
// 用来排查只在 iPhone 锁屏时才出现的问题。只存在这台设备上，不会上传。
// 在「更多 → 播放记录」可以复制出来，发给开发者看。
const KEY = 'songnest.playlog';
const MAX = 300; // 只留最近这么多条

let entries = load();
let saveTimer = null;

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY));
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try { localStorage.setItem(KEY, JSON.stringify(entries)); } catch { /* 存不了就算了 */ }
}

/** 记一条。detail 是一小段说明文字，比如当前进度 */
export function logEvent(name, detail = '') {
  const now = new Date();
  const time = now.toTimeString().slice(0, 8) + '.' + String(now.getMilliseconds()).padStart(3, '0');
  const screen = document.visibilityState === 'visible' ? '亮' : '锁';
  entries.push(`${time} [${screen}] ${name}${detail ? ' ' + detail : ''}`);
  if (entries.length > MAX) entries = entries.slice(-MAX);
  // 合并成每 2 秒最多写一次；App 被挂起前（切到后台）立刻写
  if (!saveTimer) saveTimer = setTimeout(save, 2000);
}

/** 全部记录，一行一条 */
export function getLogText() {
  return entries.join('\n');
}

export function clearLog() {
  entries = [];
  save();
}

document.addEventListener('visibilitychange', () => {
  logEvent(document.visibilityState === 'visible' ? '打开了 App' : '离开了 App（锁屏或切走）');
  if (document.visibilityState === 'hidden') save();
});
window.addEventListener('pagehide', save);
