import type { AdapterState } from '@notify-hub/contracts';

const migrations = new Set<(key: string) => string | undefined>();
export function registerStateKeyMigration(migrate: (key: string) => string | undefined): void { migrations.add(migrate); }
export function previousStateKey(key: string): string | undefined {
  for (const migrate of migrations) {
    const previous = migrate(key);
    if (previous) return previous;
  }
}
export function migrateStateKeys(state: AdapterState | undefined): AdapterState | undefined {
  if (!state) return;
  return {
    async read(key) {
      const value = await state.read(key);
      if (value !== undefined) return value;
      const previous = previousStateKey(key);
      if (!previous) return;
      const old = await state.read(previous);
      if (old !== undefined) await state.write(key, old);
      return old;
    },
    write: (key, value) => state.write(key, value),
  };
}
