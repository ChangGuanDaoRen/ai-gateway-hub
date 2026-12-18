import { workbuddyAdapter } from './workbuddy/adapter.mjs';
import { qoderAdapter } from './qoder/adapter.mjs';
import { traeAdapter } from './trae/adapter.mjs';
import { codeartsAdapter } from './codearts/adapter.mjs';
import { testAdapter } from './test/adapter.mjs';

export const ADAPTERS = {
  workbuddy: workbuddyAdapter,
  qoder: qoderAdapter,
  trae: traeAdapter,
  codearts: codeartsAdapter,
  test: testAdapter,
};

export function getAdapter(config) {
  const key = config.adapter || config.id;
  const adapter = ADAPTERS[key];
  if (!adapter) throw new Error(`unknown worker adapter: ${key}`);
  return adapter;
}
