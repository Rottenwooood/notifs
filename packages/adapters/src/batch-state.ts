import type { AdapterState, Json } from '@notify-hub/contracts';
import { previousStateKey } from './state-migration.ts';

export async function openBatchState(state: AdapterState | undefined, batchId: string): Promise<AdapterState> {
  const key = `batch:${batchId}`;
  const saved = await state?.read(key);
  const entries = Array.isArray(saved)
    ? saved.filter((item): item is string => typeof item === 'string').map(item => [item, true] as const)
    : saved && typeof saved === 'object' ? Object.entries(saved) : [];
  const values = new Map<string, Json>(entries);
  return {
    async read(name) { return values.get(name) ?? values.get(previousStateKey(name) ?? name); },
    async write(name, value) {
      values.set(name, value);
      await state?.write(key, Object.fromEntries(values));
    },
  };
}
