// 播放队列的规则：下一首、上一首、各种播放模式、删歌后放哪首。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQueue } from '../js/play-queue.js';

const songs = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
const ids = (q, steps, move = 'advance') => {
  const seen = [q.current().id];
  for (let i = 0; i < steps; i++) {
    q[move]();
    seen.push(q.current().id);
  }
  return seen.join('');
};

test('列表循环：放到最后回到第一首；第一首往前绕到最后', () => {
  const q = createQueue({ mode: 'loop' });
  q.set(songs, 2);
  assert.equal(ids(q, 3), 'cdab');
  q.set(songs, 0);
  assert.equal(q.back(), true);
  assert.equal(q.current().id, 'd');
  assert.equal(q.peekNext().id, 'a');
});

test('顺序播放：最后一首之后没有下一首，也不会动', () => {
  const q = createQueue({ mode: 'order' });
  q.set(songs, 3);
  assert.equal(q.hasNext(), false);
  assert.equal(q.peekNext(), null);
  assert.equal(q.advance(), false);
  assert.equal(q.current().id, 'd');
  q.set(songs, 0);
  assert.equal(q.back(), false, '第一首往前没有了');
});

test('单曲循环：自然放完不换歌（peekNext 为空），手动下一首照常换', () => {
  const q = createQueue({ mode: 'one' });
  q.set(songs, 1);
  assert.equal(q.peekNext(), null);
  q.advance();
  assert.equal(q.current().id, 'c');
});

test('随机：点的那首先放，一轮里每首只放一次；新一轮第一首不是刚放完的', () => {
  for (let seed = 0; seed < 20; seed++) {
    let x = seed + 1;
    const random = () => ((x = (x * 9301 + 49297) % 233280) / 233280);
    const q = createQueue({ mode: 'shuffle', random });
    q.set(songs, 2);
    const round = ids(q, 3);
    assert.equal(round[0], 'c');
    assert.equal([...round].sort().join(''), 'abcd');
    const last = q.current().id;
    assert.equal(q.peekNext(), null, '一轮结束时还没洗牌，算不出下一首');
    q.advance();
    assert.notEqual(q.current().id, last);
  }
});

test('切换随机模式时，当前这首不变', () => {
  const q = createQueue({ mode: 'loop' });
  q.set(songs, 2);
  q.setMode('shuffle');
  assert.equal(q.current().id, 'c');
  q.setMode('loop');
  assert.equal(q.current().id, 'c');
  assert.equal(q.peekNext().id, 'd', '回到列表循环后按原来的顺序');
  assert.equal(q.setMode('nonsense'), false);
});

test('删掉当前这首：落在原来的下一首；删掉最后一首：回到第一首', () => {
  const q = createQueue({ mode: 'loop' });
  q.set(songs, 1);
  assert.deepEqual(q.remove('b'), { found: true, wasCurrent: true });
  assert.equal(q.current().id, 'c');
  q.set(songs, 3);
  q.remove('d');
  assert.equal(q.current().id, 'a');
});

test('删掉别的歌：当前这首不变', () => {
  const q = createQueue({ mode: 'loop' });
  q.set(songs, 2);
  assert.deepEqual(q.remove('a'), { found: true, wasCurrent: false });
  assert.equal(q.current().id, 'c');
  assert.equal(q.position, 2);
  assert.deepEqual(q.remove('zzz'), { found: false, wasCurrent: false });
});

test('删光了：没有当前歌曲', () => {
  const q = createQueue();
  q.set([{ id: 'a' }]);
  q.remove('a');
  assert.equal(q.current(), null);
  assert.equal(q.length, 0);
  assert.equal(q.hasNext(), false);
});

test('替换歌曲信息：返回是不是当前这首', () => {
  const q = createQueue();
  q.set(songs, 0);
  assert.equal(q.replace({ id: 'a', title: '新' }), true);
  assert.equal(q.current().title, '新');
  assert.equal(q.replace({ id: 'b', title: '新' }), false);
});

test('v18 播放列表：list() 按播放顺序列出；jumpTo 跳到某个位置，超出范围不动', () => {
  const q = createQueue({ mode: 'loop' });
  q.set(songs, 1);
  assert.deepEqual(q.list().map((s) => s.id), ['a', 'b', 'c', 'd']);
  assert.equal(q.position, 2);
  assert.equal(q.jumpTo(3), true);
  assert.equal(q.current().id, 'd');
  assert.equal(q.jumpTo(4), false);
  assert.equal(q.jumpTo(-1), false);
  assert.equal(q.current().id, 'd');

  let x = 7;
  const s = createQueue({ mode: 'shuffle', random: () => ((x = (x * 9301 + 49297) % 233280) / 233280) });
  s.set(songs, 2);
  const shown = s.list().map((song) => song.id);
  assert.equal(shown[0], 'c', '随机模式：列表就是打乱后的顺序，当前这首排第一');
  s.jumpTo(2);
  assert.equal(s.current().id, shown[2]);
  s.advance();
  assert.equal(s.current().id, shown[3], '跳过去以后，下一首接着列表往下放');
});
