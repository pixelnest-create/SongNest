// 播放核心：操作 <audio>，把「队列规则」（play-queue.js）变成真正的声音。
// 它用到的外部东西（<audio>、数据库、记录、事件、屏幕亮不亮）都从参数传进来，
// 所以自动测试可以换成假的（tests/player-engine.test.mjs），在电脑上模拟锁屏的各种情况。
// 真正的应用通过 player.js 使用它。
//
// 文件分成几段，每段只管一件事：
//   1. 状态         —— 所有会变的东西都在这里，一眼能看全
//   2. 对外接口     —— 播放、暂停、上一首、下一首……
//   3. 装歌         —— 从数据库读出音频交给 <audio>，以及提前读好下一首
//   4. 静音桥       —— 锁屏换歌时让声音不断（v10、v11）
//   5. 自动补救     —— <audio> 卡住、歌曲失效、锁屏暂停后继续没声音的所有办法都集中在这里（v4、v12、v15、v17）
//   6. <audio> 事件 —— 所有监听都在这一段
import { createQueue } from './play-queue.js';

const STALE_PAUSE_MS = 5 * 60 * 1000; // 暂停超过 5 分钟，继续播放前先重新装一次歌
const RESUME_CHECK_MS = 1500;         // 按「继续」后多久检查进度有没有动
const STUCK_MS = 3000;                // 看门狗：播放中进度多久没动算卡住
const BRIDGE_LEAD = 4;                // 离一首歌结束还剩几秒时开始放静音桥
const BRIDGE_MAX_MS = 30000;          // 一首歌放完后，下一首 30 秒还没响就放弃，免得一直放静音费电
const LOAD_MAX_MS = 30000;            // 歌曲读不出来时，最多反复试多久
const RETRY_MIN_MS = 500;             // 每次重试之间等多久：从这里开始，每次翻倍
const REREAD_GAP = 5;                 // 重新读过的歌，正常放过这么多秒，就算真的好了
const RETRY_MAX_MS = 30000;           // 提前读下一首失败时，最长隔多久再试
const HOLD_MAX_MS = 10 * 60 * 1000;   // 锁屏暂停时，最多用静音撑多久（见第 5 段 E）

// 记进「播放记录」的 <audio> 事件（timeupdate 太频繁，不记）
const EVENT_NAMES = {
  play: '开始播放', playing: '真的出声了', pause: '暂停', ended: '一首放完', waiting: '等待数据',
  stalled: '数据卡住', emptied: '清空', error: '出错',
};

/**
 * @param {object} deps
 * @param {HTMLAudioElement} deps.audio       放歌的 <audio>
 * @param {HTMLAudioElement} deps.bridgeAudio 静音桥用的第二个 <audio>
 * @param {(id: string) => Promise<Blob>} deps.getAudio 从数据库读一首歌的音频
 * @param {(id: string, changes: object) => Promise} deps.updateSong
 * @param {(type: string, detail?: object) => void} deps.emit 发出 player:change 等事件
 * @param {(name: string, detail?: string) => void} deps.log  写「播放记录」
 * @param {() => boolean} deps.isVisible App 是否开在屏幕上（false = 锁屏或在别的 App）
 * @param {(mode: string) => void} [deps.saveMode] 播放模式变了，记下来
 * @param {string} [deps.mode] 启动时的播放模式
 * @param {() => number} [deps.random]
 */
export function createPlayer({
  audio, bridgeAudio, getAudio, updateSong, emit, log, isVisible, saveMode = () => {}, mode = 'loop', random,
}) {
  // ================= 1. 状态 =================
  const queue = createQueue({ mode, random });
  audio.preload = 'auto';
  audio.loop = queue.mode === 'one';

  let songURL = null;    // 当前歌曲的临时网址。<audio> 里可能装着它，也可能装着静音（见 holdsSong）
  let loading = null;    // 正在从数据库读歌：{ wantPlay }。读取期间用户按播放/暂停，只改 wantPlay
  let pendingSeek = null; // 音频还没加载好时要跳到的位置，加载好后再真正跳过去
  let pausedAt = 0;      // 什么时候暂停的（判断是不是「暂停了很久」）
  let unlocked = false;  // 用户点过一次，iOS 允许出声了
  let prefetched = null; // 提前读好的下一首：{ id, url }
  let prefetching = null; // 正在提前读的那首的 id（避免重复读）
  let prefetchFailed = null; // 提前读失败了：{ id, wait, retryAt }，到时间才再试，免得一直读数据库费电
  let silenceURL = null;
  let hold = null;       // 锁屏时按了暂停，正用静音撑着：{ time: 停在第几秒, since }（见第 5 段 E）

  /** <audio> 里装的正是当前这首歌（不是静音、不是空的） */
  function holdsSong() {
    return songURL != null && audio.src === songURL;
  }

  /** 真的在放歌：装着当前这首、没暂停、也没在读新歌 */
  function isPlayingSong() {
    return holdsSong() && !audio.paused && !loading;
  }

  // ================= 2. 对外接口 =================

  /** 当前状态的快照 */
  function getState() {
    const song = queue.current();
    return {
      song,
      // 读取新歌期间，按「用户想不想播放」显示，避免播放按钮闪一下
      playing: Boolean(song) && (loading ? loading.wantPlay : !audio.paused && !hold),
      // 只有 <audio> 里装的正是当前这首歌时，才用它的进度和时长（等待期间可能在播静音）
      // 「待跳转位置」只在音频还没加载时显示；音频已经能用了，就以它的真实进度为准
      currentTime: !song ? 0
        : pendingSeek != null && audio.readyState < 1 ? pendingSeek
        : holdsSong() ? audio.currentTime || 0
        : pendingSeek ?? 0,
      duration: !song ? 0
        : holdsSong() && Number.isFinite(audio.duration) ? audio.duration
        : song.duration ?? 0,
      mode: queue.mode,
      hasNext: queue.hasNext(),
      position: queue.position,
      total: queue.length,
    };
  }

  function changed() {
    emit('player:change', getState());
  }

  /**
   * 把一组歌曲作为播放队列，从第 start 首开始播放。
   * 必须在点击事件里直接调用（iOS 要求播放由用户操作触发）。
   */
  function playQueue(songs, start = 0) {
    unlock();
    queue.set(songs, start);
    return load(true);
  }

  /** 按播放顺序排好的队列，给「播放列表」抽屉显示用。index 是当前这首的位置（从 0 开始） */
  function getQueue() {
    return { songs: queue.list(), index: queue.position - 1 };
  }

  /**
   * 在播放列表里点了第 index 首（播放顺序里的位置，从 0 开始）。
   * 点的就是正在放的这首：没在播就接着播，不从头开始。
   * 必须在点击事件里直接调用（iOS 要求播放由用户操作触发）。
   */
  function jumpTo(index) {
    if (!queue.current()) return;
    if (index === queue.position - 1) {
      if (!getState().playing) play();
      return;
    }
    unlock();
    if (!queue.jumpTo(index)) return;
    return load(true);
  }

  /** 播放（已经在播就什么都不做）。锁屏界面的「播放」按钮也用这个 */
  function play() {
    if (!queue.current()) return;
    unlock();
    if (loading) {
      loading.wantPlay = true; // 新歌还没读完：只记下用户的意思
      if (!isVisible() && audio.paused) playSilence();
      changed();
      return;
    }
    if (hold) { // 锁屏暂停后继续（见第 5 段 E）
      resumeFromHold();
      return;
    }
    if (!holdsSong()) { // 上次没读出来（见 giveUp）：重新读一次
      load(true, pendingSeek);
      return;
    }
    if (!audio.paused) return;
    if (rescueStalePause()) return;
    applyPendingSeek();
    audio.play().catch(playFailed);
    watchResume();
  }

  /** 暂停 */
  function pause() {
    if (!queue.current() || hold) return;
    stopBridge();
    if (!isVisible() && !loading && isPlayingSong()) {
      startHold();
      return;
    }
    if (loading) {
      loading.wantPlay = false;
      audio.pause(); // 可能正用静音撑着，也要停下，不然一直费电
      changed();
      return;
    }
    audio.pause();
  }

  function toggle() {
    if (getState().playing) pause();
    else play();
  }

  /**
   * 下一首。
   * @param {boolean} auto 是不是一首歌自然放完后自动调用的
   */
  function next(auto = false) {
    const before = queue.current();
    if (!before) return;
    if (!auto) unlock();
    if (!queue.advance()) {
      stopBridge(); // 顺序播放：最后一首放完就停下
      changed();
      return;
    }
    // 下一首还是同一首歌（队列里只有一首）：直接从头再放，不用重新从数据库读
    if (queue.current() === before && !loading && holdsSong()) {
      audio.currentTime = 0;
      audio.play().catch(playFailed);
      return;
    }
    return load(true);
  }

  /** 上一首：当前歌已经放了 3 秒以上时，先回到这首歌的开头 */
  function prev() {
    if (!queue.current()) return;
    unlock();
    if (loading) return; // 新歌还没读完，忽略
    if (getState().currentTime > 3 || queue.length === 1) {
      seek(0);
      if (audio.paused) play();
      return;
    }
    if (!queue.back()) {
      seek(0); // 随机、顺序模式下没有「更前面」了，回到开头
      return;
    }
    return load(true);
  }

  /** 跳到第 seconds 秒 */
  function seek(seconds) {
    if (!queue.current() || !Number.isFinite(seconds)) return;
    if (hold) {
      // 正用静音撑着：<audio> 里是静音，只记下新位置，继续时从这里开始
      hold.time = seconds;
      pendingSeek = seconds;
      changed();
      return;
    }
    if (audio.readyState >= 1) {
      pendingSeek = null;
      audio.currentTime = seconds;
    } else {
      // 音频还没加载：先记下来，加载好再跳
      pendingSeek = seconds;
      emit('player:time', getState());
    }
  }

  /** 换播放模式 */
  function setMode(newMode, { silent = false } = {}) {
    if (!queue.setMode(newMode)) return;
    audio.loop = newMode === 'one'; // 单曲循环交给浏览器自己处理，最可靠
    saveMode(newMode);
    if (!silent) changed();
  }

  /**
   * 打开应用时：把整个歌曲库打乱，装好第一首，然后试着直接播放。
   * 返回 'playing'（开始出声了）、'blocked'（浏览器要求先点一下）或 'skipped'（期间用户自己操作过了）
   */
  async function startShuffled(songs, { onReady } = {}) {
    if (queue.length || !songs.length) return 'skipped';
    setMode('shuffle', { silent: true });
    queue.setShuffled(songs);
    const first = queue.current();
    await load(false);
    if (queue.current() !== first || unlocked) return 'skipped';
    onReady?.();
    try {
      await audio.play(); // 电脑上有时可以直接出声
      return 'playing';
    } catch {
      return 'blocked';
    }
  }

  /**
   * 一首歌的信息被修改后调用，让播放队列里的这首歌也换成新信息。
   * audioChanged：音频文件被替换了。如果正好是当前这首，就重新加载（从头播放）
   */
  function refreshSong(updated, { audioChanged = false } = {}) {
    const isCurrent = queue.replace(updated);
    if (audioChanged) dropPrefetched(updated.id); // 提前读好的是旧文件，作废
    if (isCurrent && audioChanged) return load(getState().playing);
    if (isCurrent) changed();
  }

  /**
   * 一首歌被删除后调用：从播放队列里去掉它。
   * 正在播放的就是这首 → 接着放队列里的下一首；队列空了 → 回到「未在播放」。
   */
  function removeSong(id) {
    const wasPlaying = getState().playing;
    const { found, wasCurrent } = queue.remove(id);
    if (!found) return;
    dropPrefetched(id);
    if (!queue.length) stopAndClear();
    else if (wasCurrent) load(wasPlaying);
    else changed();
  }

  /** 清空播放器：停止播放、清空队列 */
  function stopAndClear() {
    loading = null; // 作废正在进行的加载
    pendingSeek = null;
    stopBridge();
    unloadAudio();
    queue.clear();
    changed();
  }

  // ================= 3. 装歌 =================

  /** 读取当前歌曲的音频文件，autoplay 为 true 就读完后播放。startAt：从第几秒开始 */
  async function load(autoplay, startAt = null) {
    const job = { wantPlay: autoplay };
    hold = null; // 换歌了，不再撑着
    loading = job;
    pendingSeek = startAt;
    const song = queue.current();
    // 换歌时旧歌立刻停下。但不要打断刚开始的「解锁静音」，那是 iOS 允许播放的关键
    if (holdsSong()) audio.pause();
    changed(); // 先让界面立刻显示新歌名，不用等文件读完

    let url;
    if (prefetched?.id === song.id) {
      // 下一首已经提前读好了：直接用，中间没有任何等待。
      // 锁屏时一首歌放完，iOS 只给很短的时间切到下一首，有等待就可能被系统停掉
      url = prefetched.url;
      prefetched = null;
    } else {
      // 没提前读好，要等数据库。锁屏时这段没有声音的空档可能让 iOS 把应用挂起，
      // 所以先在 <audio> 里循环播静音把空档撑住
      if (autoplay && !isVisible()) playSilence();
      let blob;
      try {
        blob = await readWithRetry(song.id, () => loading !== job);
      } catch (err) {
        if (loading === job) giveUp(Object.assign(new Error('数据库连不上'), { name: 'DatabaseLostError', cause: err }));
        return;
      }
      if (loading !== job) return; // 读取期间用户又换了歌，放弃这次
      if (!blob) {
        giveUp(new Error('找不到音频文件'));
        return;
      }
      url = URL.createObjectURL(blob);
    }
    loading = null;

    if (songURL && songURL !== url) URL.revokeObjectURL(songURL);
    songURL = url;
    audio.src = songURL;
    audio.loop = queue.mode === 'one';

    if (job.wantPlay) await audio.play().catch(playFailed);
    changed();
  }

  /**
   * 从数据库读一首歌，连不上就隔一会儿再试，最多 LOAD_MAX_MS。
   * 没有这首歌返回 null；一直连不上就抛出错误
   */
  async function readWithRetry(id, cancelled) {
    const deadline = Date.now() + LOAD_MAX_MS;
    for (let wait = RETRY_MIN_MS; ; wait *= 2) {
      try {
        return await withTimeout(getAudio(id), deadline - Date.now());
      } catch (err) {
        log('读不出歌曲', `${err?.name} ${err?.message}`);
        if (cancelled() || Date.now() + wait >= deadline) throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (cancelled()) return null;
    }
  }

  /** 这首歌读不出来：全部停下（包括静音），老实显示成「暂停」。用户再按播放会重新读 */
  function giveUp(error) {
    loading = null;
    log('放弃读取', error.message);
    stopBridge();
    unloadAudio();
    changed();
    reportError(error);
  }

  /** 停下并清空 <audio> */
  function unloadAudio() {
    hold = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (songURL) URL.revokeObjectURL(songURL);
    songURL = null;
  }

  /** 提前把下一首的音频文件从数据库读出来，准备好网址 */
  async function prefetchNext() {
    const song = queue.peekNext();
    if (!song || prefetched?.id === song.id || prefetching === song.id || song.id === queue.current()?.id) return;
    if (prefetchFailed?.id === song.id && Date.now() < prefetchFailed.retryAt) return;
    prefetching = song.id;
    const blob = await withTimeout(getAudio(song.id), LOAD_MAX_MS).catch((err) => {
      log('提前读下一首失败', `${err?.name} ${err?.message}`);
      return null;
    });
    if (prefetching === song.id) prefetching = null;
    if (blob) {
      prefetchFailed = null;
    } else {
      const wait = prefetchFailed?.id === song.id ? Math.min(prefetchFailed.wait * 2, RETRY_MAX_MS) : RETRY_MIN_MS;
      prefetchFailed = { id: song.id, wait, retryAt: Date.now() + wait };
    }
    if (!blob || queue.peekNext()?.id !== song.id) return; // 读完时「下一首」已经变了
    if (prefetched) URL.revokeObjectURL(prefetched.url);
    prefetched = { id: song.id, url: URL.createObjectURL(blob) };
  }

  function dropPrefetched(id) {
    if (prefetched?.id !== id) return;
    URL.revokeObjectURL(prefetched.url);
    prefetched = null;
  }

  /** 音频已经能用了，就把记下的「待跳转位置」真正跳过去 */
  function applyPendingSeek() {
    if (pendingSeek == null || !holdsSong() || audio.readyState < 1) return;
    const time = pendingSeek;
    pendingSeek = null;
    audio.currentTime = time;
  }

  /**
   * iOS 解锁：iOS 只允许在用户点击的那一刻开始播放。
   * 但我们要先从数据库读文件（需要等待），等读完时「点击的那一刻」已经过去了。
   * 办法：点击时先用同一个 <audio> 播一段静音，这个元素就被「解锁」了，之后再放别的不会被拦。
   */
  function unlock() {
    primeBridge(); // 静音桥也要趁这次点击解锁
    if (unlocked) return;
    unlocked = true;
    // 已经装好了一首真正的歌：接下来对它调用 play() 本身就能解锁，不要用静音把它换掉
    if (holdsSong()) return;
    const silence = getSilenceURL();
    audio.src = silence;
    audio.play().then(() => {
      if (audio.src === silence) audio.pause();
    }).catch(() => {});
  }

  /** 在 <audio> 里循环播放静音，直到换成真正的歌（load 里会重新设置 src 和 loop） */
  function playSilence() {
    audio.src = getSilenceURL();
    audio.loop = true;
    audio.play().catch(() => {});
  }

  function getSilenceURL() {
    silenceURL ??= silentWavURL();
    return silenceURL;
  }

  // ================= 4. 静音桥：锁屏换歌时让声音不断 =================
  // iPhone 锁屏后，网页只有「正在出声」时才会继续运行。一首歌放完到下一首响起之间有个很短的空档，
  // iOS 有时就在这时把网页挂起，下一首要等打开 App 才响（v10）。
  // 办法：用第二个 <audio> 在一首歌最后几秒开始循环放静音，等下一首真正响起来再停。
  // 注意（v11）：锁屏界面可能把这个静音播放器当成「正在播放的那个」，按暂停就没反应。
  // 所以平时把它的内容清空（系统就不会选中它），只在换歌那几秒装上静音；
  // 那几秒里锁屏按钮被它接走了，也会转给真正的播放器（见 isBridging 和第 6 段的监听）。
  const bridge = { primed: false, active: false, startedAt: 0 };
  bridgeAudio.loop = true;

  /** 正在用静音桥换歌 */
  function isBridging() {
    return bridge.active;
  }

  /**
   * 在用户点击时调用：叫它播放、马上又停下，这个元素以后就能在后台播放了。
   * iOS 在「点击时调用了 play()」的那一刻就解锁这个元素，不需要它真的出声。
   * v16：以前等它真的放起来才停，它比真正的歌晚一点开始，锁屏界面就把它当成了「正在播放的那个」：
   * 显示成暂停、进度不走、按钮全都没用。现在当场就停，它根本不会出声，锁屏界面只认真正的歌。
   */
  function primeBridge() {
    if (bridge.primed) return;
    bridge.primed = true;
    bridgeAudio.src = getSilenceURL();
    bridgeAudio.play().catch((err) => {
      // 被下面的 pause() 打断（AbortError）是正常的；被浏览器拦下才算没解锁，下次点击再试
      if (err?.name === 'NotAllowedError') bridge.primed = false;
    });
    if (!bridge.active) emptyBridge();
  }

  function startBridge() {
    if (!bridge.primed || bridge.active) return;
    bridge.active = true;
    bridge.startedAt = Date.now();
    log('静音桥：开始');
    bridgeAudio.src = getSilenceURL();
    bridgeAudio.play().catch(() => {
      bridge.active = false;
      emptyBridge();
    });
  }

  function stopBridge() {
    if (!bridge.active) return;
    bridge.active = false; // 先改状态再暂停，下面的 'pause' 监听就知道这是我们自己停的
    log('静音桥：停止');
    emptyBridge();
  }

  /** 停下并清空内容：没有内容的播放器，锁屏界面不会把它当成「正在播放的那个」 */
  function emptyBridge() {
    bridgeAudio.pause();
    if (bridgeAudio.hasAttribute('src')) {
      bridgeAudio.removeAttribute('src');
      bridgeAudio.load();
    }
  }

  /** 播放中定时调用：快放完了就搭桥；用户往回拖了进度，就把桥撤掉 */
  function updateBridge() {
    if (audio.paused || !holdsSong() || audio.loop || !Number.isFinite(audio.duration)) return;
    const left = audio.duration - audio.currentTime;
    if (left < BRIDGE_LEAD) {
      if (queue.hasNext()) startBridge();
    } else if (left > BRIDGE_LEAD + 2) {
      stopBridge();
    }
  }

  // ================= 5. 自动补救 =================
  // iPhone 有时让 <audio> 卡住：说自己在播放，进度却不动、没声音。所有补救办法都在这一段：
  //   A. 暂停很久后按继续     → 先重新装一次这首歌（只在亮屏时，v4/v5）
  //   B. 按继续后 1.5 秒进度不动 → 暂停再播放一次（亮屏锁屏都做，v12）；锁屏时还不动 → D
  //   C. 看门狗：播放中 3 秒不动  → 暂停再播放 → 重新装歌 → 还不行就停下（只在亮屏时）
  //   D. <audio> 报告出错         → 从数据库重新读一次这首歌，接着原来的位置放（亮屏锁屏都做，v15）
  //   E. 锁屏时按暂停             → 不真的停，改放静音撑着，继续时换回这首歌（只在锁屏时，v17）
  // 锁屏时 A、C 不重新装歌：iPhone 锁屏时可能不允许，装了反而彻底没声音（v5 修过的问题）。
  // D 是确定歌已经放不出来了才做，所以锁屏也试。

  /** 暂停再播放一次，和用户手动点两下一样 */
  function kick(reason) {
    log('自动补救：暂停再播放', reason);
    audio.pause();
    audio.play().catch(playFailed);
  }

  /** 重新装一次当前这首歌，从第 time 秒开始播放（音频加载好后由 applyPendingSeek 跳过去） */
  function reloadAt(time) {
    pendingSeek = Number.isFinite(time) && time > 0 ? time : null;
    pausedAt = 0;
    audio.src = songURL; // 即使网址一样，重新赋值也会让 <audio> 从头加载
    audio.loop = queue.mode === 'one';
    audio.play().catch(playFailed);
    changed();
  }

  /**
   * D：iPhone 在后台断开数据库时，之前读出来的歌（临时网址）也可能一起失效。
   * 重新读一次通常就好了。同一首歌在同一个位置又出错，说明文件本身有问题，不再试。
   * 返回 true 表示已经在处理了
   */
  let reread = null; // 上次重新读的是哪首、在第几秒
  function rescueDeadSong() {
    const song = queue.current();
    const time = pendingSeek ?? (audio.currentTime || 0);
    if (reread?.id === song.id && Math.abs(time - reread.time) < REREAD_GAP) {
      reread = null;
      return false;
    }
    reread = { id: song.id, time };
    log('自动补救：从数据库重新读这首歌', `${time.toFixed(1)}s`);
    if (prefetched) dropPrefetched(prefetched.id); // 提前读好的多半也失效了
    load(!audio.paused, time > 0 ? time : null);
    return true;
  }

  /** A：暂停了很久，iPhone 可能已经悄悄释放了这首歌。返回 true 表示已经处理了 */
  function rescueStalePause() {
    const stale = pausedAt && Date.now() - pausedAt > STALE_PAUSE_MS;
    if (!stale || !holdsSong() || !isVisible()) return false;
    reloadAt(pendingSeek ?? audio.currentTime);
    return true;
  }

  /** B：按继续后过一会儿检查进度有没有动 */
  let resumeTimer = null;
  function watchResume() {
    clearTimeout(resumeTimer);
    const song = queue.current();
    const startTime = audio.currentTime;
    resumeTimer = setTimeout(() => {
      if (queue.current() !== song || !isPlayingSong()) return;
      if (audio.currentTime !== startTime) return; // 已经在走了，没问题
      kick('继续后 1.5 秒进度没动');
      // 亮屏时后面交给看门狗。锁屏时看门狗不动手，这里再看一次：还是没动，多半是歌已经失效了
      resumeTimer = setTimeout(() => {
        if (isVisible() || queue.current() !== song || !isPlayingSong() || audio.currentTime !== startTime) return;
        rescueDeadSong();
      }, STUCK_MS);
    }, RESUME_CHECK_MS);
  }

  /** C：看门狗，每秒检查一次。每步补救之间等 3 秒看有没有好 */
  const watchdog = { lastTime: -1, lastMoveAt: 0, step: 0 };
  setInterval(() => {
    if (!isPlayingSong() || audio.seeking || !isVisible()) {
      watchdog.lastTime = -1;
      return;
    }
    const now = Date.now();
    if (audio.currentTime !== watchdog.lastTime) {
      // 一秒内正常往前走了一点，才算真的好了，补救从头算
      // （重新装歌时进度会先跳回 0 再跳回原处，那不算）
      const moved = audio.currentTime - watchdog.lastTime;
      if (watchdog.lastTime >= 0 && moved > 0 && moved < 2) watchdog.step = 0;
      watchdog.lastTime = audio.currentTime;
      watchdog.lastMoveAt = now;
      return;
    }
    if (now - watchdog.lastMoveAt <= STUCK_MS) return;
    watchdog.lastMoveAt = now; // 下一步再等 3 秒
    watchdog.step++;
    if (watchdog.step === 1) {
      kick('看门狗：进度 3 秒没动');
    } else if (watchdog.step === 2) {
      log('自动补救：重新装这首歌');
      reloadAt(pendingSeek ?? audio.currentTime);
    } else {
      log('自动补救失败，改为暂停');
      watchdog.step = 0;
      audio.pause(); // 老实显示成「暂停」，用户点一下播放就好
    }
  }, 1000);

  // ---------- E. 锁屏时暂停：用静音撑着（v17） ----------
  // iPhone 的已知问题（WebKit bug 243258）：主屏幕 App 在锁屏时暂停超过几秒，网页就被挂起了，
  // 之后在锁屏按「继续」，<audio> 说自己在播放，其实没声音、进度不动，要打开 App 才响。
  // 自动补救 B、D 都救不回来（播放记录证实过）。但锁屏换歌一直没问题，因为中间一直有东西在出声。
  // 所以锁屏时按暂停：不真的停，而是换成循环放静音，记下停在第几秒；按继续时再换回这首歌、跳回原处。
  // 打开 App 或撑了 HOLD_MAX_MS 还没继续，就改成真正的暂停（省电）。

  function startHold() {
    const time = audio.currentTime || 0;
    hold = { time, since: Date.now() };
    pendingSeek = time;
    log('锁屏暂停：用静音撑着', `${time.toFixed(1)}s`);
    playSilence();
    changed();
  }

  function resumeFromHold() {
    const { time } = hold;
    hold = null;
    log('锁屏继续：换回这首歌', `${time.toFixed(1)}s`);
    reloadAt(time);
    watchResume();
  }

  /** 撑着期间（静音的 timeupdate 里）检查：打开了 App 或撑太久，就改成真正的暂停 */
  function checkHold() {
    const tooLong = Date.now() - hold.since > HOLD_MAX_MS;
    if (!isVisible() && !tooLong) return;
    const { time } = hold;
    hold = null;
    log('改成真正的暂停', tooLong ? '撑太久了' : '打开了 App');
    pendingSeek = time > 0 ? time : null;
    audio.src = songURL; // 装回这首歌，但不播放；用户按播放时从原处开始
    audio.loop = queue.mode === 'one';
    changed();
  }

  // ================= 6. <audio> 事件 =================

  for (const [type, name] of Object.entries(EVENT_NAMES)) {
    audio.addEventListener(type, () => {
      const what = holdsSong() ? queue.current()?.title ?? '' : '（静音）';
      log(name, `${audio.currentTime.toFixed(1)}s ${what}`);
    });
  }

  audio.addEventListener('play', () => {
    pausedAt = 0;
    changed();
  });

  audio.addEventListener('playing', () => {
    applyPendingSeek(); // 保险：万一 loadedmetadata 时没跳成功
    if (!holdsSong()) return;
    stopBridge();   // 下一首已经响了，不用再垫静音
    prefetchNext(); // 趁空闲提前读好下一首
  });

  audio.addEventListener('pause', () => {
    changed();
    if (!holdsSong()) return;
    pausedAt = Date.now();
    // 不是「放完了」也不是「正在换歌」，而是被暂停了（用户按了暂停、来电话等）：静音桥也停下
    if (!audio.ended && !loading) stopBridge();
  });

  audio.addEventListener('emptied', changed);
  audio.addEventListener('seeked', () => {
    if (holdsSong()) changed(); // 循环放静音时每一圈都会触发，不用理
  });

  audio.addEventListener('timeupdate', () => {
    if (hold) {
      checkHold();
      return;
    }
    applyPendingSeek();
    if (reread && isPlayingSong() && Math.abs(audio.currentTime - reread.time) >= REREAD_GAP) reread = null;
    emit('player:time', getState());
    updateBridge();
    // 锁屏时 'playing' 事件有时不来，或者上次提前读取失败了，播放中再检查一次。已经读好时几乎不花时间
    if (isPlayingSong()) prefetchNext();
  });

  // 一首自然放完（单曲循环时 audio.loop 为 true，不会触发这个事件）
  audio.addEventListener('ended', () => next(true));

  audio.addEventListener('loadedmetadata', () => {
    if (!holdsSong()) return; // 加载的是静音，不是歌
    applyPendingSeek();
    // 导入时没算出时长（或算得不准）的歌，用浏览器给出的真实时长补上
    const song = queue.current();
    const real = audio.duration;
    if (song && Number.isFinite(real) && (song.duration == null || Math.abs(song.duration - real) > 1)) {
      song.duration = real;
      updateSong(song.id, { duration: real })
        .then(() => emit('library:change'))
        .catch(console.error);
    }
    changed();
  });

  audio.addEventListener('error', () => {
    if (!holdsSong() || loading) return; // 正在换歌，旧歌出错不用管
    const error = audio.error ?? new Error('无法解码'); // 先记下来，重新装歌后就没有了
    if (!rescueDeadSong()) giveUp(error);
  });

  // 换歌那几秒，用户在锁屏按了暂停，系统却直接暂停了静音桥
  // （我们自己停它时会先把 bridge.active 改成 false）：说明用户想暂停，把真正的播放器也暂停
  bridgeAudio.addEventListener('pause', () => {
    if (bridge.active) pause();
  });

  // 静音桥循环播放时也会定时触发，用来兜底：下一首一直没响起来，就别一直放静音了
  bridgeAudio.addEventListener('timeupdate', () => {
    if (bridge.active && audio.paused && !loading && Date.now() - bridge.startedAt > BRIDGE_MAX_MS) stopBridge();
  });

  /** audio.play() 失败。AbortError 是被换歌打断，属于正常；NotSupportedError 会另外触发 'error' 事件，在那里处理 */
  function playFailed(err) {
    if (err.name !== 'AbortError' && err.name !== 'NotSupportedError') reportError(err);
  }

  function reportError(error) {
    console.error('播放出错：', error);
    emit('player:error', { song: queue.current(), error });
  }

  return {
    getState, getQueue, jumpTo, playQueue, play, pause, toggle, next, prev, seek, setMode,
    startShuffled, refreshSong, removeSong, isBridging,
    get unlocked() { return unlocked; },
  };
}

/** 等 promise，超过 ms 毫秒就算失败 */
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('读取超时')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 生成一段 1 秒的静音 WAV。用 data: 网址，因为 blob: 网址在 iPhone 后台可能失效 */
function silentWavURL() {
  const n = 8000;
  const buf = new ArrayBuffer(44 + n);
  const v = new DataView(buf);
  const text = (offset, s) => [...s].forEach((c, i) => v.setUint8(offset + i, c.charCodeAt(0)));
  text(0, 'RIFF'); v.setUint32(4, 36 + n, true); text(8, 'WAVE');
  text(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  text(36, 'data'); v.setUint32(40, n, true);
  new Uint8Array(buf, 44).fill(128); // 8 位 PCM 的「静音」是 128
  return `data:audio/wav;base64,${btoa(String.fromCharCode(...new Uint8Array(buf)))}`;
}
