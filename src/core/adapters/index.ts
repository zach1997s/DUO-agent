import type { Adapter, EngineId } from '../types.ts';
import { dshAdapter } from './dsh.ts';
import { codexAdapter } from './codex.ts';
import { doubaoAdapter } from './doubao.ts';
import { workbuddyAdapter } from './workbuddy.ts';

const registry: Record<string, Adapter> = {
  dsh: dshAdapter,
  codex: codexAdapter,
  doubao: doubaoAdapter,
  workbuddy: workbuddyAdapter,
};

export function getAdapter(engine: EngineId | string): Adapter {
  const a = registry[engine];
  if (!a) throw new Error(`未知 engine: ${engine}`);
  return a;
}

export { dshAdapter, codexAdapter, doubaoAdapter, workbuddyAdapter };
