// Two independent allowlist checks. The public installation hash cannot mint a
// ticket. The operator enrolls the fingerprint read from the physical handset.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function validHash(value) {
  return typeof value === 'string' && value.length === 64 && hex.test(value);
}
function matches(value, expected) {
  return validHash(value) && validHash(expected) &&
    timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}
export function createObserveGrant(env, now = Date.now) {
  let active;
  function current() {
    return active && now() < active.until && env.ODELY_PLAYBACK_MODE === 'observe' &&
      matches(active.pin, env.ODELY_OBSERVE_INSTALL_SHA256) &&
      matches(active.verifier, env.ODELY_OBSERVE_PAIR_SHA256);
  }
  return {
    issue(headers) {
      const pin = headers['x-odely-cohort'], key = headers['x-odely-pair'];
      if (env.ODELY_PLAYBACK_MODE !== 'observe' || !matches(pin, env.ODELY_OBSERVE_INSTALL_SHA256) ||
          typeof key !== 'string' || key.length !== 36 || !uuid.test(key)) return null;
      const verifier = createHash('sha256').update('odely-observe-pair-v1:' + pin + ':' + key).digest('hex');
      if (!matches(verifier, env.ODELY_OBSERVE_PAIR_SHA256)) return null;
      if (!current()) active = {pin, verifier, ticket:randomBytes(32).toString('hex')};
      active.until = now() + 20 * 60000;
      return active.ticket;
    },
    allows(headers) {
      return !!current() && headers['x-odely-load'] === 'observe-v1' &&
        matches(headers['x-odely-observe-ticket'], active.ticket);
    },
  };
}
// The launchd plist can reference a private receipt without duplicating its hashes.
export function grantSettings(env) {
  const file = env.ODELY_OBSERVE_RECEIPT;
  if (file === undefined) return env;
  const denied = {ODELY_PLAYBACK_MODE:'off'};
  if (env.ODELY_PLAYBACK_MODE !== 'observe' || !path.isAbsolute(file)) return denied;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 1024) return denied;
    const buffer = Buffer.alloc(1025);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes !== stat.size) return denied;
    const receipt = JSON.parse(buffer.toString('utf8', 0, bytes));
    if (!validHash(receipt.install_sha256) || !validHash(receipt.pair_sha256)) return denied;
    return {ODELY_PLAYBACK_MODE:'observe', ODELY_OBSERVE_INSTALL_SHA256:receipt.install_sha256,
      ODELY_OBSERVE_PAIR_SHA256:receipt.pair_sha256};
  } catch { return denied; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
export const observeGrant = createObserveGrant(grantSettings(process.env));
