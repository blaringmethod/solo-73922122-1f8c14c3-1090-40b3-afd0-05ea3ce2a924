// public/demo.js — /demo 页：单条 SSE 中继给三个 iframe + 可重复执行的浏览器验收剧本
import { connectEvents, sleep } from './common.js';

const logBody = document.getElementById('logBody');
const btnRun = document.getElementById('btnRun');
const btnReset = document.getElementById('btnReset');
const stepItems = [...document.querySelectorAll('#steps li')];

// ---------- 日志 / 步骤 ----------

function log(level, text) {
  const line = document.createElement('div');
  line.className = `log-line ${level}`;
  line.textContent = text;
  logBody.appendChild(line);
  logBody.scrollTop = logBody.scrollHeight;
}

function clearLog() {
  logBody.innerHTML = '';
}

function setStep(index, state) {
  const li = stepItems[index];
  if (!li) return;
  li.classList.remove('active', 'pass', 'fail');
  if (state) li.classList.add(state);
}

function resetSteps() {
  for (const li of stepItems) li.classList.remove('active', 'pass', 'fail');
}

// ---------- 事件中继：父页一条 SSE，转发给 relay=1 的 iframe ----------

const frames = () => [...document.querySelectorAll('.demo-grid iframe')];

function relay(kind, data) {
  for (const frame of frames()) {
    try {
      frame.contentWindow?.postMessage({ source: 'subtitle-demo-relay', kind, data }, location.origin);
    } catch {
      /* iframe 尚未就绪 */
    }
  }
}

connectEvents({
  onSnapshot: (d) => relay('snapshot', d),
  onState: (d) => relay('state', d),
  onAudit: (d) => relay('audit', d),
  onStatus: (d) => relay('status', d),
});

// ---------- 原始 fetch（409 也要拿到响应体） ----------

async function call(method, path, body) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, body: data, replay: res.headers.get('Idempotent-Replay') === 'true' };
}

async function getState() {
  return (await call('GET', '/api/state')).body;
}

function projectionWindow() {
  return document.querySelector('iframe[name="projection"]').contentWindow;
}

async function waitForProjectionHook(timeout = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      if (projectionWindow().__injectLate && projectionWindow().__getDebug) return;
    } catch {
      /* 跨域? 同源，继续等 */
    }
    await sleep(120);
  }
  throw new Error('投影 iframe 钩子未就绪');
}

// ---------- 自动剧本 ----------

async function runDemo() {
  btnRun.disabled = true;
  btnReset.disabled = true;
  clearLog();
  resetSteps();
  let pass = 0;
  let fail = 0;
  let baseRev = 1; // /api/reset 之后的 revision（reset 也保持版本号全局单调）
  const stamp = Date.now().toString(36); // 每次运行用独立指令号，重跑不被幂等回放干扰
  const cid = (name) => `demo-${stamp}-${name}`;

  function check(name, condition, detail = '') {
    if (condition) {
      pass += 1;
      log('ok', `  ✅ ${name}${detail ? ` — ${detail}` : ''}`);
    } else {
      fail += 1;
      log('err', `  ❌ ${name}${detail ? ` — ${detail}` : ''}`);
    }
    return !!condition;
  }

  async function step(index, title, fn) {
    setStep(index, 'active');
    const failsBefore = fail;
    log('info', `\n【步骤 ${index + 1}】${title}`);
    try {
      await fn();
    } catch (err) {
      check('步骤执行未抛出异常', false, err?.message || String(err));
    }
    setStep(index, fail > failsBefore ? 'fail' : 'pass');
  }

  try {
    await waitForProjectionHook();

    await step(0, '重置为已知状态：A 当班、epoch=1、第 1 句', async () => {
      const r = await call('POST', '/api/reset');
      check('POST /api/reset → 200', r.status === 200, `status=${r.status}`);
      baseRev = r.body.revision;
      await sleep(700); // 让中继事件到达三个 iframe
      const s = await getState();
      check('重置后 activeConsole=A / epoch=1 / currentIndex=0',
        s.activeConsole === 'A' && s.epoch === 1 && s.currentIndex === 0,
        `active=${s.activeConsole}, epoch=${s.epoch}, index=${s.currentIndex}`);
    });

    await step(1, 'A 台正常「切下一句」', async () => {
      const r = await call('POST', '/api/takeover', { console: 'A' });
      check('A 处于当班', r.status === 200 && r.body.activeConsole === 'A');
      const c = await call('POST', '/api/command', {
        commandId: cid('next-1'), console: 'A', epoch: 1, action: 'next',
      });
      check('next demo-next-1 → 200 且到第 2 句',
        c.status === 200 && c.body.currentIndex === 1,
        `status=${c.status}, index=${c.body?.currentIndex}`);
      await sleep(350);
    });

    await step(2, '模拟切句回执丢失：同一指令号重发，必须是原结果且不多切', async () => {
      const payload = { commandId: cid('lost-1'), console: 'A', epoch: 1, action: 'next' };
      const first = await call('POST', '/api/command', payload);
      check(`首次发送生效 → 第 3 句 / rev=${baseRev + 2}`,
        first.status === 200 && first.body.currentIndex === 2 && first.body.revision === baseRev + 2,
        `index=${first.body?.currentIndex}, rev=${first.body?.revision}`);

      // 回执丢失：客户端用完全相同的报文重发
      const second = await call('POST', '/api/command', payload);
      check('同号重发带 Idempotent-Replay: true', second.replay === true, `replay=${second.replay}`);
      check('重发返回完全相同的 index/revision',
        second.status === 200 &&
        second.body.currentIndex === first.body.currentIndex &&
        second.body.revision === first.body.revision,
        `重发 index=${second.body?.currentIndex}, rev=${second.body?.revision}`);

      const s = await getState();
      check('服务端实际位置仍停在第 3 句，没有多切一句',
        s.currentIndex === 2 && s.revision === first.body.revision,
        `state index=${s.currentIndex}, rev=${s.revision}`);
      await sleep(350);
    });

    let indexAtHandover;
    await step(3, 'B 台接班：epoch+1，当前字幕（第 3 句）原样保留', async () => {
      const before = await getState();
      indexAtHandover = before.currentIndex;
      const r = await call('POST', '/api/takeover', { console: 'B' });
      check('B 接班 → 200 且 epoch=2', r.status === 200 && r.body.epoch === 2, `epoch=${r.body?.epoch}`);
      check('接班响应中 currentIndex 不变', r.body.currentIndex === indexAtHandover,
        `before=${indexAtHandover}, after=${r.body.currentIndex}`);
      const after = await getState();
      check('接班后服务端 currentIndex 仍相同（投影不跳句）',
        after.currentIndex === indexAtHandover && after.activeConsole === 'B',
        `index=${after.currentIndex}, active=${after.activeConsole}`);
      await sleep(500);
      const dbg = projectionWindow().__getDebug();
      check('投影已同步到接班后的 revision，且仍显示第 3 句内容',
        dbg.appliedRevision === after.revision && dbg.shownZh === after.current.zh,
        `appliedRev=${dbg.appliedRevision}, serverRev=${after.revision}`);
    });

    await step(4, 'A 台一条“未生效的在途指令”落地 → 永久作废（409）', async () => {
      // 该指令在 A 当班时备好（epoch=1），落地时 B 已当班
      const payload = { commandId: cid('void-1'), console: 'A', epoch: 1, action: 'next' };
      const r = await call('POST', '/api/command', payload);
      check('旧控台指令 → 409 且 voided=true',
        r.status === 409 && r.body.voided === true,
        `status=${r.status}, code=${r.body?.code}`);
      check('错误码为 NOT_ON_DUTY 或 STALE_EPOCH',
        r.body.code === 'NOT_ON_DUTY' || r.body.code === 'STALE_EPOCH', r.body.code);
      const s = await getState();
      check('作废后字幕位置不变', s.currentIndex === indexAtHandover, `index=${s.currentIndex}`);
    });

    await step(5, 'A 台再次接班后，重发同一旧指令 / 新的旧任期指令，仍被围栏拦截', async () => {
      const t = await call('POST', '/api/takeover', { console: 'A' });
      check('A 再次接班 → epoch=3', t.body.epoch === 3, `epoch=${t.body?.epoch}`);

      const retry = await call('POST', '/api/command', {
        commandId: cid('void-1'), console: 'A', epoch: 1, action: 'next',
      });
      check('重发已作废指令 → 回放同一 409 结果',
        retry.status === 409 && retry.replay === true && retry.body.code === 'NOT_ON_DUTY',
        `status=${retry.status}, replay=${retry.replay}, code=${retry.body?.code}`);

      const freshStale = await call('POST', '/api/command', {
        commandId: cid('void-2'), console: 'A', epoch: 1, action: 'next',
      });
      check('从未到过服务端的旧任期指令 → STALE_EPOCH 409',
        freshStale.status === 409 && freshStale.body.code === 'STALE_EPOCH',
        `status=${freshStale.status}, code=${freshStale.body?.code}`);

      const s = await getState();
      check('两次拦截后位置依旧不变', s.currentIndex === indexAtHandover, `index=${s.currentIndex}`);
    });

    await step(6, '投影页收到 revision=-999 的迟到刺眼旧消息 → 守卫丢弃，画面不变', async () => {
      const before = projectionWindow().__getDebug();
      const injection = projectionWindow().__injectLate();
      check('注入函数返回 accepted=false', injection.accepted === false);
      check('守卫版本号没有倒退', injection.appliedRevision === before.appliedRevision,
        `applied=${injection.appliedRevision}`);
      check('累计拦截数 +1', injection.ignoredCount >= 1, `ignored=${injection.ignoredCount}`);
      const s = await getState();
      check('画面文字仍是服务端当前句，没有变成“迟到旧消息”',
        injection.shownZh === s.current.zh && !injection.shownZh.includes('迟到'),
        `shown="${injection.shownZh?.slice(0, 18)}…"`);
    });

    await step(7, '投影重连直接恢复当前字幕；A 用新任期继续切句，演出接得上', async () => {
      const sBefore = await getState();
      const dbgReconnect = await projectionWindow().__reconnect();
      check('重连 / 再同步后 appliedRevision = 服务端 rev',
        dbgReconnect.appliedRevision === sBefore.revision,
        `applied=${dbgReconnect.appliedRevision}, server=${sBefore.revision}`);

      const next = await call('POST', '/api/command', {
        commandId: cid('after-takeover'), console: 'A', epoch: 3, action: 'next',
      });
      check('新任期内合法切句 → 200 且推进到第 4 句',
        next.status === 200 && next.body.currentIndex === 3,
        `index=${next.body?.currentIndex}`);

      // 等待中继 SSE 到达投影 iframe
      const deadline = Date.now() + 3000;
      let dbg;
      while (Date.now() < deadline) {
        dbg = projectionWindow().__getDebug();
        const s = await getState();
        if (dbg.appliedRevision === s.revision && dbg.shownZh === s.current.zh) break;
        await sleep(150);
      }
      const s = await getState();
      check('投影实时跟随到新句（无回跳）',
        dbg.appliedRevision === s.revision && dbg.shownZh === s.current.zh,
        `applied=${dbg.appliedRevision}, server=${s.revision}`);
    });

    log('muted', '\n────────────────────────────────────────');
    if (fail === 0) {
      log('ok', `🎉 全部通过：${pass} 项断言成功，0 项失败。接班语义、幂等与防回退均符合预期。`);
    } else {
      log('err', `⚠ 完成：${pass} 项通过，${fail} 项失败，请检查上面的红色记录。`);
    }
  } finally {
    btnRun.disabled = false;
    btnReset.disabled = false;
  }
}

btnRun.addEventListener('click', runDemo);

// ---------- 字幕记录演示：两机位错开开录、暂停，并在结束后下载 WebVTT ----------

function recWindow() {
  return projectionWindow();
}

async function waitForRecHook(timeout = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const rec = recWindow().__recording;
      if (rec && typeof rec.start === 'function') return rec;
    } catch {
      /* iframe 尚未就绪 */
    }
    await sleep(120);
  }
  throw new Error('投影记录钩子未就绪');
}

function parseVttCues(text) {
  const cues = [];
  const blocks = String(text || '').replace(/\r\n/g, '\n').split(/\n\n/);
  for (const block of blocks) {
    const lines = block.split('\n');
    const timing = lines.find((line) => line.includes('-->'));
    if (!timing) continue;
    const [rawStart, rawEnd] = timing.split('-->').map((s) => s.trim().split(/\s+/)[0]);
    const toMs = (stamp) => {
      const parts = stamp.split(':');
      const [h, m, sec] = parts.length === 3 ? parts : ['0', ...parts];
      return (Number(h) * 3600 + Number(m) * 60 + Number(sec.split('.')[0])) * 1000 +
        Number((sec.split('.')[1] || '0').padEnd(3, '0'));
    };
    const body = lines.slice(lines.indexOf(timing) + 1).filter(Boolean);
    cues.push({ start: toMs(rawStart), end: toMs(rawEnd), startRaw: rawStart, endRaw: rawEnd, lines: body });
  }
  return cues;
}

async function runRecordingDemo() {
  const btn = document.getElementById('btnRecDemo');
  const runBtn = document.getElementById('btnRun');
  btn.disabled = true;
  runBtn.disabled = true;
  clearLog();
  resetSteps();
  let pass = 0;
  let fail = 0;

  function check(name, condition, detail = '') {
    if (condition) {
      pass += 1;
      log('ok', `  ✅ ${name}${detail ? ` — ${detail}` : ''}`);
    } else {
      fail += 1;
      log('err', `  ❌ ${name}${detail ? ` — ${detail}` : ''}`);
    }
    return !!condition;
  }

  const t0 = Date.now();
  const stampLabel = (ms) => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;
  const note = (text) => log('info', `  ${stampLabel()} ${text}`);

  try {
    const rec = await waitForRecHook();
    rec.showPanel?.();
    await call('POST', '/api/reset');
    rec.reset(); // 清掉上一次演示留下的记录（投影页重新从当前句开始喂）
    await sleep(700);

    log('info', '\n【字幕记录】机位 1 先开录');
    note('机位 1 开录：屏上此刻是第 1 句');
    rec.start('cam1');
    await sleep(900);

    log('info', '\n【字幕记录】机位 2 错开 1 秒后才开录');
    note('机位 2 开录：同样从屏上当时的第 1 句记起');
    rec.start('cam2');
    await sleep(1800);
    const beforePause = rec.snapshot('cam1');
    check('两机位各自计零、错开开录（cam1 领先 cam2）',
      beforePause.timeMs > rec.snapshot('cam2').timeMs + 400,
      `cam1=${beforePause.timeMs}ms, cam2=${rec.snapshot('cam2').timeMs}ms`);

    log('info', '\n【字幕记录】机位 1 暂停；投影照常切句');
    note('cam1 暂停，紧接着投影切到第 2 句（暂停期间照常播出）');
    rec.pause('cam1');
    const pausedAt = rec.snapshot('cam1').timeMs;
    const c2 = await call('POST', '/api/command', {
      commandId: `rec-demo-${Date.now().toString(36)}-next`, console: 'A', epoch: 1, action: 'next',
    });
    check('投影在 cam1 暂停时照常切到第 2 句', c2.status === 200 && c2.body.currentIndex === 1,
      `index=${c2.body?.currentIndex}`);
    const currentBeforeResume = c2.body?.current || (await getState()).current;
    await sleep(2200);
    const cam1WhilePaused1 = rec.snapshot('cam1');
    check('暂停中 cam1 时码冻结（2 秒后仍不动）',
      cam1WhilePaused1.timeMs === pausedAt && cam1WhilePaused1.status === 'paused',
      `pausedAt=${pausedAt}, now=${cam1WhilePaused1.timeMs}`);
    check('暂停中 cam2 照常计时、记录了第 2 句',
      rec.snapshot('cam2').timeMs > pausedAt && rec.snapshot('cam2').segments.length >= 2,
      `cam2=${rec.snapshot('cam2').timeMs}ms, segs=${rec.snapshot('cam2').segments.length}`);

    log('info', '\n【字幕记录】机位 1 继续；暂停时长从它的时码扣除');
    note('cam1 继续：从屏上当时的第 2 句记起，暂停的约 2 秒不计入 cam1 录像时码');
    const cam2JustBeforeResume = rec.snapshot('cam2').timeMs;
    rec.resume('cam1');
    const cam1AtResume = rec.snapshot('cam1').timeMs;
    check('继续后 cam1 时码仍停在暂停点（暂停时长未计入）',
      Math.abs(cam1AtResume - pausedAt) < 200,
      `pauseAt=${pausedAt}ms, now=${cam1AtResume}ms`);
    check('同一时刻 cam2 比 cam1 多出约一次暂停时长（两机位时码各自独立）',
      cam2JustBeforeResume - cam1AtResume >= 1000,
      `cam1=${cam1AtResume}ms, cam2=${cam2JustBeforeResume}ms`);
    check('继续后 cam1 从第 2 句记起（不是暂停前那句）',
      rec.snapshot('cam1').segments.some((s) => s.zh === currentBeforeResume?.zh),
      `最后一段="${rec.snapshot('cam1').segments.at(-1)?.zh}"`);

    await sleep(600);
    log('info', '\n【字幕记录】相邻且中英文字相同的两段合并');
    note('重播同一句（goto 同 index）：cam2 的两段应合并，不产生重复字幕条目');
    const sameIndex = (await getState()).currentIndex;
    const beforeMerge = rec.snapshot('cam2').segmentCount;
    await call('POST', '/api/command', {
      commandId: `rec-demo-${Date.now().toString(36)}-replay`, console: 'A', epoch: 1, action: 'replay', index: sameIndex,
    });
    await sleep(600);
    const afterMerge = rec.snapshot('cam2');
    check('重播同句不新增字幕段（相邻相同文字合并）',
      afterMerge.segmentCount === beforeMerge && afterMerge.hasOpenSegment,
      `before=${beforeMerge}, after=${afterMerge.segmentCount}`);

    log('info', '\n【字幕记录】模拟投影掉线再重连：原句时间照计，跳过的句子不补录');
    note('cam2 在第 2 句上停住：重连时直接跟到最新屏上句，不在中间补录');
    const offlineBefore = rec.snapshot('cam2');
    await projectionWindow().__reconnect();
    await sleep(1200);
    const offlineAfter = rec.snapshot('cam2');
    check('掉线期间原句继续计时（时码在走）',
      offlineAfter.timeMs > offlineBefore.timeMs,
      `before=${offlineBefore.timeMs}ms, after=${offlineAfter.timeMs}ms`);
    check('重连后没有把同一句重复补录',
      offlineAfter.segmentCount === offlineBefore.segmentCount,
      `before=${offlineBefore.segmentCount}, after=${offlineAfter.segmentCount}`);

    log('info', '\n【字幕记录】机位 1 结束 → 下载中英 WebVTT；机位 2 照常记录');
    note('cam1 结束，cam2 继续不受影响');
    const cam2StatusBeforeEnd = rec.snapshot('cam2').status;
    rec.end('cam1');
    const cam1 = rec.snapshot('cam1');
    check('机位 1 结束后可下载', cam1.status === 'ended' && cam1.canDownload === true);
    check('机位 1 结束时另一机位仍在记录',
      cam2StatusBeforeEnd === 'recording' || rec.snapshot('cam2').status === 'recording',
      `cam2=${rec.snapshot('cam2').status}`);

    const download = rec.prepareDownload('cam1', 'both');
    check('下载得到 .vtt 文件与 WebVTT 头',
      !!download && download.filename.endsWith('.vtt') && download.text.startsWith('WEBVTT'),
      download ? download.filename : '(无下载)');
    const cues = parseVttCues(download?.text || '');
    check('中英 WebVTT 每个条目含中文和英文两行',
      cues.length > 0 && cues.every((cue) => cue.lines.length === 2),
      `${cues.length} 条`);
    check('机位 1 的条目从 0 秒开始（从开录时刻计零）',
      cues[0]?.start === 0, `首条起于 ${cues[0]?.startRaw}`);
    const vttEnds = cues.map((c) => c.endRaw);
    check('条目按时间递增、无重叠',
      cues.every((c, i) => i === 0 || c.start >= cues[i - 1].end),
      vttEnds.join(','));

    // 机位 2 继续记录，之后再结束并导出
    await sleep(1200);
    rec.end('cam2');
    const cam2Snap = rec.snapshot('cam2');
    const download2 = rec.prepareDownload('cam2', 'zh');
    const cues2 = parseVttCues(download2?.text || '');
    check('机位 2 独立结束并导出中文单语 WebVTT',
      cam2Snap.status === 'ended' && !!download2 && cues2.every((c) => c.lines.length === 1),
      `${cues2.length} 条`);
    check('两机位的 WebVTT 互不覆盖（cam2 时码更长）',
      (cues2.at(-1)?.end ?? 0) > (cues.at(-1)?.end ?? 0),
      `cam1=${cues.at(-1)?.endRaw}, cam2=${cues2.at(-1)?.endRaw}`);

    await call('POST', '/api/reset');
    rec.reset();

    log('muted', '\n────────────────────────────────────────');
    if (fail === 0) {
      log('ok', `🎉 字幕记录演示通过：${pass} 项断言，0 项失败。两机位错开开录、暂停扣时、相邻合并、掉线计时、独立结束与下载均符合预期。`);
    } else {
      log('err', `⚠ 字幕记录演示：${pass} 项通过，${fail} 项失败，请检查上面的红色记录。`);
    }
  } catch (err) {
    fail += 1;
    log('err', `❌ 字幕记录演示异常：${err?.message || err}`);
  } finally {
    btn.disabled = false;
    runBtn.disabled = false;
  }
}

btnRecDemo.addEventListener('click', runRecordingDemo);

btnReset.addEventListener('click', async () => {
  await call('POST', '/api/reset');
  clearLog();
  resetSteps();
  log('muted', '已调用 /api/reset，三个页面将通过实时事件回到示例初始状态。');
});

// 初始提示
log('muted', '准备就绪：点击右上角「▶ 自动播放接班剧本」，或直接在左侧两个控台手动操作。');
