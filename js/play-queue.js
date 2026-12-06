// 播放队列：「接下来放哪首」的全部规则都在这里。
// 这个文件只管歌曲顺序，不碰 <audio>、数据库和页面，所以可以直接写自动测试（tests/play-queue.test.mjs）。
//
// 队列的两层结构：
//   songs —— 歌曲本身，保持用户看到的顺序（歌曲库或歌单的顺序）
//   order —— 播放顺序，是 songs 的下标数组。普通模式下是 [0,1,2,...]，随机模式下被打乱
//   pos   —— 当前播到 order 里的第几个
// 所以当前歌曲是 songs[order[pos]]。这样切换随机模式时不用改动 songs。
// 播放模式的规则见 docs/design.md 第 9 节。

/** 播放模式，按「循环切换」的顺序排列 */
export const MODES = ['loop', 'one', 'shuffle', 'order'];
export const MODE_LABELS = { loop: '列表循环', one: '单曲循环', shuffle: '随机播放', order: '顺序播放' };

/** random：测试时可以换成固定的数，让「随机」变得可预测 */
export function createQueue({ mode = 'loop', random = Math.random } = {}) {
  let songs = [];
  let order = [];
  let pos = -1;

  /** 0..n-1 打乱后的数组（Fisher–Yates 洗牌）。avoidFirst：尽量不让这个下标排在第一位 */
  function shuffledIndexes(n, avoidFirst = -1) {
    const a = Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    if (n > 1 && a[0] === avoidFirst) [a[0], a[1]] = [a[1], a[0]];
    return a;
  }

  /** 根据当前模式生成播放顺序，并让 songs[startIndex] 成为当前歌曲 */
  function buildOrder(startIndex) {
    if (mode === 'shuffle') {
      // 当前歌放在第一位，其余的打乱排在后面
      order = [startIndex, ...shuffledIndexes(songs.length).filter((i) => i !== startIndex)];
      pos = 0;
    } else {
      order = songs.map((_, i) => i);
      pos = startIndex;
    }
  }

  return {
    get mode() { return mode; },
    get length() { return songs.length; },
    /** 当前是第几首（从 1 开始） */
    get position() { return pos + 1; },

    current() {
      return songs[order[pos]] ?? null;
    },

    /** 换成一组新歌，从第 start 首开始 */
    set(list, start = 0) {
      songs = [...list];
      buildOrder(start);
    },

    /** 换成一组新歌并整个打乱，从打乱后的第一首开始（打开应用时用） */
    setShuffled(list) {
      songs = [...list];
      order = shuffledIndexes(songs.length);
      pos = 0;
    },

    clear() {
      songs = [];
      order = [];
      pos = -1;
    },

    /** 换播放模式。进入或离开随机模式时重新排顺序，但当前这首歌保持不变 */
    setMode(newMode) {
      if (!MODES.includes(newMode)) return false;
      const wasShuffle = mode === 'shuffle';
      mode = newMode;
      if (songs.length && wasShuffle !== (mode === 'shuffle')) buildOrder(order[pos]);
      return true;
    },

    /** 按播放顺序排好的全部歌曲（大屏播放页的「播放列表」抽屉用）。当前这首是第 position 首 */
    list() {
      return order.map((i) => songs[i]);
    },

    /** 跳到播放顺序里的第 index 首（从 0 开始）。超出范围返回 false，位置不变 */
    jumpTo(index) {
      if (!Number.isInteger(index) || index < 0 || index >= order.length) return false;
      pos = index;
      return true;
    },

    /** 有没有下一首：只有「顺序播放」到了最后一首时才没有 */
    hasNext() {
      return Boolean(this.current()) && (mode !== 'order' || pos < order.length - 1);
    },

    /**
     * 自然放完后会接着放哪首（不改变当前状态）。
     * 单曲循环不换歌；随机模式一轮结束时还没洗牌，算不出来。这两种情况返回 null
     */
    peekNext() {
      if (!this.current() || mode === 'one') return null;
      if (pos < order.length - 1) return songs[order[pos + 1]];
      if (mode === 'loop') return songs[order[0]];
      return null;
    },

    /**
     * 往后走一首。返回 false 表示没有下一首了（顺序播放到了最后），位置不变。
     * 随机模式一轮放完会重新打乱再来一轮（尽量不让刚放完的歌马上又是第一首）
     */
    advance() {
      if (!this.current()) return false;
      if (pos < order.length - 1) {
        pos++;
      } else if (mode === 'order') {
        return false;
      } else if (mode === 'shuffle') {
        order = shuffledIndexes(songs.length, order[pos]);
        pos = 0;
      } else {
        pos = 0; // 列表循环、单曲循环：回到第一首
      }
      return true;
    },

    /**
     * 往前走一首。返回 false 表示前面没有了（随机、顺序模式下的第一首），位置不变。
     * 列表循环、单曲循环下，第一首再往前绕到最后一首
     */
    back() {
      if (!this.current()) return false;
      if (pos > 0) {
        pos--;
      } else if (mode === 'loop' || mode === 'one') {
        pos = order.length - 1;
      } else {
        return false;
      }
      return true;
    },

    /** 用新信息替换队列里 id 相同的歌。返回它是不是当前这首 */
    replace(updated) {
      let isCurrent = false;
      songs = songs.map((s, i) => {
        if (s.id !== updated.id) return s;
        if (i === order[pos]) isCurrent = true;
        return updated;
      });
      return isCurrent;
    },

    /**
     * 从队列去掉一首。返回 { found, wasCurrent }。
     * 去掉的是当前这首时，当前位置就落在原来的下一首上（是最后一首就回到第一首）
     */
    remove(id) {
      const removed = songs.findIndex((s) => s.id === id);
      if (removed === -1) return { found: false, wasCurrent: false };
      const wasCurrent = this.current()?.id === id;
      // order 里比它大的下标都要减 1；如果它在当前位置之前，当前位置也往前挪一格
      const removedAt = order.indexOf(removed);
      songs.splice(removed, 1);
      order = order.filter((i) => i !== removed).map((i) => (i > removed ? i - 1 : i));
      if (removedAt < pos) pos--;
      if (!songs.length) pos = -1;
      else if (pos >= order.length) pos = 0;
      return { found: true, wasCurrent };
    },
  };
}
