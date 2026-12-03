// 资料归一化：现场文件只读，所有判断从归一化副本得出。
// 旧传感器 (unit: old) 只报相对位移 delta 和壳温 shell；新传感器 (unit: new)
// 报定位基准 datum 与实测管温 pipe。安装代次 epoch 决定哪一份读数有效。

const KINDS = new Map([
  ['request', 'handoff-request'],
  ['handoff-request', 'handoff-request'],
  ['closed', 'closure-completed'],
  ['closure-request', 'closure-request'],
  ['closure-completed', 'closure-completed'],
  ['reopened', 'reopen-completed'],
  ['reopen-completed', 'reopen-completed'],
  ['handed-to-road', 'handoff-completed'],
  ['handoff-completed', 'handoff-completed'],
  ['inspect-request', 'inspection-request'],
  ['inspection-request', 'inspection-request'],
  ['inspection-completed', 'inspection-completed'],
  ['lift-request', 'lift-request'],
  ['lift-completed', 'lift-completed'],
  ['return-request', 'return-request'],
  ['returned', 'return-completed'],
  ['return-completed', 'return-completed'],
]);

const CORRECTIONS = new Map([
  ['zero-error', 'zero-error'],
  ['zero', 'zero-error'],
  ['zero-correction', 'zero-error'],
  ['end-position', 'end-position'],
  ['end-position-found', 'end-position'],
  ['new-end-position', 'end-position'],
  ['datum-error', 'datum-error'],
  ['datum-correction', 'datum-error'],
]);

const REQUESTS = new Set([
  'handoff-request', 'closure-request', 'reopen-request', 'lift-request',
  'return-request', 'inspection-request',
]);
const COMPLETIONS = new Set([
  'handoff-completed', 'closure-completed', 'reopen-completed', 'lift-completed',
  'return-completed', 'inspection-completed',
]);

export const PHASES = ['warming', 'steady', 'cooling'];
export const PHYSICAL = new Set(['closure-completed', 'reopen-completed', 'lift-completed',
  'return-completed', 'handoff-completed']);

export function fail(message) {
  throw new Error('现场资料无效：' + message);
}

function object(value, where) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(where + ' 需要对象');
  return value;
}
function string(value, where) {
  if (typeof value !== 'string' || !value) fail(where + ' 需要非空字符串');
  return value;
}
function finite(value, where) {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(where + ' 需要有限数字');
  return value;
}
function pair(value, where) {
  if (!Array.isArray(value) || value.length !== 2) fail(where + ' 需要两个数字');
  const lo = finite(value[0], where + '[0]');
  const hi = finite(value[1], where + '[1]');
  if (lo > hi) fail(where + ' 下界大于上界');
  return [lo, hi];
}
function list(value, where) {
  if (!Array.isArray(value)) fail(where + ' 需要数组');
  return value.map((entry, index) => object(entry, `${where}[${index}]`));
}
function optString(value, where) {
  return value === undefined ? undefined : string(value, where);
}

export function keyOf(joint, epoch) {
  return joint + '@' + epoch;
}

function mountEntry(entry, index) {
  return {
    id: string(entry.id, `mounts[${index}].id`),
    epoch: string(entry.epoch, `mounts[${index}].epoch`),
    travel: pair(entry.travel, `mounts[${index}].travel`),
  };
}

function gaugeEntry(entry, index) {
  const unit = string(entry.unit, `gauges[${index}].unit`);
  if (unit !== 'old' && unit !== 'new') fail(`gauges[${index}].unit 只能是 old/new`);
  const phase = entry.phase === undefined ? null : string(entry.phase, `gauges[${index}].phase`);
  if (phase !== null && !PHASES.includes(phase)) fail(`gauges[${index}].phase 无法识别`);
  const base = {
    id: string(entry.id, `gauges[${index}].id`),
    unit,
    joint: string(entry.joint, `gauges[${index}].joint`),
    epoch: string(entry.epoch, `gauges[${index}].epoch`),
    phase,
    at: entry.at === undefined ? undefined : finite(entry.at, `gauges[${index}].at`),
    gap: entry.gap === true,
  };
  if (unit === 'new') {
    return {
      ...base,
      pipe: finite(entry.pipe, `gauges[${index}].pipe`),
      offset: finite(entry.offset, `gauges[${index}].offset`),
      datum: entry.datum === undefined ? undefined : finite(entry.datum, `gauges[${index}].datum`),
    };
  }
  return {
    ...base,
    shell: finite(entry.shell, `gauges[${index}].shell`),
    delta: finite(entry.delta, `gauges[${index}].delta`),
    zeroSpan: pair(entry.zeroSpan, `gauges[${index}].zeroSpan`),
  };
}

function thermalEntry(entry, index) {
  const phases = entry.phases;
  if (!Array.isArray(phases) || !phases.length) fail(`thermal[${index}].phases 需要数组`);
  for (const phase of phases) {
    if (!PHASES.includes(phase)) fail(`thermal[${index}].phases 含无法识别的阶段`);
  }
  const limit = entry.limit ?? entry.maxCombined ?? entry.travel;
  return {
    joint: string(entry.joint, `thermal[${index}].joint`),
    epoch: string(entry.epoch, `thermal[${index}].epoch`),
    minimumPipe: finite(entry.minimumPipe, `thermal[${index}].minimumPipe`),
    phases: [...new Set(phases)],
    limit: limit === undefined ? undefined : pair(limit, `thermal[${index}].limit`),
  };
}

function calibrationEntry(entry, index) {
  return {
    joint: string(entry.joint, `calibration[${index}].joint`),
    epoch: string(entry.epoch, `calibration[${index}].epoch`),
    source: string(entry.source, `calibration[${index}].source`),
    shell: pair(entry.shell, `calibration[${index}].shell`),
    pipe: pair(entry.pipe, `calibration[${index}].pipe`),
  };
}

function handoffEntry(entry, index) {
  const raw = string(entry.kind, `handoff[${index}].kind`);
  const kind = KINDS.get(raw);
  if (!kind) fail(`handoff[${index}].kind 无法识别`);
  if (!REQUESTS.has(kind) && !COMPLETIONS.has(kind)) fail(`handoff[${index}].kind 不属于申请或完成`);
  const cap = string(entry.cap, `handoff[${index}].cap`);
  const base = {
    id: string(entry.id, `handoff[${index}].id`),
    kind,
    cap,
    at: entry.at === undefined ? undefined : finite(entry.at, `handoff[${index}].at`),
    crew: optString(entry.crew, `handoff[${index}].crew`),
    requestId: optString(entry.requestId, `handoff[${index}].requestId`),
    joint: optString(entry.joint, `handoff[${index}].joint`),
    segment: optString(entry.segment, `handoff[${index}].segment`),
    result: optString(entry.result, `handoff[${index}].result`),
    note: optString(entry.note, `handoff[${index}].note`),
    source: optString(entry.source, `handoff[${index}].source`),
  };
  return base;
}

export function normalize(raw) {
  object(raw, '根资料');
  const mounts = list(raw.mounts, 'mounts').map(mountEntry);
  const gauges = list(raw.gauges, 'gauges').map(gaugeEntry);
  const thermal = list(raw.thermal, 'thermal').map(thermalEntry);
  const calibration = list(raw.calibration ?? [], 'calibration').map(calibrationEntry);
  const caps = list(raw.caps, 'caps').map((entry, index) => ({
    id: string(entry.id, `caps[${index}].id`),
    joints: (() => {
      if (!Array.isArray(entry.joints) || !entry.joints.length) fail(`caps[${index}].joints 需要数组`);
      return entry.joints.map((j, k) => string(j, `caps[${index}].joints[${k}]`));
    })(),
    segments: entry.segments === undefined ? undefined : (() => {
      if (!Array.isArray(entry.segments)) fail(`caps[${index}].segments 需要数组`);
      return entry.segments.map((s, k) => {
        if (typeof s === 'string') return { id: s, joints: null };
        object(s, `caps[${index}].segments[${k}]`);
        return {
          id: string(s.id, `caps[${index}].segments[${k}].id`),
          joints: s.joints === undefined ? null : (() => {
            if (!Array.isArray(s.joints)) fail(`caps[${index}].segments[${k}].joints 需要数组`);
            return s.joints.map((j, m) => string(j, `caps[${index}].segments[${k}].joints[${m}]`));
          })(),
        };
      });
    })(),
  }));
  const history = list(raw.handoff ?? [], 'handoff').map(handoffEntry);
  const field = list(raw.field ?? [], 'field').map(handoffEntry);
  for (const entry of [...history, ...field]) {
    if (!caps.some((cap) => cap.id === entry.cap)) fail(`${entry.id} 指向不存在的盖板 ${entry.cap}`);
  }
  const coupling = list(raw.coupling ?? [], 'coupling').map((entry, index) => ({
    a: string(entry.a, `coupling[${index}].a`),
    b: string(entry.b, `coupling[${index}].b`),
    note: optString(entry.note, `coupling[${index}].note`),
  }));
  const corrections = list(raw.corrections ?? [], 'corrections').map((entry, index) => {
    const kind = CORRECTIONS.get(string(entry.kind, `corrections[${index}].kind`));
    if (!kind) fail(`corrections[${index}].kind 无法识别`);
    return {
      id: string(entry.id, `corrections[${index}].id`),
      kind,
      joint: string(entry.joint, `corrections[${index}].joint`),
      epoch: string(entry.epoch, `corrections[${index}].epoch`),
      at: entry.at === undefined ? undefined : finite(entry.at, `corrections[${index}].at`),
      zeroSpan: entry.zeroSpan === undefined ? undefined : pair(entry.zeroSpan, `corrections[${index}].zeroSpan`),
      delta: entry.delta === undefined ? undefined : finite(entry.delta, `corrections[${index}].delta`),
      endPosition: entry.endPosition === undefined ? undefined : finite(entry.endPosition, `corrections[${index}].endPosition`),
      datum: entry.datum === undefined ? undefined : finite(entry.datum, `corrections[${index}].datum`),
      shift: entry.shift === undefined ? undefined : finite(entry.shift, `corrections[${index}].shift`),
    };
  });
  const events = [...history, ...field].sort((a, b) => {
    const ta = a.at ?? Infinity;
    const tb = b.at ?? Infinity;
    return ta === tb ? 0 : ta - tb;
  });
  const joints = [];
  for (const mount of mounts) {
    if (joints.some((j) => j.joint === mount.id && j.epoch === mount.epoch)) {
      fail(`mounts 中 ${mount.id}@${mount.epoch} 重复`);
    }
    joints.push({ joint: mount.id, epoch: mount.epoch, travel: mount.travel, key: keyOf(mount.id, mount.epoch) });
  }
  return { mounts, gauges, thermal, calibration, caps, history, field, events, coupling, corrections, joints };
}

export function findMount(model, joint, epoch) {
  return model.joints.find((entry) => entry.joint === joint && entry.epoch === epoch);
}
export function findThermal(model, joint, epoch) {
  return model.thermal.find((entry) => entry.joint === joint && entry.epoch === epoch);
}
export function findCalibration(model, joint, epoch) {
  return model.calibration.find((entry) => entry.joint === joint && entry.epoch === epoch);
}
