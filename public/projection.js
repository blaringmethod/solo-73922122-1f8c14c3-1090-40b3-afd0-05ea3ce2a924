// public/projection.js — 投影页：权威快照 + 单调 revision 围栏，迟到旧消息绝不渲染
// 同时承载“机位字幕记录”：用真正上屏的台词喂给各机位记录器（见 ./recorder.js）。
import { api, connectEvents, sleep } from './common.js';
import { createRevisionGuard } from './rev-guard.js';
import {
  createRecordingHub,
  formatClock,
  normalizeCameraId,
  CAMERA_LABELS,
  CAMERAS,
} from './recorder.js';

if (new URLSearchParams(location.search).get('embed') === '1') {
  document.body.classList.add('embed');
}

const $ = (id) => document.getElementById(id);
const cue = $('cue');
const cueZh = $('cueZh');
const cueEn = $('cueEn');
const cueDivider = $('cueDivider');
const posLabel = $('posLabel');
const revLabel = $('revLabel');
const connState = $('connState');
const connText = $('connText');
const staleLabel = $('staleLabel');
const staleCount = $('staleCount');

// 版本围栏：只接受 revision 单调不减的状态（reset 也保持 revision 继续递增）。
const guard = createRevisionGuard(0);
let lastCueNonce = null;
let stream = null;
let hasOpenedBefore = false;

// ---------- 机位字幕记录 ----------

// 记录“屏上真实显示”的台词：待命画面喂 null（只计时不写字幕）；
// 掉线期间不喂新值，原句继续计时；重连直接喂当前句，跳过的句子不补录。
const hub = createRecordingHub({ now: () => Date.now(), cameraIds: CAMERAS });
let lastShownKey = Symbol('uninitialized'); // 避免首屏与开录前的重复喂入
let recFeedTimer = null;
const recTicker = setInterval(renderRecTimes, 250);

function feedDisplay(line) {
  const normalized = line ? { zh: line.zh || '', en: line.en || '' } : null;
  const key = normalized ? `${normalized.zh}\u0000${normalized.en}` : '\u0000standby';
  if (key === lastShownKey) return;
  lastShownKey = key;
  hub.setDisplay(normalized);
}

/** 掉线 / 重连时等 DOM 稳定后再补喂一次当前屏上句（跳句不补录，只从当前句继续）。 */
function scheduleFeedFromDom(delay = 350) {
  clearTimeout(recFeedTimer);
  recFeedTimer = setTimeout(() => {
    feedDisplay(currentDomLine());
    renderRecTimes();
  }, delay);
}

let hasRenderedState = false;

/** 读取屏上此刻实际显示的台词；未收到权威状态时视为无字（不得把“连接中”占位记成字幕）。 */
function currentDomLine() {
  if (!hasRenderedState) return null;
  if (cue.classList.contains('standby')) return null;
  return { zh: cueZh.textContent, en: cueEn.textContent };
}

const REC_STATUS_TEXT = {
  idle: '未开录',
  recording: '● 记录中',
  paused: '⏸ 已暂停',
  ended: '■ 已结束',
};

const recCams = $('recCams');
const recPanel = $('recPanel');

function cameraCardHtml(id) {
  const label = CAMERA_LABELS[id] || id;
  return `
    <div class="rec-cam" data-cam="${id}">
      <div class="rec-cam-head">
        <span class="cam-name">${label}</span>
        <span class="rec-status" data-role="status">未开录</span>
      </div>
      <div class="rec-time" data-role="time">00:00:00.000</div>
      <div class="rec-meta" data-role="meta">记录 0 段</div>
      <div class="rec-actions">
        <button class="btn small primary" type="button" data-act="start">开录</button>
        <button class="btn small" type="button" data-act="pause">暂停</button>
        <button class="btn small" type="button" data-act="resume">继续</button>
        <button class="btn small danger" type="button" data-act="end">结束</button>
      </div>
      <div class="rec-download" data-role="download" hidden>
        <a class="btn small" href="#" data-lang="both" download>⬇ 中英 WebVTT</a>
        <a class="btn small ghost" href="#" data-lang="zh" download>⬇ 中文</a>
        <a class="btn small ghost" href="#" data-lang="en" download>⬇ English</a>
      </div>
      <div class="rec-note" data-role="note"></div>
    </div>`;
}

function renderRecCard(id, snap) {
  const card = recCams.querySelector(`[data-cam="${id}"]`);
  if (!card || !snap) return;
  card.dataset.status = snap.status;
  card.querySelector('[data-role="status"]').textContent = REC_STATUS_TEXT[snap.status] || snap.status;
  card.querySelector('[data-role="time"]').textContent = formatClock(snap.timeMs);
  const meta = card.querySelector('[data-role="meta"]');
  meta.textContent =
    snap.status === 'idle'
      ? '从开录时刻计零'
      : `记录 ${snap.segmentCount} 段${snap.hasOpenSegment ? '（本段未完）' : ''} · 已扣暂停`;
  const dl = card.querySelector('[data-role="download"]');
  dl.hidden = !snap.canDownload;

  const buttons = card.querySelectorAll('[data-act]');
  for (const btn of buttons) {
    const act = btn.dataset.act;
    if (act === 'start') {
      btn.textContent = snap.status === 'ended' ? '↺ 重新开录' : '开录';
    }
    btn.disabled =
      (act === 'start' && snap.status === 'recording') ||
      (act === 'start' && snap.status === 'paused') ||
      (act === 'pause' && snap.status !== 'recording') ||
      (act === 'resume' && snap.status !== 'paused') ||
      (act === 'end' && (snap.status === 'idle' || snap.status === 'ended'));
  }
}

function renderRecTimes() {
  for (const id of hub.cameraIds) renderRecCard(id, hub.snapshot(id));
}

function buildRecCards() {
  recCams.innerHTML = hub.cameraIds.map(cameraCardHtml).join('');
  recCams.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    const card = btn.closest('.rec-cam');
    const id = card?.dataset.cam;
    if (!id || !hub.has(id)) return;
    const act = btn.dataset.act;
    // 开录 / 继续前，先从屏上重新确认当前显示的台词；尚未收到权威状态时不把“连接中”占位记成字幕。
    feedDisplay(currentDomLine());
    if (act === 'start') hub.start(id);
    else if (act === 'pause') hub.pause(id);
    else if (act === 'resume') hub.resume(id);
    else if (act === 'end') hub.end(id);

    const snap = hub.snapshot(id);
    const note = card.querySelector('[data-role="note"]');
    if (note) {
      note.textContent =
        snap.status === 'ended'
          ? snap.segmentCount > 0
            ? `已结束，可下载 ${snap.segmentCount} 段中英字幕；另一机位不受影响。`
            : '已结束，本次没有记录到上屏台词；另一机位不受影响。'
          : '';
    }
    renderRecCard(id, snap);
    if (snap.canDownload) wireDownloads(id, card);
  });
}

function filenameFor(id, lang) {
  const suffix = lang === 'zh' ? 'zh' : lang === 'en' ? 'en' : 'zh-en';
  return `subtitles-${id}-${suffix}.vtt`;
}

function wireDownloads(id, card) {
  for (const link of card.querySelectorAll('[data-lang]')) {
    const lang = link.dataset.lang;
    const text = hub.vtt(id, lang);
    // 每次结束都用最新内容生成，避免旧 Blob URL 泄漏；部分测试环境无 createObjectURL。
    if (link.dataset.url && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(link.dataset.url);
    const url = typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(new Blob([text], { type: 'text/vtt;charset=utf-8' }))
      : null;
    if (url) {
      link.href = url;
      link.dataset.url = url;
    } else {
      link.removeAttribute('href');
    }
    link.download = filenameFor(id, lang);
  }
}

if (!recCams) throw new Error('投影页缺少记录面板容器');
buildRecCards();
renderRecTimes();
if (document.body.classList.contains('embed')) {
  const btn = $('btnRecCollapse');
  recPanel.classList.add('collapsed');
  btn.textContent = '展开';
}

$('btnRecCollapse').addEventListener('click', (e) => {
  recPanelToggle(e.currentTarget);
});

function recPanelToggle(btn) {
  const collapsed = recPanel.classList.toggle('collapsed');
  btn.textContent = collapsed ? '展开' : '收起';
}

function setConn(mode) {
  connState.className = `conn ${mode === 'open' ? 'open' : mode === 'reconnecting' ? 'reconnecting' : ''}`;
  connText.textContent =
    mode === 'open' ? '实时' : mode === 'relay' ? '中继' : mode === 'reconnecting' ? '重连中…' : mode === 'closed' ? '已断开' : '连接中…';
}

/**
 * 所有状态（首屏 REST、SSE snapshot/state、重连刷新、人工注入）的唯一入口。
 * @returns {boolean} 是否被接受并渲染
 */
function renderState(state) {
  if (!state || !Number.isInteger(state.revision)) return false;

  // 关键防线：迟到 / 乱序的旧 revision 直接丢弃，不触碰任何 DOM。
  if (!guard.accept(state.revision)) {
    staleCount.textContent = String(guard.ignoredCount);
    staleLabel.classList.add('show');
    return false;
  }

  revLabel.textContent = String(state.revision);

  const line = state.current;
  if (!line) {
    cue.classList.add('standby');
    cueZh.textContent = '待 命';
    cueEn.textContent = 'STANDBY';
    cueDivider.style.display = 'none';
    posLabel.textContent = '';
  } else {
    cue.classList.remove('standby');
    cueZh.textContent = line.zh || '';
    cueEn.textContent = line.en || '';
    cueDivider.style.display = line.en ? '' : 'none';
    posLabel.textContent = `${state.currentIndex + 1} / ${state.total}`;
  }

  // 只有 cueNonce 变化（切句 / 重播）才重放入场动画；接班等 revision 变化不闪烁。
  if (lastCueNonce !== state.cueNonce) {
    lastCueNonce = state.cueNonce;
    cue.classList.remove('animate');
    void cue.offsetWidth; // 强制 reflow 以重启动画
    cue.classList.add('animate');
  }

  // 只把真正通过守卫、已上屏的台词喂给记录器；被拦截的旧消息不影响字幕记录。
  hasRenderedState = true;
  feedDisplay(line ? { zh: line.zh || '', en: line.en || '' } : null);
  renderRecTimes();
  return true;
}

async function refreshState() {
  try {
    const state = await api('/api/state').then((r) => r.body);
    renderState(state);
  } catch {
    setConn('closed');
    scheduleFeedFromDom(300);
  }
}

function startStream() {
  stream = connectEvents({
    onStatus: (mode) => {
      setConn(mode);
      // 真正的 EventSource 重连成功后，除 snapshot 外再显式拉一次权威当前状态。
      if (mode === 'open') {
        if (hasOpenedBefore) {
          refreshState();
          scheduleFeedFromDom();
        }
        hasOpenedBefore = true;
      }
    },
    onSnapshot: renderState,
    onState: renderState,
  });
}

// 启动：先直接拉当前字幕（不等 SSE），再订阅。
refreshState();
startStream();
scheduleFeedFromDom(700); // 首次连接兜底：若首屏 REST 未回，也按屏上句开录

// 双击舞台全屏
document.getElementById('stage').addEventListener('dblclick', () => {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else document.documentElement.requestFullscreen?.();
});

// 纯净模式：隐藏 HUD / 演示工具
document.getElementById('btnClean').addEventListener('click', (e) => {
  document.body.classList.toggle('clean');
  e.currentTarget.textContent = document.body.classList.contains('clean') ? '退出纯净模式' : '🧹 纯净模式';
});

// ---- 演示 / 自动测试钩子 ----

// 注入一条 revision 极旧、内容刺眼的“迟到消息”，必须被围栏拦截，画面不变。
window.__injectLate = function injectLate() {
  // 构造一条同一版本流中“严重迟到”的消息：revision 远小于当前已应用版本。
  const staleRevision = guard.appliedRevision - 1000;
  const fake = {
    revision: staleRevision,
    cueNonce: -9999,
    currentIndex: 0,
    total: 99,
    current: { zh: '【迟到旧消息】这句绝对不应该出现', en: 'LATE STALE MESSAGE — MUST NOT RENDER' },
  };
  const beforeRevision = guard.appliedRevision;
  const accepted = renderState(fake);
  return {
    accepted,
    beforeRevision,
    appliedRevision: guard.appliedRevision,
    ignoredCount: guard.ignoredCount,
    shownZh: cueZh.textContent,
  };
};

window.__getDebug = () => ({
  appliedRevision: guard.appliedRevision,
  ignoredCount: guard.ignoredCount,
  cueNonce: lastCueNonce,
  shownZh: cueZh.textContent,
  shownEn: cueEn.textContent,
  recording: hub.snapshots(),
});

// 字幕记录的操作与导出：供页面按钮、/demo 自动剧本与 jsdom 测试共用。
window.__recording = {
  cameras: () => hub.cameraIds,
  snapshot: (id) => hub.snapshot(normalizeCameraId(id)),
  snapshots: () => hub.snapshots(),
  start: (id) => hub.start(normalizeCameraId(id)),
  pause: (id) => hub.pause(normalizeCameraId(id)),
  resume: (id) => hub.resume(normalizeCameraId(id)),
  end: (id) => hub.end(normalizeCameraId(id)),
  reset: (id) => {
    // 机位未开录时保持当前屏上句，下一次开录仍从它记起。
    const keepDisplay = currentDomLine();
    let result;
    if (id === undefined || id === null) {
      for (const cam of hub.cameraIds) hub.reset(cam);
      result = hub.snapshots();
    } else {
      result = hub.reset(normalizeCameraId(id));
    }
    hub.setDisplay(keepDisplay);
    lastShownKey = keepDisplay ? `${keepDisplay.zh}\u0000${keepDisplay.en}` : '\u0000standby';
    renderRecTimes();
    return result;
  },
  vtt: (id, lang = 'both') => hub.vtt(normalizeCameraId(id), lang),
  downloadUrl: (id, lang = 'both') => {
    const id2 = normalizeCameraId(id);
    if (!hub.has(id2)) return null;
    return URL.createObjectURL(new Blob([hub.vtt(id2, lang)], { type: 'text/vtt;charset=utf-8' }));
  },
  /** 演示用：展开记录面板，方便同屏观察两个机位的时码变化。 */
  showPanel() {
    recPanel.classList.remove('collapsed');
    $('btnRecCollapse').textContent = '收起';
    return true;
  },
  /** 把导出内容真正挂到页面上的 <a download>，并返回文件名/内容，便于浏览器点验。 */
  prepareDownload(id, lang = 'both') {
    const id2 = normalizeCameraId(id);
    const card = recCams.querySelector(`[data-cam="${id2}"]`);
    if (!card) return null;
    wireDownloads(id2, card);
    const link = [...card.querySelectorAll('[data-lang]')].find((a) => a.dataset.lang === lang);
    if (!link) return null;
    link.click();
    return { filename: link.download, href: link.href, text: hub.vtt(id2, lang) };
  },
};

// 手动模拟断连 → 重连 → 重新同步当前字幕
window.__reconnect = async function reconnect() {
  setConn('reconnecting');
  if (stream && typeof stream.close === 'function') {
    stream.close();
    stream = null;
    await sleep(900);
    startStream();
    await sleep(350);
    await refreshState();
    scheduleFeedFromDom(0);
  } else {
    // relay 嵌入模式：重新拉取权威快照完成再同步
    await sleep(700);
    await refreshState();
    setConn('relay');
    scheduleFeedFromDom(0);
  }
  return window.__getDebug();
};

document.getElementById('btnInjectLate').addEventListener('click', () => {
  const r = window.__injectLate();
  const btn = document.getElementById('btnInjectLate');
  const old = btn.textContent;
  btn.textContent = r.accepted ? '⚠ 旧消息竟被接受！' : `✅ 已拦截（累计 ${r.ignoredCount}）`;
  setTimeout(() => {
    btn.textContent = old;
  }, 1800);
});

document.getElementById('btnReconnect').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = '重连中…';
  await window.__reconnect();
  btn.textContent = '✅ 已同步当前字幕';
  setTimeout(() => {
    btn.disabled = false;
    btn.textContent = '🔌 模拟断连重连';
  }, 1600);
});

window.addEventListener('beforeunload', () => {
  clearInterval(recTicker);
  clearTimeout(recFeedTimer);
});
