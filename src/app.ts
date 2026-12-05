import { createBrowserEngine } from './collectors/browser/engine.ts';
import { COLLECTORS } from './collectors/registry.ts';
import { RunService, type RunServiceOptions } from './core/runner.ts';
import { discover } from './discovery/index.ts';
import type { Store } from './store/db.ts';

/** Builds the run service with every collector, discovery step and the browser engine in this build. */
export function createService(store: Store, extra: Partial<RunServiceOptions> = {}): RunService {
  return new RunService(store, { collectors: COLLECTORS, discover, browser: createBrowserEngine, ...extra });
}
