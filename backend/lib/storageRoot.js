// Code and dependencies resolve beside server.js. Only state and public assets
// use the optional launchd storage root; unconfigured jobs keep their old paths.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const configured = process.env.ODELY_BACKEND_STORAGE_ROOT;
const local = fileURLToPath(new URL('../', import.meta.url));
if (configured !== undefined) {
  if (!path.isAbsolute(configured)) throw new Error('Expected an absolute backend storage root');
  // A typo must never bootstrap a new membership database.
  for (const name of ['hymns.db', 'users.db', 'public/app-version.json']) {
    if (!fs.statSync(path.join(configured, name)).isFile()) throw new Error('Incomplete backend storage root');
  }
}
export const storageRoot = configured ?? local;
