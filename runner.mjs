// One runner at a time.
//
// Cron may fire an open while a close (or a manual restart) is
// still working; two live runners could double-send. The lock is
// a small file created exclusively, holding the owner's pid and
// start time. A second runner that finds a live owner backs off.
// Only a lock whose owner is provably gone (or whose contents are
// unreadable) may be broken, and only once per attempt, so a
// crashed run does not wedge the schedule forever.
import fs from 'node:fs';

export const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM still means the process exists; ESRCH means it does not.
    return err?.code === 'EPERM';
  }
};

const readHolder = (lockPath) => {
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return null;
  }
};

const tryCreate = (lockPath, pid, now) => {
  const fd = fs.openSync(lockPath, 'wx');
  try {
    fs.writeSync(fd, JSON.stringify({ pid, started_at: new Date(now).toISOString() }));
  } finally {
    fs.closeSync(fd);
  }
};

export const acquireLock = (lockPath, options = {}) => {
  const pid = options.pid ?? process.pid;
  const now = options.now ?? Date.now();

  const handle = {
    ok: true,
    release() {
      // Only remove the file while it still names us as owner; a
      // successor's lock must survive our exit.
      if (readHolder(lockPath)?.pid === pid) {
        try { fs.unlinkSync(lockPath); } catch { /* already removed */ }
      }
    },
  };

  for (let tries = 0; tries < 2; tries += 1) {
    try {
      tryCreate(lockPath, pid, now);
      return handle;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const holder = readHolder(lockPath);
      const heldByLiveOther = holder
        && holder.pid !== pid
        && pidAlive(holder.pid);
      if (heldByLiveOther) return { ok: false, holder, release() {} };
      // Stale or unreadable: clear it and loop to claim the slot.
      try { fs.unlinkSync(lockPath); } catch { /* someone else cleared it */ }
    }
  }
  return { ok: false, holder: null, release() {} };
};

export const lockExists = (lockPath) => fs.existsSync(lockPath);
