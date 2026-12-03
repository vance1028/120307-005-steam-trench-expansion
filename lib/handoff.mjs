// 盖板分段移交台账：申请与完成分开记账，分段可分别接收。
// 约束：
// 1) 同一共享盖板下仍有待检查接口时，任何施工队都不能只看已通过的一项就锁盖。
// 2) 已移交路面队的盖板保留移交当时的查验依据；之后发现新端位或旧零点有误，
//    只把受影响盖板标为需重新开启，相邻未受影响分段可继续铺装。
// 3) 吊开、返交都记录实际现场结果，申请与完成各是一条，不合并。

import { keyOf } from './model.mjs';

const isRequest = (kind) => kind.endsWith('-request');
const family = (kind) => kind.replace(/-request$|-completed$/, '');
const PHYSICAL_KINDS = new Map([
  ['closure-completed', 'closed'],
  ['reopen-completed', 'reopened'],
  ['handoff-completed', 'handed'],
  ['lift-completed', 'lifted'],
  ['return-completed', 'returned'],
]);

function latestEpoch(model, joint) {
  // mounts 顺序即安装代次先后，最后一个为该编号当前代次。
  const entries = model.joints.filter((entry) => entry.joint === joint);
  return entries.at(-1) ?? null;
}

function orderedEvents(model) {
  // 没有 at 的来件视为最早或与录入顺序一致；at 明确时按 at。
  return [...model.events]
    .map((event, index) => ({ event, index }))
    .sort((a, b) => ((a.event.at ?? -Infinity) - (b.event.at ?? -Infinity)) || (a.index - b.index))
    .map(({ event }) => event);
}

// 申请 ↔ 完成：同盖板、同事项族、时间先后不颠倒；显式 requestId 优先。
// 每条完成最多对一条申请，申请也可以没有完成（保持待办）。
function pairEvents(events) {
  const requests = events.filter((event) => isRequest(event.kind));
  const completions = events.filter((event) => !isRequest(event.kind));
  const map = new Map();
  for (const completion of completions) {
    const explicit = completion.requestId && requests.find((request) => request.id === completion.requestId);
    const candidates = requests.filter((request) => !map.has(request.id) &&
      family(request.kind) === family(completion.kind) &&
      (request.at === undefined || completion.at === undefined || request.at <= completion.at));
    const chosen = explicit || candidates.at(-1);
    if (chosen) map.set(completion.id, chosen.id);
  }
  return { map, requests, completions };
}

function jointState(model, assessments, joint, epoch) {
  const assessment = assessments.find((entry) => entry.key === keyOf(joint, epoch)) ?? null;
  // 完整热循环为 verified；漏点但包络可证为 bounded-proven（可证实独立接头，观察不全）。
  const status = assessment?.cycleComplete ? 'verified'
    : assessment?.provable ? 'bounded-proven' : 'unverified';
  return {
    joint,
    epoch,
    latest: latestEpoch(model, joint)?.epoch === epoch,
    status,
    provable: Boolean(assessment?.provable),
    cycleComplete: Boolean(assessment?.cycleComplete),
    bounded: Boolean(assessment?.provable && !assessment?.cycleComplete),
    phases: assessment?.phases ?? {},
    basisRecords: assessment?.sessions.flatMap((session) => session.records) ?? [],
    assessment,
  };
}

const stateAllowsHandoff = (state) => state.status === 'verified' || state.status === 'bounded-proven';

function physicalOf(events) {
  // 按时间顺序取最后一次实物动作。
  const actions = events.filter((event) => PHYSICAL_KINDS.has(event.kind));
  if (!actions.length) return 'open';
  return PHYSICAL_KINDS.get(actions.at(-1).kind);
}

function handoffBasis(events, capId) {
  // 以移交完成当时最近的带证明来源的完成为依据，保留不删；之后的开盖不抹掉它。
  // 分段移交时按段记录，未受影响分段可继续铺装。
  const capEvents = events.filter((event) => event.cap === capId);
  const handoff = capEvents.filter((event) => event.kind === 'handoff-completed').at(-1);
  if (!handoff) return null;
  const atOrBefore = (event) => event.at === undefined || handoff.at === undefined || event.at <= handoff.at;
  const prior = capEvents.filter((event) => !isRequest(event.kind) && event.id !== handoff.id && atOrBefore(event));
  // 移交单可引用设备读数或一条查验完成单；设备读数不在来件里，就从两者中取最后一个带 source 的。
  const referenced = handoff.source ? prior.find((event) => event.id === handoff.source && event.source) : null;
  const proof = referenced ?? prior.filter((event) => event.source).at(-1) ?? null;
  return {
    eventId: proof?.id ?? handoff.id,
    at: proof?.at ?? null,
    handedAt: handoff.at ?? null,
    segment: handoff.segment ?? null,
    source: proof?.source ?? handoff.source ?? null,
    readout: proof?.source ?? null,
    retained: true,
    invalidated: false,
  };
}

export function buildLedger(model, assessments) {
  const events = orderedEvents(model);
  const ledger = [];
  for (const cap of model.caps) {
    const capEvents = events.filter((event) => event.cap === cap.id);
    const { map: pairing, requests, completions } = pairEvents(capEvents);
    const physical = physicalOf(capEvents);

    const resolved = resolveJoints(model, cap);
    const states = resolved.map(({ joint, epoch }) => jointState(model, assessments, joint, epoch));

    const pendingInspectionJoints = [...new Set(requests
      .filter((request) => {
        const paired = [...pairing.values()].includes(request.id);
        return request.kind === 'inspection-request' && !paired;
      })
      .map((request) => request.joint)
      .filter(Boolean))];

    const reopenRequired = [];
    for (const correction of model.corrections) {
      if (!cap.joints.includes(correction.joint)) continue;
      const state = states.find((item) => item.joint === correction.joint);
      if (state && state.status !== 'verified') {
        reopenRequired.push({
          id: correction.id,
          kind: correction.kind,
          joint: correction.joint,
          epoch: correction.epoch,
          reason: state.assessment?.sessions.some((session) => session.shifted)
            ? '更正改变零点或基准，原查验依据不再成立'
            : '更正后端位与已移交依据不一致',
        });
      }
    }

    const coupling = [];
    for (const pair of model.coupling) {
      for (const joint of cap.joints) {
        if (joint !== pair.a && joint !== pair.b) continue;
        const other = joint === pair.a ? pair.b : pair.a;
        const state = states.find((item) => item.joint === joint);
        const otherMount = latestEpoch(model, other);
        const otherState = otherMount
          ? assessments.find((entry) => entry.key === keyOf(other, otherMount.epoch))
          : null;
        const otherCap = model.caps.find((entry) => entry.id !== cap.id && entry.joints.includes(other));
        const coveredSides = [state?.cycleComplete, otherState?.cycleComplete].filter(Boolean).length;
        if (otherState && coveredSides < 2) {
          const item = {
            pair: [pair.a, pair.b],
            joint,
            other,
            keepOpen: [cap.id, otherCap?.id].filter(Boolean),
            reason: '约束联动而读数只覆盖一边',
            coveredSides,
          };
          if (!coupling.some((entry) => entry.keepOpen.join() === item.keepOpen.join() && entry.joint === joint)) {
            coupling.push(item);
          }
        }
      }
    }

    const segments = buildSegments(cap, states, requests, new Set(pairing.values()));
    // 后续更正涉及的分段一律不能接收，必须重新开启后另行查验。
    for (const segment of segments) {
      if (reopenRequired.some((item) => segment.joints.includes(item.joint))) {
        segment.handoffEligible = false;
        segment.status = 'reopen-required';
        segment.reopenRequired = reopenRequired
          .filter((item) => segment.joints.includes(item.joint))
          .map((item) => item.id);
      }
    }
    const reasons = [];
    if (pendingInspectionJoints.length) {
      reasons.push('共享盖板下仍有待检查接口：' + pendingInspectionJoints.join('、'));
    }
    const unverified = states.filter((state) => state.status === 'unverified').map((state) => state.joint);
    if (unverified.length) reasons.push('接口尚未完成可证热循环：' + unverified.join('、'));
    const incomplete = states.filter((state) => state.status === 'bounded-proven').map((state) => state.joint);
    if (cap.joints.length > 1 && states.some(stateAllowsHandoff) && unverified.length) {
      reasons.push('共享盖板不能只看已通过的一项');
    }
    if (incomplete.length) reasons.push('接口观察不全，只能证实独立段：' + incomplete.join('、'));
    for (const item of coupling) {
      reasons.push('约束联动读数只覆盖一边：' + item.pair.join('-'));
    }
    for (const item of reopenRequired) reasons.push('后续更正需重新开启：' + item.id);
    if (physical === 'handed') reasons.push('盖板已移交路面队');
    const unique = [...new Set(reasons)];
    const basis = handoffBasis(events, cap.id);
    ledger.push({
      id: cap.id,
      joints: cap.joints,
      shared: cap.joints.length > 1 || (cap.segments?.length ?? 0) > 1,
      segments,
      entries: capEvents.map((event) => ({
        id: event.id,
        kind: event.kind,
        state: isRequest(event.kind) ? 'request' : 'completed',
        at: event.at ?? null,
        crew: event.crew ?? null,
        joint: event.joint ?? null,
        segment: event.segment ?? null,
        source: event.source ?? null,
        result: event.result ?? null,
        pairedWith: isRequest(event.kind)
          ? ([...pairing.entries()].find(([, requestId]) => requestId === event.id)?.[0] ?? null)
          : (pairing.get(event.id) ?? null),
      })),
      requests: requests.map((event) => ({ id: event.id, kind: event.kind, at: event.at ?? null, joint: event.joint ?? null, segment: event.segment ?? null, crew: event.crew ?? null })),
      completions: completions.map((event) => ({ id: event.id, kind: event.kind, at: event.at ?? null, joint: event.joint ?? null, segment: event.segment ?? null, crew: event.crew ?? null, source: event.source ?? null, result: event.result ?? null, pairedRequestId: pairing.get(event.id) ?? null })),
      pendingRequests: requests.filter((request) => ![...pairing.values()].includes(request.id)).map((request) => request.id),
      physical,
      jointStates: states.map(({ assessment, ...rest }) => rest),
      pendingInspectionJoints,
      reopenRequired,
      coupling,
      maintenanceHold: [...new Set(coupling.flatMap((item) => item.keepOpen))],
      lockAllowed: unique.length === 0,
      closureBlockedReasons: unique,
      basis,
      handedAt: basis?.handedAt ?? null,
      // 一份完整移交即使发生在分段，也应作为该段的依据；未分段的照旧。
      basisSegments: basis?.segment ? [basis.segment] : (cap.segments?.map((s) => s.id) ?? [cap.id + ':all']),
    });
  }

  // 更正影响集合：受影响接口所在盖板需要重新开启；其余分段可继续铺装。
  const affectedJoints = new Set(ledger.filter((entry) => entry.reopenRequired.length)
    .flatMap((entry) => entry.reopenRequired.map((item) => item.joint)));
  for (const entry of ledger) {
    entry.reopen = entry.reopenRequired.length > 0;
    entry.reopenSegments = entry.reopen
      ? entry.segments.filter((segment) => segment.joints.some((joint) => affectedJoints.has(joint))).map((segment) => segment.id)
      : [];
    entry.continueSegments = entry.segments
      .filter((segment) => !segment.joints.some((joint) => affectedJoints.has(joint)))
      .map((segment) => segment.id);
    entry.continuePaving = !entry.reopen && entry.continueSegments.length > 0 &&
      entry.joints.every((joint) => !affectedJoints.has(joint));
    entry.partialContinue = entry.reopen && entry.continueSegments.length > 0;
    entry.segmentSplit = entry.reopen && entry.reopenSegments.length > 0 && entry.continueSegments.length > 0;
    // 原查验依据是否已被后续更正动摇：保留记录，但标出哪一块需要重新开启。
    if (entry.basis) {
      entry.basis.invalidated = entry.reopenSegments.length > 0 &&
        (entry.basis.segment === null || entry.reopenSegments.includes(entry.basis.segment));
    }
  }
  return ledger;
}

function resolveJoints(model, cap) {
  const ids = new Set(cap.joints);
  for (const segment of cap.segments ?? []) {
    for (const joint of segment.joints ?? []) ids.add(joint);
  }
  const out = [];
  for (const joint of ids) {
    const mount = latestEpoch(model, joint);
    if (mount) out.push({ joint, epoch: mount.epoch, travel: mount.travel });
  }
  return out;
}

function buildSegments(cap, states, requests, pairedRequestIds) {
  const isPendingInspection = (request) => request.kind === 'inspection-request' && !pairedRequestIds.has(request.id);
  const statusOf = (segmentStates, pending) => {
    if (!segmentStates.length) return 'pending';
    if (pending.length) return 'inspection-pending';
    if (segmentStates.every((state) => state.status === 'verified')) return 'verified';
    if (segmentStates.every(stateAllowsHandoff)) return 'bounded-proven';
    return 'pending';
  };
  if (!cap.segments) {
    const pending = requests.filter((request) => isPendingInspection(request) &&
      (!request.joint || cap.joints.includes(request.joint)));
    const status = statusOf(states, pending);
    return [{
      id: cap.id + ':all',
      joints: cap.joints,
      status,
      pendingInspections: pending.map((request) => request.id),
      handoffEligible: status === 'verified' || status === 'bounded-proven',
    }];
  }
  return cap.segments.map((segment) => {
    const joints = segment.joints ?? cap.joints;
    const segmentStates = states.filter((state) => joints.includes(state.joint));
    const pending = requests.filter((request) => isPendingInspection(request) &&
      (!request.joint || joints.includes(request.joint)) &&
      (!request.segment || request.segment === segment.id));
    const status = statusOf(segmentStates, pending);
    return {
      id: segment.id,
      joints,
      status,
      pendingInspections: pending.map((request) => request.id),
      handoffEligible: status === 'verified' || status === 'bounded-proven',
    };
  });
}

// 施工队申请接收时：只能拿已通过且无待检查接口的分段；其余保持可开。
export function abilityToLock(ledger, capId, options = {}) {
  const entry = ledger.find((item) => item.id === capId);
  if (!entry) return { allowed: false, reasons: ['没有该盖板'], segmentsAllowed: [], segmentsHeld: [] };
  const reasons = [...entry.closureBlockedReasons];
  // 若指定只接收某分段，按该段判定；否则按整块盖板。
  const scope = options.segment
    ? entry.segments.filter((segment) => segment.id === options.segment)
    : entry.segments;
  if (options.segment && !scope.length) {
    return { allowed: false, reasons: ['没有该分段'], segmentsAllowed: [], segmentsHeld: [], maintenanceHold: entry.maintenanceHold };
  }
  const allowed = scope.filter((segment) => segment.handoffEligible).map((segment) => segment.id);
  const held = scope.filter((segment) => !segment.handoffEligible).map((segment) => segment.id);
  const scopedReasons = options.segment ? reasons.filter((reason) => !reason.includes('：' + [...entry.joints].join('、'))) : reasons;
  if (!allowed.length) scopedReasons.push('没有可接收的分段');
  if (options.crew) {
    // 共享盖板下有待检查接口时，别的施工队不能凭已通过的一项锁整块盖板。
    for (const segment of scope) {
      if (!segment.handoffEligible && allowed.length) {
        scopedReasons.push(`施工队 ${options.crew} 不能接收分段 ${segment.id}，该分段仍待检查`);
      }
    }
    // 共享盖板仍有另一段未通过时，不允许整块锁盖。
    if (!options.segment && allowed.length < entry.segments.length) {
      scopedReasons.push('共享盖板仍有未通过分段，不能整块锁盖');
    }
  }
  const unique = [...new Set(scopedReasons)];
  return {
    allowed: unique.length === 0,
    reasons: unique,
    segmentsAllowed: allowed,
    segmentsHeld: held,
    wholeCapLock: options.segment ? false : unique.length === 0 && allowed.length === entry.segments.length,
    maintenanceHold: entry.maintenanceHold,
  };
}

export function auditSnapshot(ledger) {
  return ledger.map((entry) => ({
    cap: entry.id,
    physical: entry.physical,
    lockAllowed: entry.lockAllowed,
    pendingRequests: entry.pendingRequests,
    basis: entry.basis,
    basisSegments: entry.basisSegments,
    reopen: entry.reopen,
    reopenSegments: entry.reopenSegments,
    continueSegments: entry.continueSegments,
    continuePaving: entry.continuePaving,
    segments: entry.segments.map((segment) => ({ id: segment.id, status: segment.status, handoffEligible: segment.handoffEligible }))
  }));
}

// 下一次局部复铺计划：把需要重新开启的分段、可继续铺装的分段、被约束联动保持
// 可开的盖板一起列出，并保留每块已移交盖板当时的查验依据。
export function nextRepavingPlan(ledger) {
  return {
    reopen: ledger.filter((entry) => entry.reopen).map((entry) => ({
      cap: entry.id,
      segments: entry.reopenSegments,
      reasons: entry.reopenRequired.map((item) => ({ id: item.id, kind: item.kind, joint: item.joint, epoch: item.epoch, reason: item.reason })),
      basisRetained: entry.basis ? { ...entry.basis } : null,
    })),
    // 已移交且未受更正影响的盖板可继续铺装；未移交的不在此列。
    continue: ledger.filter((entry) => entry.continuePaving && entry.basis).map((entry) => ({
      cap: entry.id,
      segments: entry.continueSegments,
    })),
    continueWithinCap: ledger.filter((entry) => entry.partialContinue).map((entry) => ({
      cap: entry.id,
      segments: entry.continueSegments,
    })),
    maintenanceHold: ledger.filter((entry) => entry.maintenanceHold.length).map((entry) => ({
      cap: entry.id,
      caps: entry.maintenanceHold,
      coupling: entry.coupling,
    })),
    handed: ledger.filter((entry) => entry.basis).map((entry) => ({
      cap: entry.id,
      basis: entry.basis,
      basisSegments: entry.basisSegments,
      physical: entry.physical,
      reopen: entry.reopen,
      segments: entry.segments.map((segment) => ({ id: segment.id, status: segment.status })),
    })),
  };
}
