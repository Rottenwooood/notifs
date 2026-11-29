import { open, readFile, unlink } from 'node:fs/promises';
import { parse, stringify } from 'yaml';
import type { TopologyResult } from '@notify-hub/contracts';
import type { MessageClient } from '@notify-hub/core';

async function readDocument(path: string): Promise<unknown> {
  return parse(await readFile(path, 'utf8'), { maxAliasCount: 40 }) as unknown;
}

export async function runTopologyCLI(client: MessageClient, positional: string[], flags: Record<string, string | true>): Promise<void> {
  const [, action, path] = positional;
  function option(key: string): string | undefined {
    const value = flags[key];
    if (value === true) throw new Error(`--${key} 需要参数`);
    return value;
  }
  if (action === 'export') {
    const format = option('format') ?? 'json';
    if (format !== 'json' && format !== 'yaml') throw new Error('--format 取 json 或 yaml');
    const exported = await client.call('topology.export', { prefix: option('prefix') });
    console.log(format === 'yaml' ? stringify(exported).trimEnd() : JSON.stringify(exported, null, 2));
    return;
  }
  if (action !== 'apply' || !path) throw new Error('使用 topology export 或 topology apply <蓝图文件>');
  const blueprint = await readDocument(path);
  const varsPath = option('vars-file');
  const variables = varsPath ? (await readDocument(varsPath)) ?? {} : {};
  const credentialPath = option('tokens-file');
  const dry_run = flags['dry-run'] === true;
  if (dry_run && credentialPath) throw new Error('--dry-run 不能与 --tokens-file 同用');
  const prune_prefix = option('prune-prefix');
  const credentialFile = credentialPath ? await open(credentialPath, 'wx', 0o600) : undefined;
  let applied = false;
  try {
    const { credentials, ...result } = await client.call<TopologyResult>('topology.apply', {
      blueprint, variables, dry_run, prune_prefix, return_credentials: Boolean(credentialPath),
    });
    applied = true;
    if (credentialFile) {
      await credentialFile.writeFile(JSON.stringify(credentials ?? [], null, 2) + '\n');
      await credentialFile.sync();
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await credentialFile?.close();
    if (credentialPath && !applied) await unlink(credentialPath);
  }
}
