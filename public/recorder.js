// public/recorder.js
// 机位字幕记录：按投影屏上“实际显示”的台词计时，供演出录像后期对齐使用。
//
// 规则：
// - 每个机位独立开录，各自从开录时刻计零；开录 / 继续都从屏上当时显示的台词记起。
// - 暂停只停本机位时码，投影照常播出；暂停时长从该机位时码中扣除。
// - 记录只跟随传入的“已显示台词”（由投影页在状态守卫通过后喂入）：
//   投影掉线时屏上原句仍在显示，时间照计；重连后直接跳到当前句，
//   中间从未上屏的跳句不会补录。
// - 待命画面（无台词）只走时码，不写字幕条目。
// - 同一机位内相邻且中英文字都相同的字幕合并为一段。
// - 结束后可导出双语 / 单语 WebVTT。
//
// 本模块零 DOM 依赖，可在 Node 中直接单测。

export const CAMERAS = ['cam1', 'cam2'];
export const CAMERA_LABELS = { cam1: '机位 1', cam2: '机位 2' };

export function normalizeCameraId(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (['1', 'a', 'cam1', 'cam-1', 'camera1', 'camera-1', '机位1', '机位一'].includes(lower)) return 'cam1';
  if (['2', 'b', 'cam2', 'cam-2', 'camera2', 'camera-2', '机位2', '机位二'].includes(lower)) return 'cam2';
  return raw;
}

export function normalizeLine(line) {
  if (!line || typeof line !== 'object') return null;
  const zh = String(line.zh ?? '').trim();
  const en = String(line.en ?? '').trim();
  if (!zh && !en) return null;
  return { zh, en };
}

function sameLine(a, b) {
  return !!a && !!b && a.zh === b.zh && a.en === b.en;
}

/** 时码显示用：00:00:00.000（超过 24h 也继续累加小时） */
export function formatClock(ms) {
  return formatTimestamp(ms);
}

/** WebVTT 时间戳：HH:MM:SS.mmm */
export function formatTimestamp(ms) {
  const total = Math.max(0, Math.round(Number(ms) || 0));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const millis = total % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

export class CameraRecorder {
  constructor(id, { now = () => Date.now() } = {}) {
    const normalized = normalizeCameraId(id) || String(id);
    this.id = normalized;
    this.label = CAMERA_LABELS[normalized] || normalized;
    this.now = now;

    this.status = 'idle'; // idle | recording | paused | ended
    this.segments = []; // { start, end, zh, en }，单位 ms；end=null 表示当前开口段
    this.open = null;
    this.displayed = null; // 最近一次屏上真正显示的台词（待命为 null）
    this.gapBroken = false; // 待命画面是否打断“相邻相同文字可合并”的连续性
    this.startedAt = null;
    this.pausedAt = null;
    this.pausedTotal = 0;
    this.endedAt = null;
  }

  /** 本机位当前录像时码（ms）。暂停时冻结，结束后定型。 */
  get timeMs() {
    return this.#clock(this.now());
  }

  #clock(at) {
    if (this.status === 'idle' || this.startedAt === null) return 0;
    if (this.status === 'paused') {
      return Math.max(0, this.pausedAt - this.startedAt - this.pausedTotal);
    }
    const end = this.status === 'ended' ? this.endedAt : at;
    return Math.max(0, end - this.startedAt - this.pausedTotal);
  }

  #closeOpen(at) {
    if (!this.open) return;
    this.open.end = Math.max(this.open.start, at);
    this.open = null;
  }

  #begin(line, at) {
    if (!line) {
      // 待命 / 无字画面：只计时，不产生字幕段；并切断与上一段的相邻合并。
      this.gapBroken = true;
      this.open = null;
      return;
    }
    const last = this.segments[this.segments.length - 1];
    if (last && last.end !== null && !this.gapBroken && sameLine(last, line)) {
      // 相邻且中英文字完全相同：把上一段重新打开，延长到下一次换句。
      last.end = null;
      this.open = last;
    } else {
      this.segments.push({ start: at, end: null, zh: line.zh, en: line.en });
      this.open = this.segments[this.segments.length - 1];
    }
    this.gapBroken = false;
  }

  #transition(line, at) {
    const t = this.#clock(at);
    this.#closeOpen(t);
    this.#begin(line, t);
  }

  /** 投影页每次真正上屏（且通过 revision 守卫）后调用。 */
  setDisplay(line) {
    const next = normalizeLine(line);
    if (this.status === 'recording') this.#transition(next, this.now());
    this.displayed = next; // 暂停期间也同步“当前屏上句”，供继续时使用
  }

  start() {
    if (this.status === 'recording') return this.snapshot(); // 已在记录，避免误重置
    if (this.status === 'paused') return this.snapshot(); // 暂停中须用「继续」
    this.status = 'recording';
    this.startedAt = this.now();
    this.pausedAt = null;
    this.pausedTotal = 0;
    this.endedAt = null;
    this.segments = [];
    this.open = null;
    this.gapBroken = false;
    // 开录时从屏上当时显示的台词记起。
    this.#begin(this.displayed, 0);
    return this.snapshot();
  }

  pause() {
    if (this.status !== 'recording') return this.snapshot();
    const at = this.now();
    this.#closeOpen(this.#clock(at));
    this.pausedAt = at;
    this.status = 'paused';
    return this.snapshot();
  }

  resume() {
    if (this.status !== 'paused') return this.snapshot();
    const at = this.now();
    this.pausedTotal += Math.max(0, at - this.pausedAt);
    this.pausedAt = null;
    this.status = 'recording';
    // 继续时从屏上当时显示的台词记起；暂停时长已从时码中扣除。
    this.#begin(this.displayed, this.#clock(at));
    return this.snapshot();
  }
  end() {
    if (this.status === 'ended' || this.status === 'idle') return this.snapshot();
    const at = this.now();
    if (this.status === 'paused') {
      // 在暂停中结束：把最后这段暂停也计入扣除，时码停在暂停瞬间。
      this.pausedTotal += Math.max(0, at - this.pausedAt);
      this.pausedAt = null;
      this.endedAt = at;
      this.status = 'ended';
    } else {
      this.#closeOpen(this.#clock(at));
      this.endedAt = at;
      this.status = 'ended';
    }
    return this.snapshot();
  }

  /** 清空记录，回到未开录（新一次演出 / 演示重跑时使用）；屏上当前句保留，供下一次开录使用。 */
  reset() {
    this.status = 'idle';
    this.segments = [];
    this.open = null;
    this.gapBroken = false;
    this.startedAt = null;
    this.pausedAt = null;
    this.pausedTotal = 0;
    this.endedAt = null;
    return this.snapshot();
  }

  #exportSegments() {
    const nowMs = this.#clock(this.now());
    return this.segments.map((seg) => ({
      start: Math.round(seg.start),
      end: Math.round(seg.end === null ? nowMs : seg.end),
      zh: seg.zh,
      en: seg.en,
    }));
  }

  snapshot() {
    const segments = this.#exportSegments();
    const timeMs = Math.round(this.#clock(this.now()));
    return {
      id: this.id,
      label: this.label,
      status: this.status,
      timeMs,
      segments,
      segmentCount: segments.length,
      canDownload: this.status === 'ended',
      hasOpenSegment: !!this.open,
    };
  }

  /**
   * 生成 WebVTT。
   * @param {'both'|'zh'|'en'|'bilingual'} lang
   */
  toVtt(lang = 'both') {
    const mode = String(lang || 'both').toLowerCase();
    const wantZh = mode !== 'en';
    const wantEn = mode !== 'zh';
    let out = 'WEBVTT\n\n';
    let index = 0;

    for (const seg of this.#exportSegments()) {
      const lines = [];
      if (wantZh && seg.zh) lines.push(seg.zh);
      if (wantEn && seg.en) lines.push(seg.en);
      if (!lines.length) continue;

      // WebVTT 要求 cue 结束必须晚于开始；极端同一毫秒换句时保底 1ms。
      const start = Math.max(0, seg.start);
      const end = Math.max(start + 1, seg.end);
      index += 1;
      out += `${index}\n${formatTimestamp(start)} --> ${formatTimestamp(end)}\n${lines.join('\n')}\n\n`;
    }
    return out;
  }
}

/** 同一投影屏上的两路机位记录器。 */
export function createRecordingHub({ now = () => Date.now(), cameraIds = CAMERAS } = {}) {
  const recorders = new Map();
  for (const rawId of cameraIds) {
    const id = normalizeCameraId(rawId) || String(rawId);
    recorders.set(id, new CameraRecorder(id, { now }));
  }

  const get = (id) => recorders.get(normalizeCameraId(id) || String(id)) || null;

  return {
    cameraIds: [...recorders.keys()],
    has: (id) => !!get(id),
    /** 投影页在状态守卫通过、DOM 已更新后调用。 */
    setDisplay(line) {
      for (const recorder of recorders.values()) recorder.setDisplay(line);
    },
    start(id) {
      return get(id)?.start() ?? null;
    },
    pause(id) {
      return get(id)?.pause() ?? null;
    },
    resume(id) {
      return get(id)?.resume() ?? null;
    },
    end(id) {
      return get(id)?.end() ?? null;
    },
    reset(id) {
      return get(id)?.reset() ?? null;
    },
    snapshot(id) {
      return get(id)?.snapshot() ?? null;
    },
    snapshots() {
      return [...recorders.values()].map((recorder) => recorder.snapshot());
    },
    vtt(id, lang = 'both') {
      return get(id)?.toVtt(lang) ?? null;
    },
  };
}
