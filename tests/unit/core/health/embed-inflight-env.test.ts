import { afterEach, expect, it, vi } from 'vitest';
import { tryAcquire, inflightSnapshot, resetForTests } from '../../../../src/core/health/embed-inflight.js';

afterEach(() => { vi.unstubAllEnvs(); resetForTests(); });

it('honors the cap set after import', () => {
  vi.stubEnv('NLM_RECALL_MAX_INFLIGHT_EMBEDS', '1');
  expect(tryAcquire()).toBe(true);
  expect(tryAcquire()).toBe(false);
  expect(inflightSnapshot().cap).toBe(1);
});
