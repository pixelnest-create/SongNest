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
  };
  env.player = createPlayer({
    audio,
    bridgeAudio,
    mode,
    getAudio: async (id) => {
      env.reads.push(id);
      if (env.gate) await env.gate;
      return new Blob([id]);
    },
    updateSong: async () => {},
    emit: () => {},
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
