// 现场本地终端：来件读取 + 接收回执 + 分段移交台账查询。
// 不控制供热，只读现有资料并追加收到的来件；同一游标重复读取不触发任何设备动作。

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { normalize } from '../lib/model.mjs';
import { assessAll } from '../lib/thermal.mjs';
import { buildLedger, abilityToLock, auditSnapshot, nextRepavingPlan } from '../lib/handoff.mjs';
import { deliver } from '../lib/intake.mjs';

export function createSite(rawInput, options = {}) {
  const input = JSON.parse(JSON.stringify(rawInput));
  const received = [];
  const state = () => {
    const model = normalize(input);
    const assessments = assessAll(model, options);
    const ledger = buildLedger(model, assessments);
    return { model, assessments, ledger };
  };
  return { input, received, state };
}

function body(response, status, payload) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(payload));
}

async function readJson(request, limit = 64 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error('报文过长');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function startSite(site, port = 0) {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    try {
      if (url.pathname === '/observations' && request.method === 'GET') {
        const stream = url.searchParams.get('stream');
        const cursor = url.searchParams.get('cursor') ?? '0';
        const size = url.searchParams.get('size') ?? '50';
        const events = stream && Object.hasOwn(site.input, stream) ? site.input[stream] : null;
        const start = Number(cursor);
        const limit = Number(size);
        if (!Array.isArray(events) || !/^\d+$/.test(cursor) || !/^\d+$/.test(size) ||
            !Number.isSafeInteger(start) || !Number.isSafeInteger(limit) ||
            start > events.length || limit < 1 || limit > 100) {
          body(response, 400, { error: '来件流或游标范围错误' });
          return;
        }
        const records = events.slice(start, start + limit);
        const next = start + records.length;
        body(response, 200, { records, next, complete: next === events.length });
        return;
      }
      if (url.pathname === '/receipt' && request.method === 'POST') {
        const wire = await readJson(request);
        if (!wire || Array.isArray(wire) || typeof wire !== 'object' ||
            typeof wire.id !== 'string' || !wire.id || !Object.hasOwn(wire, 'payload')) {
          throw new Error('缺少 id 或 payload');
        }
        const record = { received: wire };
        site.received.push(record);
        // 回执只证明字节已到达；业务/现场进度仍由各端资料与 /journal 入账给出。
        body(response, 202, { id: wire.id, kind: 'received' });
        // eslint-disable-next-line no-console
        console.log(JSON.stringify(record));
        return;
      }
      if (url.pathname === '/journal' && request.method === 'POST') {
        // 各端来件正式入账：只按来件内容追加，申请仍是申请，完成仍须另有一条实做来件。
        const wire = await readJson(request);
        if (!wire || typeof wire.id !== 'string' || !wire.id) throw new Error('缺少来件 id');
        const result = deliver(site.input, wire);
        body(response, result.accepted ? 202 : 409, { id: wire.id, kind: 'received', accepted: result.accepted, reason: result.reason });
        return;
      }
      if (url.pathname === '/audit' && request.method === 'GET') {
        const { ledger } = site.state();
        body(response, 200, { snapshot: auditSnapshot(ledger), plan: nextRepavingPlan(ledger), ledger });
        return;
      }
      if (url.pathname === '/assess' && request.method === 'GET') {
        const { assessments } = site.state();
        body(response, 200, { assessments });
        return;
      }
      if (url.pathname === '/lock' && request.method === 'GET') {
        const capId = url.searchParams.get('cap');
        const crew = url.searchParams.get('crew') ?? undefined;
        const { ledger } = site.state();
        body(response, 200, abilityToLock(ledger, capId, { crew }));
        return;
      }
      body(response, 404, { error: '无此地址' });
    } catch (error) {
      body(response, 400, { error: error.message });
    }
  });
  return new Promise((resolvePromise) => {
    server.listen(port, '127.0.0.1', () => {
      resolvePromise({ server, port: server.address().port, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [filename, setting = '0'] = process.argv.slice(2);
  const port = Number(setting);
  if (!filename || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('需要资料路径和有效端口');
  const input = JSON.parse(await readFile(filename, 'utf8'));
  const site = createSite(input);
  const live = await startSite(site, port);
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ port: live.port }));
}
