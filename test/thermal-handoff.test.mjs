import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalize } from '../lib/model.mjs';
import { assessJoint, assessAll } from '../lib/thermal.mjs';
import { buildLedger, abilityToLock, auditSnapshot } from '../lib/handoff.mjs';
import { deliver } from '../lib/intake.mjs';

const scenarioFile = fileURLToPath(new URL('../scenario.json', import.meta.url));
const program = fileURLToPath(new URL('../tools/local-site.mjs', import.meta.url));
const scenario = JSON.parse(await readFile(scenarioFile, 'utf8'));

const base = () => JSON.parse(JSON.stringify(scenario));
const ledgerOf = (raw) => {
  const model = normalize(raw);
  return { model, assessments: assessAll(model), ledger: buildLedger(model, assessAll(model)) };
};

function oldReadings(joint, epoch, values) {
  return values.map(([at, phase, shell, delta, zeroSpan], index) => ({
    id: `${joint}-${epoch}-o${index + 1}`, unit: 'old', joint, epoch, at, phase, shell, delta,
    zeroSpan: zeroSpan ?? [-1, 1],
  }));
}
function newReadings(joint, epoch, values) {
  return values.map(([at, phase, pipe, offset], index) => ({
    id: `${joint}-${epoch}-n${index + 1}`, unit: 'new', joint, epoch, at, phase, pipe, offset,
    datum: 0,
  }));
}

function tiny(extra = {}) {
  return {
    mounts: extra.mounts ?? [{ id: 'G1', epoch: 'a', travel: [-4, 7] },
      { id: 'G1', epoch: 'b', travel: [-4, 7] }],
    gauges: extra.gauges ?? [],
    caps: extra.caps ?? [{ id: 'K1', joints: ['G1'] }],
    handoff: extra.handoff ?? [],
    field: extra.field ?? [],
    coupling: extra.coupling ?? [],
    corrections: extra.corrections ?? [],
    thermal: extra.thermal ?? [],
    calibration: extra.calibration ?? [{ joint: 'G1', epoch: 'a', source: 'shell', shell: [30, 40], pipe: [60, 72] }],
  };
}

test('升温段漏中间点：其余段单调整齐时可给包络，但不算完整热循环', () => {
  const raw = tiny({
    gauges: oldReadings('G1', 'a', [
      [1, 'warming', 34, 0],
      [2, 'warming', 36, 5],
      [3, 'cooling', 37, 5],
      [4, 'cooling', 35, 0],
    ]),
    thermal: [{ joint: 'G1', epoch: 'a', minimumPipe: 60, phases: ['warming', 'cooling'], maxStep: 8 }],
  });
  const result = assessJoint(normalize(raw), 'G1', 'a');
  const best = result.sessions.find((session) => session.id === result.best);
  assert.equal(best.gaps, false);
  assert.equal(best.grade, 'measured');

  // 升温段整体只有一端读数：即使冷却段完整，段内包络也不成立。
  const shortWarming = raw.gauges.filter((gauge) => gauge.id !== 'G1-a-o2');
  const sparse = tiny({ ...raw, gauges: shortWarming });
  const sparseResult = assessJoint(normalize(sparse), 'G1', 'a');
  assert.equal(sparseResult.cycleComplete, false);
});

test('非单调的漏点不给包络，不能凭猜测证实', () => {
  const raw = tiny({
    gauges: oldReadings('G1', 'a', [[1, 'warming', 34, 3], [2, 'warming', 36, 6], [3, 'cooling', 37, 1]]),
    thermal: [{ joint: 'G1', epoch: 'a', minimumPipe: 60, phases: ['warming', 'cooling'], maxStep: 8 }],
  });
  const result = assessJoint(normalize(raw), 'G1', 'a');
  assert.equal(result.provable, false);
  assert.equal(result.cycleComplete, false);
});

test('旧传感器零点可独立更正：仍在行程内则依据成立，零点范围变宽越界才失效', () => {
  const raw = tiny({
    mounts: [{ id: 'G1', epoch: 'a', travel: [-4, 7] }],
    gauges: oldReadings('G1', 'a', [
      [1, 'warming', 34, 1], [2, 'warming', 36, 5], [3, 'cooling', 37, 5], [4, 'cooling', 35, 1],
    ]),
    thermal: [{ joint: 'G1', epoch: 'a', minimumPipe: 60, phases: ['warming', 'cooling'], maxStep: 8 }],
    corrections: [{ id: 'z1', kind: 'zero-error', joint: 'G1', epoch: 'a', zeroSpan: [-1, 2] }],
  });
  const result = assessJoint(normalize(raw), 'G1', 'a');
  assert.equal(result.provable, true, '更正后的零点范围仍落在行程内');

  const wide = tiny({ ...raw, corrections: [{ id: 'z2', kind: 'zero-error', joint: 'G1', epoch: 'a', zeroSpan: [-1, 4] }] });
  const wideResult = assessJoint(normalize(wide), 'G1', 'a');
  assert.equal(wideResult.provable, false, '更正后包络越出允许行程');
  const shaded = wideResult.sessions.find((session) => session.id === wideResult.best);
  assert.equal(shaded.shifted, true);
});

test('同编号工件重装：旧零点与新基准分属不同代次，绝不拼成一个完整循环', () => {
  const raw = tiny({
    gauges: [
      ...oldReadings('G1', 'a', [[1, 'warming', 34, 0], [2, 'warming', 36, 5]]),
      ...newReadings('G1', 'b', [[3, 'cooling', 70, 3], [4, 'cooling', 62, 1]]),
    ],
    thermal: [
      { joint: 'G1', epoch: 'a', minimumPipe: 60, phases: ['warming', 'cooling'], maxStep: 8 },
      { joint: 'G1', epoch: 'b', minimumPipe: 60, phases: ['warming', 'cooling'], maxStep: 8 },
    ],
  });
  const model = normalize(raw);
  const a = assessJoint(model, 'G1', 'a');
  const b = assessJoint(model, 'G1', 'b');
  for (const result of [a, b]) {
    assert.equal(result.cycleComplete, false);
    for (const session of result.sessions) {
      const units = new Set(session.records.map((id) => (id.includes('-o') ? 'old' : 'new')));
      assert.equal(units.size, 1, '一条观察串只含同一类传感器');
      const epochs = new Set(session.records.map((id) => id.split('-')[1]));
      assert.equal(epochs.size, 1, '一条观察串只含同一安装代次');
    }
  }
});

test('壳温越出标定交叠范围时，管温阶段保留未知而不是判通过', () => {
  const raw = tiny({
    mounts: [{ id: 'G1', epoch: 'a', travel: [-4, 7] }],
    gauges: oldReadings('G1', 'a', [[1, 'warming', 45, 0], [2, 'warming', 46, 5], [3, 'cooling', 45, 5], [4, 'cooling', 46, 0]]),
    thermal: [{ joint: 'G1', epoch: 'a', minimumPipe: 60, phases: ['warming', 'cooling'], maxStep: 8 }],
  });
  const result = assessJoint(normalize(raw), 'G1', 'a');
  assert.equal(result.provable, false);
  for (const phase of ['warming', 'cooling']) {
    assert.equal(result.phases[phase].observed, true);
    assert.equal(result.phases[phase].proven, false);
    assert.equal(result.phases[phase].unknown, true);
  }
});

test('盖板申请与完成分别记账，吊开与返交的现场结果各自保留', () => {
  const { ledger } = ledgerOf(base());
  const cap = ledger.find((entry) => entry.id === 'C2');
  assert.equal(cap.physical, 'returned');
  const liftRequest = cap.entries.find((entry) => entry.id === 'h5');
  const liftDone = cap.entries.find((entry) => entry.id === 'h6');
  const returnDone = cap.entries.find((entry) => entry.id === 'h8');
  assert.equal(liftRequest.state, 'request');
  assert.equal(liftDone.state, 'completed');
  assert.equal(liftDone.pairedWith, 'h5');
  assert.equal(liftDone.result, 'lifted');
  assert.equal(returnDone.result, 'returned');
  assert.notEqual(liftDone.id, liftRequest.id);
  assert.ok(cap.entries.some((entry) => entry.kind === 'lift-completed' && entry.at === 41));
  assert.ok(cap.entries.some((entry) => entry.kind === 'return-completed' && entry.at === 43));
});

test('共享盖板：一个分段已通过、另一个分段待检查时，不能只看通过的一项锁整块盖板', () => {
  const { ledger } = ledgerOf(base());
  const cap = ledger.find((entry) => entry.id === 'C1');
  const s1 = cap.segments.find((segment) => segment.id === 'C1-S1');
  const s2 = cap.segments.find((segment) => segment.id === 'C1-S2');
  // J1 有未完成的检查申请，C1-S1 保持待检查；J2 漏了升温中间点但包络可证，
  // 只能作为独立分段证实，不能据此锁整块共享盖板。
  assert.equal(s1.status, 'inspection-pending');
  assert.equal(s2.status, 'bounded-proven');
  assert.equal(s2.handoffEligible, true);
  const verdict = abilityToLock(ledger, 'C1', { crew: 'road' });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.wholeCapLock, false);
  assert.deepEqual(verdict.segmentsAllowed, ['C1-S2']);
  assert.deepEqual(verdict.segmentsHeld, ['C1-S1']);
  const noVerified = abilityToLock(ledger, 'C1');
  assert.equal(noVerified.allowed, false);

  // 对照：C2 的 C2-S4 已通过，可单独接收；C2-S3 需重新开启，另一施工队不能拿 S4 锁整块盖板。
  const c2 = abilityToLock(ledger, 'C2', { crew: 'road' });
  assert.deepEqual(c2.segmentsAllowed, ['C2-S4']);
  assert.deepEqual(c2.segmentsHeld, ['C2-S3']);
  assert.equal(c2.wholeCapLock, false);
});

test('相邻段约束联动、读数只覆盖一边：维护班保持可开盖范围', () => {
  const { ledger } = ledgerOf(base());
  const cap = ledger.find((entry) => entry.id === 'C2');
  assert.ok(cap.coupling.length > 0);
  assert.ok(cap.maintenanceHold.includes('C2'));
  const verdict = abilityToLock(ledger, 'C2');
  assert.deepEqual(verdict.maintenanceHold, ['C2']);
  assert.ok(verdict.reasons.some((reason) => reason.includes('J3-J5')));
});

test('已移交盖板保留原查验依据；更正只重开受影响分段，邻段继续铺装', () => {
  const { ledger, assessments } = ledgerOf(base());
  const cap = ledger.find((entry) => entry.id === 'C2');
  assert.equal(cap.basis.retained, true);
  assert.equal(cap.basis.source, 'oldJ3-1');
  assert.equal(cap.basis.eventId, 'f1');
  assert.equal(cap.reopen, true);
  assert.deepEqual(cap.reopenSegments, ['C2-S3']);
  assert.deepEqual(cap.continueSegments, ['C2-S4']);
  const j3 = assessments.find((entry) => entry.key === 'J3@a');
  assert.equal(j3.provable, false, '更正后 J3 端位/包络不再成立');
  const j5 = assessments.find((entry) => entry.key === 'J5@a');
  assert.equal(j5.cycleComplete, true, '相邻 J5 不受影响');
  const snapshot = auditSnapshot(ledger);
  const c2 = snapshot.find((entry) => entry.cap === 'C2');
  assert.equal(c2.reopen, true);
  assert.deepEqual(c2.continueSegments, ['C2-S4']);
});

test('来件入账只追加：申请不会自动生成完成，重复编号拒绝', () => {
  const raw = base();
  const before = raw.field.length;
  const accepted = deliver(raw, {
    id: 'intake-1',
    payload: { kind: 'lift-request', cap: 'C1', at: 30, crew: 'repair' },
  });
  assert.equal(accepted.accepted, true);
  assert.equal(raw.field.length, before + 1);
  assert.equal(raw.field.at(-1).kind, 'lift-request');
  assert.ok(!raw.field.some((entry) => entry.id === 'intake-1' && entry.kind === 'lift-completed'));
  const duplicate = deliver(raw, { id: 'intake-1', payload: { kind: 'lift-completed', cap: 'C1', at: 31 } });
  assert.equal(duplicate.accepted, false);
  const { ledger } = ledgerOf(raw);
  const cap = ledger.find((entry) => entry.id === 'C1');
  assert.ok(cap.pendingRequests.includes('intake-1'));
});

test('终端读流、回执与台账：重复游标不推进，回执不改变移交状态', { timeout: 8000 }, async (t) => {
  const child = spawn(process.execPath, [program, scenarioFile], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  t.after(async () => {
    child.kill();
    await exit;
  });
  const first = await Promise.race([once(output, 'line'), exit.then(() => { throw new Error('终端退出'); })]);
  const root = 'http://127.0.0.1:' + JSON.parse(first[0]).port;
  const request = (path, options = {}) => fetch(root + path, {
    headers: { connection: 'close', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(3000),
    ...options,
  });

  const feed = '/observations?stream=gauges&size=2';
  const page = await (await request(feed)).json();
  assert.deepEqual(page.records, scenario.gauges.slice(0, 2));
  assert.deepEqual(await (await request(feed)).json(), page, '同一游标重复读取不推进');

  const auditBefore = await (await request('/audit')).json();
  const wire = { id: 'rx-1', payload: { kind: 'inspection-request', cap: 'C1', joint: 'J1' } };
  const receipt = await request('/receipt', { method: 'POST', body: JSON.stringify(wire) });
  assert.equal(receipt.status, 202);
  assert.deepEqual(await receipt.json(), { id: 'rx-1', kind: 'received' });
  const auditAfter = await (await request('/audit')).json();
  assert.deepEqual(auditAfter.snapshot, auditBefore.snapshot, '回执不改变现场或业务状态');

  const lock = await (await request('/lock?cap=C2&crew=road')).json();
  assert.equal(lock.allowed, false);
  assert.deepEqual(lock.segmentsAllowed, ['C2-S4']);
  assert.deepEqual(lock.segmentsHeld, ['C2-S3']);
  assert.deepEqual(lock.maintenanceHold, ['C2']);
});

test('收取来件后一起验证下一次复铺与已发生移交的可查状态', { timeout: 8000 }, async (t) => {
  const copy = base();
  // 维修班新交一条局部复铺申请来件，再与已发生的移交一起查。
  deliver(copy, {
    id: 'local-1',
    payload: { kind: 'closure-request', cap: 'C1', at: 44, crew: 'repair' },
  });
  const { writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const path = join(tmpdir(), 'kx-scenario-' + process.pid + '.json');
  await writeFile(path, JSON.stringify(copy));
  const real = spawn(process.execPath, [program, path], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(real, 'exit');
  const output = createInterface({ input: real.stdout });
  t.after(async () => {
    real.kill();
    await exit;
  });
  const line = await Promise.race([once(output, 'line'), exit.then(() => { throw new Error('终端退出'); })]);
  const root = 'http://127.0.0.1:' + JSON.parse(line[0]).port;
  const audit = await (await fetch(root + '/audit', { signal: AbortSignal.timeout(3000) })).json();
  const c1 = audit.snapshot.find((entry) => entry.cap === 'C1');
  const c2 = audit.snapshot.find((entry) => entry.cap === 'C2');
  assert.ok(c1.pendingRequests.includes('local-1'));
  assert.equal(c1.physical, 'closed');
  assert.equal(c2.basis.retained, true, '已发生移交的依据仍可查');
  assert.equal(c2.basis.source, 'oldJ3-1');
  assert.equal(c2.physical, 'returned');
  assert.equal(c2.reopen, true);
  assert.deepEqual(c2.reopenSegments, ['C2-S3']);
  assert.deepEqual(c2.continueSegments, ['C2-S4']);
  const plan = audit.plan;
  assert.deepEqual(plan.reopen.map((item) => item.segments), [['C2-S3']]);
  assert.deepEqual(plan.continueWithinCap, [{ cap: 'C2', segments: ['C2-S4'] }]);
  assert.ok(plan.handed.some((item) => item.cap === 'C2' && item.basis.retained));
  assert.ok(plan.maintenanceHold.some((item) => item.cap === 'C2'));
});

test('来件实办新接头安装与后续检查：申请进入待办，完成只由实做来件给出', { timeout: 8000 }, async (t) => {
  const raw = base();
  const { writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const path = join(tmpdir(), 'kx-flow-' + process.pid + '.json');
  await writeFile(path, JSON.stringify(raw));
  const child = spawn(process.execPath, [program, path], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  t.after(async () => {
    child.kill();
    await exit;
  });
  const line = await Promise.race([once(output, 'line'), exit.then(() => { throw new Error('终端退出'); })]);
  const root = 'http://127.0.0.1:' + JSON.parse(line[0]).port;
  const send = (pathname, wire) => fetch(root + pathname, {
    method: 'POST', headers: { connection: 'close', 'content-type': 'application/json' },
    body: JSON.stringify(wire), signal: AbortSignal.timeout(3000),
  });

  const audit0 = await (await fetch(root + '/audit', { signal: AbortSignal.timeout(3000) })).json();
  const basePending = audit0.snapshot.find((entry) => entry.cap === 'C1').pendingRequests.length;

  // 维修班报一条安装完成（实做结果），必须进入现场资料而不是只回执。
  const install = await send('/journal', {
    id: 'install-J5-1',
    payload: { kind: 'closure-completed', cap: 'C2', segment: 'C2-S4', at: 50, crew: 'repair', result: 'installed' },
  });
  assert.equal(install.status, 202);
  assert.equal((await install.json()).accepted, true);
  const audit1 = await (await fetch(root + '/audit', { signal: AbortSignal.timeout(3000) })).json();
  const c2Entries = audit1.ledger.find((entry) => entry.id === 'C2').entries;
  assert.ok(c2Entries.some((entry) => entry.id === 'install-J5-1' && entry.kind === 'closure-completed'));
  assert.equal(audit1.snapshot.find((entry) => entry.cap === 'C1').pendingRequests.length, basePending);

  // 同一编号重复来件拒绝，不能当第二次实做。
  const duplicate = await send('/journal', {
    id: 'install-J5-1',
    payload: { kind: 'inspection-completed', cap: 'C2', at: 51 },
  });
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).accepted, false);

  // 申请只挂待办，不会自己变成完成。
  const apply = await send('/journal', {
    id: 'lift-C1-1',
    payload: { kind: 'lift-request', cap: 'C1', at: 52, crew: 'repair' },
  });
  assert.equal(apply.status, 202);
  const audit2 = await (await fetch(root + '/audit', { signal: AbortSignal.timeout(3000) })).json();
  const c1 = audit2.ledger.find((entry) => entry.id === 'C1');
  assert.ok(c1.pendingRequests.includes('lift-C1-1'));
  assert.ok(!c1.completions.some((entry) => entry.kind === 'lift-completed' && entry.id === 'lift-C1-1'));
});

test('分段接收：只申请某段时仍按该段与共享盖板约束判定', { timeout: 8000 }, async (t) => {
  const child = spawn(process.execPath, [program, scenarioFile], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  t.after(async () => {
    child.kill();
    await exit;
  });
  const line = await Promise.race([once(output, 'line'), exit.then(() => { throw new Error('终端退出'); })]);
  const root = 'http://127.0.0.1:' + JSON.parse(line[0]).port;
  const get = (pathname) => fetch(root + pathname, { signal: AbortSignal.timeout(3000) }).then((res) => res.json());

  const whole = await get('/lock?cap=C2&crew=road');
  assert.equal(whole.wholeCapLock, false);
  assert.deepEqual(whole.segmentsAllowed, ['C2-S4']);
  assert.deepEqual(whole.segmentsHeld, ['C2-S3']);

  const segment = await get('/lock?cap=C2&crew=road&segment=C2-S3');
  assert.deepEqual(segment.segmentsHeld, ['C2-S3']);
  assert.equal(segment.wholeCapLock, false);

  const plan = await get('/audit');
  assert.ok(plan.plan.reopen.length > 0);
  assert.ok(plan.plan.continueWithinCap.some((item) => item.cap === 'C2'));
});
