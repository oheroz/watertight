/* Writing files from the command-line tools without ever destroying one.

   - An existing file is never replaced unless the caller passes force (the --force option).
   - The input files are never written to, not even with force: a path that names an input (also through a
     symlink, a hard link or a different spelling) is refused.
   - Without force the file is created exclusively, so a file that appears between the check and the write is
     not replaced either. With force the data goes to a temporary file next to the target first and is then
     renamed over it, so an interrupted write leaves the old file intact.

   checkTarget(file, { force, inputs, what, flag }) throws an Error with a message for the user when file may not be
   written (flag: the option that names this file, for the message); writeSafe(file, data, { force, inputs, what, flag }) checks and writes. */
'use strict';
const fs = require('fs');
const path = require('path');

const caseless = process.platform === 'win32' || process.platform === 'darwin';
const norm = (p) => { const r = path.resolve(p); return caseless ? r.toLowerCase() : r; };
const statOrNull = (p) => { try { return fs.statSync(p); } catch (e) { return null; } };
const sameFile = (a, b) => {
  if (norm(a) === norm(b)) return true;
  const sa = statOrNull(a), sb = statOrNull(b);
  return !!(sa && sb && sa.ino && sa.dev === sb.dev && sa.ino === sb.ino);
};

const existsMsg = (file, flag) => `Refusing to overwrite ${file}: the file already exists. Choose another name with ${flag}, or add --force to replace it.`;

function checkTarget(file, o) {
  o = o || {};
  const what = o.what || 'output', flag = o.flag || '-o';
  if (!file) throw new Error(`No ${what} file name given.`);
  for (const inp of o.inputs || []) {
    if (sameFile(file, inp)) throw new Error(`Refusing to write the ${what} to ${file}: that is the input file ${inp}. Choose another name with ${flag}.`);
  }
  const st = statOrNull(file);
  if (st && st.isDirectory()) throw new Error(`Cannot write the ${what} to ${file}: it is a folder.`);
  if (st && !o.force) throw new Error(existsMsg(file, flag));
  const dir = path.dirname(path.resolve(file)), ds = statOrNull(dir);
  if (!ds || !ds.isDirectory()) throw new Error(`Cannot write the ${what} to ${file}: the folder ${dir} does not exist.`);
}

function writeSafe(file, data, o) {
  o = o || {};
  checkTarget(file, o);
  if (!o.force) {
    try { fs.writeFileSync(file, data, { flag: 'wx' }); }
    catch (e) {
      if (e.code === 'EEXIST') throw new Error(existsMsg(file, o.flag || '-o'));
      throw new Error(`Could not write ${file}: ${e.message}`);
    }
    return;
  }
  const tmp = path.join(path.dirname(path.resolve(file)), `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* nothing was left behind */ }
    throw new Error(`Could not write ${file}: ${e.message}`);
  }
}

module.exports = { checkTarget, writeSafe, sameFile };
