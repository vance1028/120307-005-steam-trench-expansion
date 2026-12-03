import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const filename = fileURLToPath(new URL('../inputs.json', import.meta.url));
const program = fileURLToPath(new URL('../tools/local-site.mjs', import.meta.url));
const data = JSON.parse(await readFile(filename, 'utf8'));
const stream = "gauges";

test('现场资料支持对照不同设备与办理事实', () => {
  assert.ok(data.gauges.some(x=>x.zeroSpan&&x.delta+x.zeroSpan[1]>data.mounts[0].travel[1])); assert.ok(data.caps.some(x=>x.joints.length>1));
  assert.ok(data.thermal.some(x=>x.phases.includes('cooling'))); assert.ok(data.calibration.some(x=>x.pipe[0]<60&&x.pipe[1]>60));
});

test('独立终端按偏移重读与接续，传输收讫保留来件标识', { timeout: 8000 }, async t => {
  const child = spawn(process.execPath, [program, filename], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  t.after(async () => {
    child.kill();
    await exit;
  });
  const first = await Promise.race([once(output, 'line'), exit.then(() => { throw new Error('终端退出'); })]);
  const root = 'http://127.0.0.1:' + JSON.parse(first[0]).port;
  const feed = root + '/observations?stream=' + encodeURIComponent(stream);
  const read = (suffix, options = {}) => fetch(suffix, {
    headers: { connection: 'close', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(2500),
    ...options,
  });
  const page = await (await read(feed + '&size=1')).json();
  assert.deepEqual(page, { records: [data[stream][0]], next: 1, complete: false });
  assert.deepEqual(await (await read(feed + '&size=1')).json(), page);
  const tail = await (await read(feed + '&cursor=1')).json();
  assert.deepEqual(tail.records, data[stream].slice(1));
  assert.equal(tail.complete, true);
  const bad = await read(feed + '&cursor=-1');
  assert.equal(bad.status, 400);
  await bad.arrayBuffer();

  const wire = { id:'local-2', payload:{ type:'observe' } };
  const nextLine = once(output, 'line');
  const response = await read(root + '/receipt', { method:'POST', body:JSON.stringify(wire) });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { id:wire.id, kind:'received' });
  assert.deepEqual(JSON.parse((await nextLine)[0]), { received:wire });
});

