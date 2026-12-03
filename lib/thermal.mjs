// 热态证据：逐安装代次（epoch）建观察串，判断行程与热循环是否可证。
//
// 规则：
// 1) 同编号工件重装后，旧传感器零点与新基准绝不合成一个热循环：一条观察串
//    只含同一 epoch、同一类传感器；完整循环必须在一串内从升温走到冷却。
// 2) 旧传感器只报相对位移 delta 与壳温 shell：实际位移落在 delta + zeroSpan 的
//    不确定带内。壳温只有落在 calibration 的壳温交叠区间内才能折算管温；标定
//    只给出一个管温区间，只有该区间整体高于下限才算热态通过，否则保留未知。
// 3) 升温段漏中间点：若该阶段两端读数都在且单调，缺的点不会越出端点包络，
//    可判“已证但观察不全”（bounded-incomplete），仍能证实独立接头；只要任一
//    必测阶段只有单点读数或非单调，就不给包络，不凭猜测证实。
// 4) 更正后的旧零点/新基准若使包络越出允许行程、或端位与行程不一致，该依据失效。
//
// 分串：同一 epoch 内按传感器类别分串；旧传感器回到近零点视为一次新观察串。

import { findCalibration, findMount, findThermal, keyOf } from './model.mjs';

const EPS = 1e-9;
const DEFAULT_MAX_STEP = 6;

const round = (v) => Math.round(v * 1e6) / 1e6;
const within = (v, band) => v >= band[0] - EPS && v <= band[1] + EPS;
// 升温/稳态应不降，冷却应不升；允许 tolerance 的回差。
const rising = (vs, tol) => vs.every((v, i) => i === 0 || v >= vs[i - 1] - tol);
const falling = (vs, tol) => vs.every((v, i) => i === 0 || v <= vs[i - 1] + tol);

function correctionFor(model, joint, epoch, kind) {
  return model.corrections
    .filter((c) => c.joint === joint && c.epoch === epoch && c.kind === kind)
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0] ?? null;
}

// 读数在更正后的有效值。零点错误按零点范围或平移修正整串，不用单点覆盖。
function effectiveReading(gauge, corrections) {
  if (gauge.unit === 'old') {
    let zeroSpan = gauge.zeroSpan;
    let delta = gauge.delta;
    let shifted = false;
    if (corrections.zero?.zeroSpan) { zeroSpan = corrections.zero.zeroSpan; shifted = true; }
    if (corrections.zero?.shift !== undefined) { delta += corrections.zero.shift; shifted = true; }
    return { band: [delta + zeroSpan[0], delta + zeroSpan[1]], point: delta, shell: gauge.shell, shifted };
  }
  let offset = gauge.offset;
  let datum = gauge.datum ?? gauge.offset;
  let shifted = false;
  if (corrections.datum?.datum !== undefined) { datum = corrections.datum.datum; shifted = true; }
  if (corrections.datum?.shift !== undefined) { offset += corrections.datum.shift; datum += corrections.datum.shift; shifted = true; }
  return { band: [offset, offset], point: offset, pipe: gauge.pipe, datum, shifted };
}

// 旧传感器壳温 → 管温：壳温在标定交叠区间内时，管温仍只能取标定给出的整段，
// 不允许用壳温插值把区间收窄到下限以上。
export function shellToPipe(model, joint, epoch, shells) {
  const calibration = findCalibration(model, joint, epoch);
  if (!calibration) return { known: false, range: null, reason: '该代次没有壳温到管温的标定' };
  const [sh, ph] = [calibration.shell, calibration.pipe];
  const lo = Math.min(...shells);
  const hi = Math.max(...shells);
  if (!within(lo, sh) || !within(hi, sh)) {
    return { known: false, range: null, reason: '壳温越出标定交叠范围，管温保留未知', calibration: sh };
  }
  return { known: true, range: [ph[0], ph[1]], reason: '壳温命中标定交叠区间，管温取标定段' };
}

function thermalCheck(pipe, minimumPipe) {
  if (!pipe.known || !pipe.range) return { proven: false, unknown: true, range: null, reason: pipe.reason };
  const [lo, hi] = pipe.range;
  if (lo >= minimumPipe - EPS) return { proven: true, unknown: false, range: pipe.range, reason: '管温区间整体达到下限' };
  if (hi >= minimumPipe - EPS) return { proven: false, unknown: true, range: pipe.range, reason: '区间跨下限，可能达到但无法确认' };
  return { proven: false, unknown: false, range: pipe.range, reason: '低于下限' };
}

const sortRecords = (records) => [...records].sort((a, b) => ((a.at ?? Infinity) - (b.at ?? Infinity)));

function segmentRuns(records, maxStep, tolerance) {
  const runs = [];
  let current = null;
  for (const g of records) {
    if (!current) {
      current = [];
    } else {
      const prev = current.at(-1);
      const sameUnit = prev.unit === g.unit;
      const restart = g.unit === 'old' && g.zeroSpan &&
        g.delta <= Math.max(0, g.zeroSpan[0]) + tolerance && prev.delta - g.delta > maxStep;
      if (!sameUnit || restart) {
        runs.push(current);
        current = [];
      }
    }
    current.push(g);
  }
  if (current?.length) runs.push(current);
  return runs;
}

function runDetails(model, joint, epoch, run, mount, thermal, maxStep, tolerance, corrections, options) {
  const applying = options.ignoreCorrections ? { zero: null, datum: null, end: null } : corrections;
  const rows = run.map((g) => ({ g, reading: effectiveReading(g, applying) }));
  const required = thermal?.phases ?? [];
  // 未标注阶段的读数在必测阶段缺失时不能顶替观察，按漏点处理。
  const hasGapFlag = rows.some((r) => r.g.gap);
  const phaseOf = rows.filter((r) => r.g.phase).map((r) => r.g.phase);
  const declared = new Set(phaseOf);
  const missingPhases = required.filter((p) => !declared.has(p));

  const reasons = [];
  for (let i = 1; i < rows.length; i += 1) {
    const prev = rows[i - 1];
    const next = rows[i];
    if (Math.abs(next.reading.point - prev.reading.point) > maxStep) {
      reasons.push(`${prev.g.id}→${next.g.id} 跨度过大（${round(Math.abs(next.reading.point - prev.reading.point))}）`);
    }
    if (prev.g.gap) reasons.push(`${prev.g.id} 标记了漏读`);
    if (run[0].unit === 'new' && Math.abs(prev.reading.datum - next.reading.datum) > EPS) {
      reasons.push(`${prev.g.id}→${next.g.id} 定位基准变化`);
    }
  }
  const gapReasons = [...new Set(reasons)];
  const shiftedAny = rows.some((r) => r.reading.shifted);
  // 读数是否足够密：相邻两点的位移跨度不超过观察上限。
  const dense = rows.length >= 2 && rows.every((row, i) =>
    i === 0 || Math.abs(row.reading.point - rows[i - 1].reading.point) <= maxStep);

  // 每个必测阶段：至少两端读数且方向单调，才算该阶段的行程覆盖。
  const phaseCover = {};
  let allPhasesCovered = required.length > 0;
  for (const phase of required) {
    const inPhase = rows.filter((r) => r.g.phase === phase);
    const vals = inPhase.map((r) => r.reading.point);
    const direction = phase === 'cooling' ? falling(vals, tolerance) : rising(vals, tolerance);
    const covered = vals.length >= 2 && direction;
    phaseCover[phase] = {
      observed: inPhase.length > 0,
      readings: vals.length,
      monotone: vals.length > 0 && direction,
      covered,
      records: inPhase.map((r) => r.g.id),
    };
    if (!covered) allPhasesCovered = false;
  }
  if (missingPhases.length) allPhasesCovered = false;

  const bands = rows.flatMap((r) => r.reading.band);
  const bound = bands.length ? [round(Math.min(...bands)), round(Math.max(...bands))] : null;
  const withinTravel = bound !== null && within(bound[0], mount.travel) && within(bound[1], mount.travel);
  const endPosition = applying.end?.endPosition;
  const endConsistent = endPosition === undefined ||
    (bound !== null && within(endPosition, bound) && within(endPosition, mount.travel));

  // 管温证据：新端直接用实测管温；旧端壳温须命中标定交叠区间。
  const thermalPhase = {};
  for (const phase of required) {
    const inPhase = rows.filter((r) => r.g.phase === phase);
    const pipe = run[0].unit === 'new'
      ? (inPhase.length
        ? { known: true, range: [Math.min(...inPhase.map((r) => r.reading.pipe)), Math.max(...inPhase.map((r) => r.reading.pipe))], reason: '新端实测管温' }
        : { known: false, range: null, reason: '该阶段无读数' })
      : (inPhase.length
        ? shellToPipe(model, joint, epoch, inPhase.map((r) => r.reading.shell))
        : { known: false, range: null, reason: '该阶段无读数' });
    thermalPhase[phase] = {
      observed: inPhase.length > 0,
      source: run[0].unit === 'new' ? 'pipe' : 'shell',
      ...thermalCheck(pipe, thermal?.minimumPipe ?? 0),
    };
  }
  const thermalProven = required.every((p) => thermalPhase[p]?.observed && thermalPhase[p]?.proven);
  const thermalObserved = required.every((p) => thermalPhase[p]?.observed);

  const complete = !hasGapFlag && dense && required.length > 0 && allPhasesCovered &&
    required.every((p) => declared.has(p));
  const provable = allPhasesCovered && withinTravel && endConsistent && thermalProven;
  const cycleComplete = provable && complete;

  return {
    records: rows.map((r) => r.g.id),
    from: run[0].at ?? null,
    to: run.at(-1).at ?? null,
    phasesObserved: [...declared],
    missingPhases,
    gaps: !complete,
    gapReasons: hasGapFlag ? [...new Set([...gapReasons, '有漏读标记'])] : gapReasons,
    phaseCover,
    bound,
    withinTravel,
    endConsistent,
    shifted: shiftedAny,
    thermalObserved,
    thermalProven,
    thermal: thermalPhase,
    provable,
    cycleComplete,
    grade: cycleComplete ? 'measured' : provable ? 'bounded-incomplete' : 'unprovable',
  };
}

function makeSessions(model, joint, epoch, options = {}) {
  const mount = findMount(model, joint, epoch);
  const thermal = findThermal(model, joint, epoch);
  if (!mount) return null;
  const maxStep = options.maxStep ?? thermal?.maxStep ?? DEFAULT_MAX_STEP;
  const tolerance = options.tolerance ?? thermal?.tolerance ?? 0.5;
  const corrections = {
    zero: correctionFor(model, joint, epoch, 'zero-error'),
    datum: correctionFor(model, joint, epoch, 'datum-error'),
    end: correctionFor(model, joint, epoch, 'end-position'),
  };
  const records = sortRecords(model.gauges.filter((g) => g.joint === joint && g.epoch === epoch));
  const sessions = [];
  for (const run of segmentRuns(records, maxStep, tolerance)) {
    sessions.push({
      id: `${keyOf(joint, epoch)}:${run[0].unit}:${sessions.length + 1}`,
      joint,
      epoch,
      unit: run[0].unit,
      ...runDetails(model, joint, epoch, run, mount, thermal, maxStep, tolerance, corrections, options),
    });
  }
  return { mount, thermal, sessions, corrections };
}

function chooseBest(sessions) {
  const rank = (s) => (s.cycleComplete ? 8 : 0) + (s.provable ? 4 : 0) + (s.bound ? 1 : 0);
  return [...sessions].sort((a, b) => rank(b) - rank(a))[0] ?? null;
}

function mergePhases(sessions) {
  const phases = {};
  for (const session of sessions) {
    for (const [phase, evidence] of Object.entries(session.thermal)) {
      const target = (phases[phase] ??= { observed: false, proven: false, unknown: false });
      target.observed ||= evidence.observed;
      target.proven ||= evidence.observed && evidence.proven;
      target.unknown ||= evidence.observed && evidence.unknown;
      if (evidence.range) {
        target.range = target.range
          ? [Math.min(target.range[0], evidence.range[0]), Math.max(target.range[1], evidence.range[1])]
          : evidence.range;
      }
      target.source ??= evidence.source;
    }
  }
  return phases;
}

export function assessJoint(model, joint, epoch, options = {}) {
  const made = makeSessions(model, joint, epoch, options);
  if (!made) {
    return {
      joint, epoch, key: keyOf(joint, epoch), error: '没有该安装代次的行程资料',
      sessions: [], requiredPhases: [], travel: null, minimumPipe: null,
      provable: false, cycleComplete: false, boundedIncomplete: false, phases: {}, best: null,
      corrections: [],
    };
  }
  const best = chooseBest(made.sessions);
  const correctionKeys = Object.values(made.corrections).filter(Boolean).map((c) => `${c.kind}:${c.id}`);
  return {
    joint,
    epoch,
    key: keyOf(joint, epoch),
    requiredPhases: made.thermal?.phases ?? [],
    minimumPipe: made.thermal?.minimumPipe ?? null,
    travel: made.mount.travel,
    sessions: made.sessions,
    corrections: correctionKeys,
    best: best?.id ?? null,
    provable: Boolean(best?.provable),
    cycleComplete: Boolean(best?.cycleComplete),
    boundedIncomplete: Boolean(best?.provable && !best?.cycleComplete),
    phases: mergePhases(made.sessions),
    error: null,
  };
}

export function assessAll(model, options = {}) {
  return model.joints.map((entry) => assessJoint(model, entry.joint, entry.epoch, options));
}

// 更正生效前的状态，用于“哪一块需要重新开启”的判断。
export function priorAssessment(model, joint, epoch) {
  return assessJoint(model, joint, epoch, { ignoreCorrections: true });
}
