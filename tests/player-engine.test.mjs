// 播放核心：用假的 <audio> 和假的时钟，在电脑上模拟 iPhone 锁屏时遇到过的情况。
// 每个以前修过的 bug（v4、v5、v10、v11、v12）都有对应的测试，以后改代码时如果又弄坏了，这里会报错。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPlayer } from '../js/player-engine.js';

/** 假的 <audio>：只模拟播放器用到的那部分行为，测试里可以手动「加载完」「往前走」「放完」 */
class FakeAudio extends EventTarget {
  #src = '';
  paused = true;
  currentTime = 0;
  duration = NaN;
  readyState = 0;
  loop = false;
  ended = false;
  seeking = false;
  blockPlay = false; // 模拟浏览器不允许自动出声

  get src() { return this.#src; }
  set src(value) {
    this.#src = String(value);
    this.#reset();
  }
  hasAttribute(name) { return name === 'src' && this.#src !== ''; }
  removeAttribute() { this.#src = ''; }
  load() { this.#reset(); }
  #reset() {
    this.paused = true;
    this.ended = false;
    this.currentTime = 0;
    this.duration = NaN;
    this.readyState = 0;
    this.fire('emptied');
  }

  play() {
    if (this.blockPlay) return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
    if (this.paused) {
      this.paused = false;
      this.ended = false;
      this.fire('play');
      if (this.readyState >= 1) this.fire('playing');
    }
    return Promise.resolve();
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.fire('pause');
  }
  fire(type) { this.dispatchEvent(new Event(type)); }

  // ---- 测试用 ----
  /** 音频加载好了 */
  ready(duration = 200) {
    this.readyState = 4;
    this.duration = duration;
    this.fire('loadedmetadata');
    if (!this.paused) this.fire('playing');
  }
  /** 播到第 time 秒 */
  at(time) {
    this.currentTime = time;
    this.fire('timeupdate');
  }
  /** 一首自然放完 */
  finish() {
    this.currentTime = this.duration;
    this.paused = true;
    this.ended = true;
    this.fire('pause');
    this.fire('ended');
  }
}

const SONGS = ['a', 'b', 'c'].map((id) => ({ id, title: `歌${id}`, duration: 200 }));

/** 等所有已经排队的 Promise 跑完（数据库读取等） */
const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup(t, { mode = 'loop' } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const audio = new FakeAudio();
  const bridgeAudio = new FakeAudio();
  const env = {
    audio,
    bridgeAudio,
    visible: true,
    reads: [],     // 从数据库读过哪些歌
    logs: [],      // 写进「播放记录」的内容
    gate: null,    // 设成一个 Promise 时，数据库读取要等它
    dbError: null, // 设成一个错误时，数据库读取会失败
    errors: [],    // 报告给用户的错误
    changes: 0,    // 界面刷新了几次
  };
  env.player = createPlayer({
    audio,
    bridgeAudio,
    mode,
    getAudio: async (id) => {
      env.reads.push(id);
      if (env.gate) await env.gate;
      if (env.dbError) throw env.dbError;
      return new Blob([id]);
    },
    updateSong: async () => {},
    emit: (type, detail) => {
      if (type === 'player:error') env.errors.push(detail.error.name);
      if (type === 'player:change') env.changes++;
    },
    log: (name, detail = '') => env.logs.push(`${name} ${detail}`.trim()),
    isVisible: () => env.visible,
  });
  // 一秒一秒地往前拨（一次拨很多的话，假时钟会先跳到终点再跑定时器，看门狗就算不对时间了）
  env.tick = (ms) => {
    for (; ms > 0; ms -= 1000) t.mock.timers.tick(Math.min(ms, 1000));
  };
  env.rescues = () => env.logs.filter((l) => l.startsWith('自动补救'));
  return env;
}

/** 从第 start 首开始放，等装好、加载完 */
async function startPlaying(env, start = 0, songs = SONGS) {
  env.player.playQueue(songs, start);
  await flush();
  env.audio.ready();
  await flush();
}

test('点一首歌：读完就播放，进度和时长来自 <audio>', async (t) => {
  const { player, audio, ...env } = setup(t);
  await startPlaying({ player, audio, ...env });
  const state = player.getState();
  assert.equal(state.song.id, 'a');
  assert.equal(state.playing, true);
  assert.equal(audio.paused, false);
  audio.at(12);
  assert.equal(player.getState().currentTime, 12);
});

test('读歌期间按暂停：读完后不会自己开始播放', async (t) => {
  const env = setup(t);
  let release;
  env.gate = new Promise((resolve) => { release = resolve; });
  env.player.playQueue(SONGS, 0);
  assert.equal(env.player.getState().playing, true, '读取期间按用户的意思显示');
  env.player.pause();
  assert.equal(env.player.getState().playing, false);
  release();
  await flush();
  assert.equal(env.audio.paused, true);
});

test('一首放完接着放下一首，用的是提前读好的文件（不再等数据库）', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  assert.deepEqual(env.reads, ['a', 'b'], '开始播放后提前读了下一首');
  env.audio.finish();
  await flush();
  assert.equal(env.player.getState().song.id, 'b');
  assert.equal(env.audio.paused, false);
  assert.deepEqual(env.reads, ['a', 'b']);
});

test('v10：快放完时开始静音桥，下一首响了就停；平时静音桥是空的（v11）', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  assert.equal(env.bridgeAudio.hasAttribute('src'), false, '平时静音桥没有内容');

  env.audio.at(197);
  assert.equal(env.player.isBridging(), true);
  assert.equal(env.bridgeAudio.paused, false);

  env.audio.finish();
  await flush();
  assert.equal(env.player.isBridging(), true, '换歌期间一直在出声');
  env.audio.ready();
  assert.equal(env.player.isBridging(), false);
  assert.equal(env.bridgeAudio.hasAttribute('src'), false);
});

test('v16：点击时解锁静音桥，但当场就停，不让它抢走锁屏界面', async (t) => {
  const env = setup(t);
  let bridgePlays = 0;
  env.bridgeAudio.addEventListener('play', () => bridgePlays++);
  env.player.playQueue(SONGS, 0);
  assert.equal(bridgePlays, 1, '点击时叫它播放过一次（这样 iOS 才解锁它）');
  assert.equal(env.bridgeAudio.paused, true, '马上就停了');
  assert.equal(env.bridgeAudio.hasAttribute('src'), false, '而且是空的');
  await flush();
  env.audio.ready();
  await flush();
  assert.equal(env.bridgeAudio.paused, true, '歌放起来以后静音桥也没在放');
  env.audio.at(197);
  assert.equal(env.player.isBridging(), true, '解锁成功，快放完时照样能搭桥');
});

test('v16：静音桥解锁被浏览器拦下 → 下次点击再试', async (t) => {
  const env = setup(t);
  env.bridgeAudio.blockPlay = true;
  await startPlaying(env);
  env.audio.at(197);
  assert.equal(env.player.isBridging(), false, '没解锁就不搭桥');
  env.bridgeAudio.blockPlay = false;
  env.player.pause();
  env.player.play(); // 用户又点了一下
  let bridgePlays = 0;
  env.bridgeAudio.addEventListener('play', () => bridgePlays++);
  env.audio.at(197.5);
  assert.equal(env.player.isBridging(), true);
  assert.equal(bridgePlays, 1);
});

test('静音桥：往回拖进度就撤掉', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(197);
  env.audio.at(50);
  assert.equal(env.player.isBridging(), false);
});

test('顺序播放到最后一首：不搭静音桥，放完就停', async (t) => {
  const env = setup(t, { mode: 'order' });
  await startPlaying(env, 2);
  env.audio.at(198);
  assert.equal(env.player.isBridging(), false);
  env.audio.finish();
  await flush();
  assert.equal(env.player.getState().playing, false);
  assert.equal(env.player.getState().song.id, 'c');
});

test('v11：换歌那几秒，锁屏按暂停被系统交给了静音桥 → 真正的播放器也暂停', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(197);
  env.bridgeAudio.pause(); // 系统暂停了静音桥
  assert.equal(env.audio.paused, true);
  assert.equal(env.player.isBridging(), false);
});

test('静音桥：下一首 30 秒还没响就放弃（免得一直放静音费电）', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(197);
  env.audio.finish();
  await flush();
  env.audio.paused = true; // 模拟 iOS 没让下一首响起来
  env.tick(10_000);
  env.bridgeAudio.fire('timeupdate');
  assert.equal(env.player.isBridging(), true, '10 秒时还在等');
  env.tick(21_000);
  env.bridgeAudio.fire('timeupdate');
  assert.equal(env.player.isBridging(), false);
});

test('v17：锁屏时按暂停 → 不真的停，放静音撑着；按继续 → 换回这首歌，从原处接着放', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  const songURL = env.audio.src;
  env.audio.at(30);
  env.visible = false;
  env.player.pause();
  assert.equal(env.player.getState().playing, false, '界面显示暂停');
  assert.equal(env.player.getState().currentTime, 30, '进度停在 30 秒');
  assert.equal(env.audio.paused, false, '<audio> 还在出声（静音），网页不会被挂起');
  assert.notEqual(env.audio.src, songURL, '放的是静音，不是歌');

  env.tick(20_000);
  env.audio.at(0.5); // 静音的 timeupdate
  assert.equal(env.player.getState().playing, false, '锁屏时一直撑着');

  env.player.play();
  assert.equal(env.audio.src, songURL, '换回了这首歌');
  assert.equal(env.audio.paused, false);
  env.audio.ready();
  assert.equal(env.audio.currentTime, 30, '从 30 秒接着放');
  assert.equal(env.player.getState().playing, true);
  assert.deepEqual(env.reads, ['a', 'b'], '不用重新读数据库');
});

test('v17：锁屏暂停撑着期间拖进度 → 继续时从新位置放', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(30);
  env.visible = false;
  env.player.pause();
  env.player.seek(90);
  assert.equal(env.player.getState().currentTime, 90);
  env.player.play();
  env.audio.ready();
  assert.equal(env.audio.currentTime, 90);
});

test('v17：锁屏暂停后打开 App → 改成真正的暂停，按播放从原处接着放', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  const songURL = env.audio.src;
  env.audio.at(30);
  env.visible = false;
  env.player.pause();
  env.visible = true;
  env.audio.at(0.3); // 静音的 timeupdate
  assert.equal(env.audio.paused, true, '真的停了，不再放静音');
  assert.equal(env.audio.src, songURL);
  assert.equal(env.player.getState().playing, false);
  env.audio.ready();
  env.player.play();
  assert.equal(env.audio.currentTime, 30);
  assert.equal(env.audio.paused, false);
});

test('v17：锁屏暂停撑了 10 分钟还没继续 → 改成真正的暂停（省电）', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(30);
  env.visible = false;
  env.player.pause();
  env.tick(9 * 60_000);
  env.audio.at(0.2);
  assert.equal(env.audio.paused, false, '9 分钟时还撑着');
  env.tick(2 * 60_000);
  env.audio.at(0.4);
  assert.equal(env.audio.paused, true);
  assert.equal(env.player.getState().currentTime, 30);
});

test('v17：亮屏时按暂停照旧真的停', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(30);
  env.player.pause();
  assert.equal(env.audio.paused, true);
});

test('v17：锁屏暂停撑着期间按下一首 → 直接放下一首', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(30);
  env.visible = false;
  env.player.pause();
  env.player.next();
  await flush();
  env.audio.ready();
  assert.equal(env.player.getState().song.id, 'b');
  assert.equal(env.player.getState().playing, true);
  assert.equal(env.audio.currentTime, 0);
});

test('v12：锁屏时按继续，1.5 秒后进度没动 → 自动暂停再播放一次', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(30);
  env.player.pause();
  env.visible = false;
  env.player.play();
  env.tick(1500);
  assert.deepEqual(env.rescues(), ['自动补救：暂停再播放 继续后 1.5 秒进度没动']);
});

test('按继续后进度正常在走：不补救', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(30);
  env.player.pause();
  env.player.play();
  env.audio.at(31);
  env.tick(1500);
  assert.deepEqual(env.rescues(), []);
});

test('看门狗（亮屏）：卡住时依次 暂停再播放 → 重新装歌 → 停下', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(60);
  env.tick(5000); // 每秒检查一次，超过 3 秒没动才算卡住
  assert.equal(env.rescues().length, 1);
  assert.match(env.rescues()[0], /暂停再播放/);
  env.tick(5000);
  assert.equal(env.rescues()[1], '自动补救：重新装这首歌');
  assert.equal(env.player.getState().currentTime, 60, '重新装歌后会跳回卡住的位置');
  env.tick(5000);
  assert.equal(env.rescues()[2], '自动补救失败，改为暂停');
  assert.equal(env.audio.paused, true);
  assert.equal(env.player.getState().playing, false);
});

test('看门狗：锁屏时不动手（锁屏重新装歌会彻底没声音，v5）', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(60);
  env.visible = false;
  env.tick(20_000);
  assert.deepEqual(env.rescues(), []);
});

test('看门狗：进度在走就不动手', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  for (let s = 1; s <= 10; s++) {
    env.audio.at(s);
    env.tick(1000);
  }
  assert.deepEqual(env.rescues(), []);
});

test('v4：亮屏时暂停超过 5 分钟再继续 → 重新装歌，跳回原来的位置', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(50);
  env.player.pause();
  env.tick(6 * 60_000);
  env.player.play();
  assert.equal(env.audio.readyState, 0, '重新装了');
  assert.equal(env.player.getState().currentTime, 50);
  env.audio.ready();
  assert.equal(env.audio.currentTime, 50);
  assert.equal(env.audio.paused, false);
});

test('v5：锁屏时暂停很久再继续 → 不重新装歌，直接播放', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(50);
  env.player.pause();
  env.tick(6 * 60_000);
  env.visible = false;
  env.player.play();
  assert.equal(env.audio.readyState, 4, '没有重新装');
  assert.equal(env.audio.paused, false);
});

test('暂停不到 5 分钟再继续：不重新装歌', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(50);
  env.player.pause();
  env.tick(60_000);
  env.player.play();
  assert.equal(env.audio.readyState, 4);
});

test('锁屏时下一首没提前读好：等数据库期间先放静音撑住', async (t) => {
  const env = setup(t);
  await startPlaying(env); // 放 a，提前读好了 b
  env.visible = false;
  env.gate = new Promise(() => {}); // 之后数据库一直读不完
  env.player.next(); // b 已经读好，直接放
  assert.equal(env.audio.loop, false);
  env.player.next(); // c 没读好，要等数据库
  assert.equal(env.player.getState().song.id, 'c');
  assert.equal(env.audio.loop, true, '正在循环放静音');
  assert.equal(env.audio.paused, false);
  assert.equal(env.player.getState().playing, true);
});

test('队列里只有一首时按下一首：从头再放，不重新读数据库', async (t) => {
  const env = setup(t);
  await startPlaying(env, 0, [SONGS[0]]);
  env.audio.at(100);
  env.player.next();
  assert.equal(env.audio.currentTime, 0);
  assert.deepEqual(env.reads, ['a']);
});

test('上一首：放了 3 秒以上先回到开头，否则回到上一首', async (t) => {
  const env = setup(t);
  await startPlaying(env, 1);
  env.audio.at(10);
  env.player.prev();
  assert.equal(env.audio.currentTime, 0);
  assert.equal(env.player.getState().song.id, 'b');
  env.player.prev();
  assert.equal(env.player.getState().song.id, 'a');
});

test('删掉正在放的歌：接着放下一首；删光了就回到「未在播放」', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.player.removeSong('a');
  await flush();
  assert.equal(env.player.getState().song.id, 'b');
  assert.equal(env.audio.paused, false);
  env.player.removeSong('b');
  await flush();
  env.player.removeSong('c');
  assert.equal(env.player.getState().song, null);
  assert.equal(env.audio.paused, true);
  assert.equal(env.audio.hasAttribute('src'), false);
});

test('打开应用随机播放：浏览器不让出声时返回 blocked，切到随机模式', async (t) => {
  const env = setup(t);
  env.audio.blockPlay = true;
  let ready = false;
  const result = await env.player.startShuffled(SONGS, { onReady: () => { ready = true; } });
  assert.equal(result, 'blocked');
  assert.equal(ready, true);
  assert.equal(env.player.getState().mode, 'shuffle');
  assert.ok(env.player.getState().song);
});

test('打开应用随机播放：装歌期间用户自己点了歌，就不再插手', async (t) => {
  const env = setup(t);
  let release;
  env.gate = new Promise((resolve) => { release = resolve; });
  const pending = env.player.startShuffled(SONGS);
  env.player.playQueue([SONGS[2]], 0);
  release();
  assert.equal(await pending, 'skipped');
  assert.equal(env.player.getState().song.id, 'c');
});

// ---------- v15：放久了，iPhone 断开了数据库 ----------
const LOST = Object.assign(new Error('Connection lost'), { name: 'UnknownError' });

/** 拨时钟，每一步都让排队的 Promise 跑完 */
async function pass(env, ms) {
  for (; ms > 0; ms -= 500) {
    env.tick(500);
    await flush();
  }
}

/** 放第一首，但下一首没能提前读好；然后锁屏放完 */
async function finishWithDeadDB(env, breakDB) {
  env.player.playQueue(SONGS, 0);
  await flush();
  breakDB();
  env.audio.ready();
  await flush();
  env.visible = false;
  env.audio.at(198);
  env.audio.finish();
  await flush();
}

test('v15：锁屏换歌时数据库断了，恢复后自动接着放', async (t) => {
  const env = setup(t);
  await finishWithDeadDB(env, () => { env.dbError = LOST; });
  assert.equal(env.audio.paused, false, '重试期间用静音撑着');
  env.dbError = null;
  await pass(env, 4000);
  env.audio.ready();
  assert.equal(env.player.getState().song.id, 'b');
  assert.equal(env.player.getState().playing, true);
  assert.equal(env.audio.loop, false, '放的是歌，不是静音');
  assert.deepEqual(env.errors, []);
});

for (const [name, breakDB] of [
  ['一直报错', (env) => { env.dbError = LOST; }],
  ['一直没回应', (env) => { env.gate = new Promise(() => {}); }],
]) {
  test(`v15：数据库${name}：30 秒后全部停下、提示用户；恢复后按播放就好`, async (t) => {
    const env = setup(t);
    await finishWithDeadDB(env, () => breakDB(env));
    await pass(env, 31_000);
    assert.equal(env.player.getState().playing, false);
    assert.equal(env.audio.paused, true, '静音也停了，不再费电');
    assert.equal(env.player.isBridging(), false);
    assert.deepEqual(env.errors, ['DatabaseLostError']);

    env.dbError = null;
    env.gate = null;
    env.player.play();
    await flush();
    env.audio.ready();
    assert.equal(env.player.getState().song.id, 'b');
    assert.equal(env.player.getState().playing, true);
    assert.equal(env.audio.loop, false);
  });
}

test('v15：读不出歌时按暂停，静音马上停', async (t) => {
  const env = setup(t);
  await finishWithDeadDB(env, () => { env.gate = new Promise(() => {}); });
  assert.equal(env.audio.paused, false);
  env.player.pause();
  assert.equal(env.audio.paused, true);
  assert.equal(env.player.isBridging(), false);
});

test('v15：提前读下一首失败时，越隔越久才再试，不会一直读数据库', async (t) => {
  const env = setup(t);
  env.player.playQueue(SONGS, 0);
  await flush();
  env.dbError = LOST;
  env.audio.ready();
  await flush();
  env.reads.length = 0;
  for (let i = 1; i <= 240; i++) { // 播放 60 秒，每秒 4 次进度更新
    env.tick(250);
    env.audio.at(i / 4);
    await flush();
  }
  assert.ok(env.reads.length >= 3 && env.reads.length <= 8, `读了 ${env.reads.length} 次`);
  env.dbError = null;
  await pass(env, 31_000);
  env.audio.at(95);
  await flush();
  const before = env.reads.length;
  env.audio.finish();
  await flush();
  assert.equal(env.reads.length, before, '恢复后提前读好了，换歌不用等');
});

test('v15：正在放的歌失效了 → 重新读一次，从原来的位置接着放', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.visible = false;
  env.audio.at(80);
  env.audio.fire('error');
  await flush();
  env.audio.ready();
  assert.equal(env.reads.filter((id) => id === 'a').length, 2);
  assert.equal(env.audio.currentTime, 80);
  assert.equal(env.player.getState().playing, true);
  assert.deepEqual(env.errors, []);
});

test('v15：文件本身坏了：只重读一次，然后停下报错，不会没完没了', async (t) => {
  const env = setup(t);
  env.player.playQueue(SONGS, 0);
  await flush();
  env.audio.fire('error');
  await flush();
  env.audio.fire('error');
  await flush();
  assert.deepEqual(env.reads, ['a', 'a']);
  assert.equal(env.errors.length, 1);
  assert.equal(env.player.getState().playing, false);
});

test('v15：锁屏按继续，暂停再播放也没用 → 重新读这首歌', async (t) => {
  const env = setup(t);
  await startPlaying(env);
  env.audio.at(50);
  env.player.pause();
  env.visible = false;
  env.player.play();
  await pass(env, 5000);
  env.audio.ready();
  assert.equal(env.reads.filter((id) => id === 'a').length, 2);
  assert.equal(env.audio.currentTime, 50);
  assert.equal(env.player.getState().playing, true);
});

test('v15：循环放静音时，界面不跟着一圈圈刷新', async (t) => {
  const env = setup(t);
  await finishWithDeadDB(env, () => { env.gate = new Promise(() => {}); });
  const before = env.changes;
  for (let i = 0; i < 20; i++) env.audio.fire('seeked');
  assert.equal(env.changes, before);
});

test('v18 播放列表：点另一首就换歌播放；点正在放的那首不会从头开始', async (t) => {
  const env = setup(t);
  const { player, audio } = env;
  await startPlaying(env, 0);
  assert.deepEqual(player.getQueue().songs.map((s) => s.id), ['a', 'b', 'c']);
  assert.equal(player.getQueue().index, 0);

  audio.at(30);
  player.jumpTo(0);
  assert.equal(audio.currentTime, 30, '正在放的这首：不重新开始');

  player.pause();
  player.jumpTo(0);
  assert.equal(audio.paused, false, '暂停着点它：接着放');

  player.jumpTo(2);
  await flush();
  audio.ready();
  await flush();
  assert.equal(player.getState().song.id, 'c');
  assert.equal(player.getState().playing, true);
  assert.equal(player.getQueue().index, 2);
});
