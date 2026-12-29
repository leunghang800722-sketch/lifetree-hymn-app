import { randomUUID } from 'node:crypto';

import { observeGrant } from './observeGrant.js';

const generations = new WeakMap();
export function resolutionGeneration(entry) {
  if (!entry) return null;
  let generation = generations.get(entry);
  if (!generation) {
    generation = randomUUID();
    generations.set(entry, generation);
  }
  return generation;
}

// These headers describe one transient Android progressive open, never a user or device.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function playbackAttempt(req, mode = process.env.ODELY_PLAYBACK_MODE, grant = observeGrant) {
  if (mode !== 'observe' && mode !== 'owner') return null;
  const h = req.headers;
  if (!grant.allows(h) || req.method !== 'GET' || h.range !== undefined ||
      !['observe-v1', 'owner-v1'].includes(h['x-odely-load']) ||
      !uuid.test(h['x-odely-intent']) || !uuid.test(h['x-odely-request']) ||
      !/^\d{1,9}$/.test(h['x-odely-generation']) ||
      !(h['x-odely-load'] === 'owner-v1' ? /^[12]$/ : /^[1-9]\d{0,2}$/).test(h['x-odely-attempt'])) return null;
  return {
    owner: mode === 'owner' && h['x-odely-load'] === 'owner-v1',
    generation: +h['x-odely-generation'],
    intent: h['x-odely-intent'], request: h['x-odely-request'], attempt: +h['x-odely-attempt'],
  };
}

export function invalidateGeneration(cache, key, entry, url, invalidate) {
  if (entry && entry.url === url && cache.get(key) === entry) invalidate(key);
}
