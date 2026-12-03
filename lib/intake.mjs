// 维修班来件入账：只追加，不覆盖；申请与完成分离，完成必须来自实做来件。
// 收到一条来件时：
// - 若它描述的是现场实做结果（closure/lift/return/handoff/inspection 的完成），
//   追加到 handoff/field，并保留与对应申请的配对线索。
// - 若它只是申请，只追加申请，不生成任何“已完成”。
// 重复 id 直接拒绝，避免同一编号重装被当作两条独立结果。

const KINDS = new Set([
  'closure-request', 'closure-completed',
  'lift-request', 'lift-completed',
  'return-request', 'return-completed',
  'handoff-request', 'handoff-completed', 'handed-to-road',
  'reopen-request', 'reopen-completed',
  'inspection-request', 'inspection-completed',
]);

const ALIASES = new Map([
  ['closure', 'closure-completed'],
  ['lift', 'lift-completed'],
  ['return', 'return-completed'],
  ['handoff', 'handoff-completed'],
  ['reopen', 'reopen-completed'],
  ['inspection', 'inspection-completed'],
]);

function collectionOf(kind) {
  return kind === 'handoff-request' || kind === 'handoff-completed' || kind === 'handed-to-road'
    ? 'handoff'
    : 'field';
}

export function deliver(input, wire) {
  if (!wire || typeof wire !== 'object' || Array.isArray(wire)) {
    return { accepted: false, reason: '来件需要对象' };
  }
  const payload = wire.payload && typeof wire.payload === 'object' ? wire.payload : wire;
  const kind = ALIASES.get(payload.kind) ?? payload.kind;
  if (!KINDS.has(kind)) return { accepted: false, reason: '来件事项无法识别' };
  const cap = payload.cap;
  if (typeof cap !== 'string' || !cap) return { accepted: false, reason: '来件缺少盖板编号' };
  if (!input.caps.some((entry) => entry.id === cap)) return { accepted: false, reason: '盖板编号不存在' };
  for (const name of ['handoff', 'field']) {
    if ((input[name] ?? []).some((entry) => entry.id === wire.id)) {
      return { accepted: false, reason: '来件编号重复' };
    }
  }
  const entry = {
    id: wire.id,
    kind,
    cap,
    at: typeof payload.at === 'number' && Number.isFinite(payload.at) ? payload.at : undefined,
    crew: typeof payload.crew === 'string' ? payload.crew : undefined,
    joint: typeof payload.joint === 'string' ? payload.joint : undefined,
    segment: typeof payload.segment === 'string' ? payload.segment : undefined,
    // 完成来件必须交代现场结果；没有写的照收但只记完成状态，不替现场编结果。
    source: typeof payload.source === 'string' ? payload.source : undefined,
    result: typeof payload.result === 'string' ? payload.result : undefined,
    requestId: typeof payload.requestId === 'string' ? payload.requestId : undefined,
  };
  if (kind.endsWith('-completed') && typeof payload.result !== 'string') {
    // 实做结果缺描述时照收，但标明只有“完成”这一事实，不给结果类型。
    entry.resultNote = '来件未写现场结果，只记完成状态';
  }
  const target = collectionOf(kind);
  (input[target] ??= []).push(entry);
  return { accepted: true, collection: target, entry };}
