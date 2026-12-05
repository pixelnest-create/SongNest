// 数据库断开后自动重连（v15）。用假的 indexedDB 模拟 iPhone 断开连接的几种样子。
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const named = (name) => Object.assign(new Error(name), { name });
let opens;     // 打开过几次
let behaviors; // 第 n 次打开得到的连接是什么样：'ok' | 'closed' | 'error' | 'hang' | 'open-error'
let puts;
let connections;

/** 假的请求：下一刻成功、失败，或者永远没回应 */
function request(kind, value) {
  const req = {};
  if (kind !== 'hang') {
    queueMicrotask(() => {
      if (kind === 'ok') { req.result = value; req.onsuccess?.(); } else { req.error = named('UnknownError'); req.onerror?.(); }
    });
  }
  return req;
}

function connection(kind) {
  const db = {
    kind,
    closed: false,
    close() { db.closed = true; },
    transaction() {
      if (db.kind === 'closed' || db.closed) throw named('InvalidStateError');
      const tx = {
        objectStore: () => ({
          get: (id) => request(db.kind, { id, title: '歌', blob: `音频${id}` }),
          put: (v) => { puts.push(v); },
        }),
      };
      setImmediate(() => tx.oncomplete?.());
      return tx;
    },
  };
  connections.push(db);
  return db;
}

globalThis.indexedDB = {
  open() {
    const kind = behaviors[opens++] ?? 'ok';
    return kind === 'open-error' ? request('error') : request('ok', connection(kind));
  },
};

let db;
let copy = 0;
beforeEach(async () => {
  opens = 0;
  behaviors = [];
  puts = [];
  connections = [];
  db = await import(`../js/db.js?copy=${copy++}`); // 每个测试用一份全新的，互不影响
});

test('平时只打开一次数据库', async () => {
  await db.getAudio('a');
  assert.equal(await db.getAudio('b'), '音频b');
  assert.equal(opens, 1);
});

for (const kind of ['closed', 'error', 'open-error']) {
  test(`连接坏了（${kind}）：自动重新打开，再读一次`, async () => {
    behaviors = [kind];
    assert.equal(await db.getAudio('a'), '音频a');
    assert.equal(opens, 2);
  });
}

test('一直没回应：5 秒后换新连接再读', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  behaviors = ['hang'];
  const reading = db.getAudio('a');
  await new Promise(setImmediate);
  t.mock.timers.tick(5000);
  assert.equal(await reading, '音频a');
  assert.equal(opens, 2);
});

test('用着用着断开：系统通知了 close，下次直接用新连接', async () => {
  await db.getAudio('a');
  connections[0].closed = true;
  connections[0].onclose();
  assert.equal(await db.getAudio('b'), '音频b');
  assert.equal(opens, 2);
});

test('重连也失败：抛出错误，但下次还会重新连，不会一直记着失败', async () => {
  behaviors = ['open-error', 'open-error'];
  await assert.rejects(db.getAudio('a'), { name: 'UnknownError' });
  assert.equal(await db.getAudio('a'), '音频a');
});

test('写入：还没开始就发现断了 → 重连后写一次；写到一半出错 → 不自动重写', async () => {
  behaviors = ['closed'];
  await db.updateSong('a', { title: '新' });
  assert.equal(puts.length, 1);

  connections.at(-1).kind = 'error';
  await assert.rejects(db.updateSong('a', { title: '再新' }), { name: 'UnknownError' });
  assert.equal(puts.length, 1);
  await db.updateSong('a', { title: '再新' });
  assert.equal(puts.length, 2);
});
