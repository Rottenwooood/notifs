import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexClient } from '../packages/adapters/src/codex-client.ts';

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).reverse().forEach(fn => fn()));
function clientFixture(code: string) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-client-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, 'codex');
  writeFileSync(binary, `#!${process.execPath}\n${code}`, { mode: 0o700 });
  const client = new CodexClient(binary, { OPENAI_API_KEY: 'private-test-secret' });
  cleanup.push(() => client.close());
  return client;
}
it('App Server 退出时附加脱敏 stderr，保留诊断信息', async () => {
  const client = clientFixture(`process.stdin.resume(); process.stderr.write('provider failure ' + process.env.OPENAI_API_KEY + '\\n'); setTimeout(() => process.exit(2), 50);`);
  const error = await client.call('thread/start', {}).catch(error => error as Error);
  expect(String(error)).toContain('provider failure');
  expect(String(error)).not.toContain('private-test-secret');
});
it('turn/start 响应先于通知时立即更新活跃轮次', async () => {
  const client = clientFixture(`const lines = require('node:readline').createInterface({input: process.stdin});
lines.on('line', line => { const f=JSON.parse(line); if (f.id === undefined) return;
 const result = f.method === 'initialize' ? {} : {turn:{id:'running'}};
 process.stdout.write(JSON.stringify({id:f.id,result})+'\\n'); });`);
  await client.call('turn/start', { threadId: 'thread' });
  expect(client.activeTurns.get('thread')).toBe('running');
});
it('completed 通知先于 start 响应时保持线程空闲', async () => {
  const client = clientFixture(`const lines = require('node:readline').createInterface({input: process.stdin});
lines.on('line', line => { const f=JSON.parse(line); if (f.id === undefined) return;
 if (f.method !== 'initialize') process.stdout.write(JSON.stringify({method:'turn/completed',params:{threadId:'thread',turn:{id:'finished'}}})+'\\n');
 process.stdout.write(JSON.stringify({id:f.id,result:f.method==='initialize'?{}:{turn:{id:'finished'}}})+'\\n'); });`);
  await client.call('turn/start', { threadId: 'thread' });
  expect(client.activeTurns.has('thread')).toBe(false);
});
