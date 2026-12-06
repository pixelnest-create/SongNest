// 「播放列表」抽屉：在大屏播放页点右上角的列表按钮，从屏幕下方滑出来。
// 按播放顺序列出队列里的歌，正在放的那首高亮；点一首就跳过去放，抽屉不关，方便接着挑。
// 关闭：点抽屉外面的暗处、按 Esc，或者按住顶部的小横条往下拖。
import { icon } from './icons.js';
import { animateIn, escapeHTML } from './ui.js';
import { MODE_LABELS, getQueue, getState, jumpTo } from './player.js';

const DRAG_CLOSE_PX = 80; // 往下拖超过这么多就关闭

export function openQueueSheet() {
  if (!getState().song) return;

  const dialog = document.createElement('dialog');
  dialog.className = 'sheet queue-sheet';
  dialog.setAttribute('aria-label', '播放列表');
  dialog.innerHTML = `
    <div class="sheet-panel queue-panel">
      <div class="queue-grab">
        <span class="queue-handle" aria-hidden="true"></span>
        <div class="queue-header">
          <h2 class="queue-heading">播放列表 <span data-role="count"></span></h2>
          <span class="queue-mode" data-role="mode"></span>
        </div>
      </div>
      <ol class="queue-list sheet-scroll" data-role="list"></ol>
    </div>
  `;
  document.body.append(dialog);

  const panel = dialog.querySelector('.queue-panel');
  const list = dialog.querySelector('[data-role="list"]');
  let shownKey = '';
  let closing = false;

  /** 队列变了（换了歌单、切了随机）就整个重画；只是换了当前歌，就只挪高亮 */
  function render() {
    const { songs, index } = getQueue();
    if (!songs.length) { close(); return; }
    const key = songs.map((s) => `${s.id}|${s.title}|${s.artist ?? ''}`).join('\n');
    if (key !== shownKey) {
      shownKey = key;
      list.innerHTML = songs.map((song, i) => `
        <li>
          <button class="queue-item" data-action="jump" data-index="${i}">
            <span class="queue-index">${i + 1}</span>
            <span class="queue-text">
              <span class="queue-title">${escapeHTML(song.title)}</span>
              <span class="queue-artist">${escapeHTML(song.artist ?? '未知歌手')}</span>
            </span>
          </button>
        </li>
      `).join('');
    }
    dialog.querySelector('[data-role="count"]').textContent = `(${songs.length})`;
    dialog.querySelector('[data-role="mode"]').textContent = MODE_LABELS[getState().mode];
    for (const item of list.querySelectorAll('.queue-item')) {
      const current = Number(item.dataset.index) === index;
      item.classList.toggle('is-current', current);
      item.querySelector('.queue-index').innerHTML = current ? icon('volume') : String(Number(item.dataset.index) + 1);
      if (current) item.setAttribute('aria-current', 'true');
      else item.removeAttribute('aria-current');
    }
  }

  /** 滑下去再关 */
  function close() {
    if (closing || !dialog.open) return;
    closing = true;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      dialog.close();
      return;
    }
    const from = getComputedStyle(panel).transform;
    panel.animate(
      [{ transform: from === 'none' ? 'none' : from }, { transform: 'translateY(100%)' }],
      { duration: 180, easing: 'ease-in', fill: 'forwards' },
    ).finished.then(() => dialog.close(), () => dialog.close());
  }

  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) { close(); return; } // 点到了抽屉外面的暗处
    const item = e.target.closest('[data-action="jump"]');
    if (item) jumpTo(Number(item.dataset.index));
  });
  // Esc：也用滑下去的动画
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  });

  // 按住顶部往下拖：抽屉跟着手指走，松手时拖得够远就关，不够就弹回去
  const grab = dialog.querySelector('.queue-grab');
  let startY = null;
  grab.addEventListener('pointerdown', (e) => {
    startY = e.clientY;
    grab.setPointerCapture(e.pointerId);
    panel.style.transition = 'none';
  });
  grab.addEventListener('pointermove', (e) => {
    if (startY == null) return;
    const dy = Math.max(0, e.clientY - startY);
    panel.style.transform = dy ? `translateY(${dy}px)` : '';
  });
  const release = (e) => {
    if (startY == null) return;
    const dy = e.clientY - startY;
    startY = null;
    panel.style.transition = '';
    if (dy > DRAG_CLOSE_PX) {
      close();
    } else {
      panel.style.transform = '';
    }
  };
  grab.addEventListener('pointerup', release);
  grab.addEventListener('pointercancel', release);

  window.addEventListener('player:change', render);
  dialog.addEventListener('close', () => {
    window.removeEventListener('player:change', render);
    dialog.remove();
  });

  render();
  dialog.showModal();
  // 打开时把正在放的那首滚到中间
  list.querySelector('.is-current')?.scrollIntoView({ block: 'center' });
  animateIn(panel, 'slideUp');
}
