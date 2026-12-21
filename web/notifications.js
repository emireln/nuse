export const notificationTargets = new Set([
  'apps','tweaks','features','appx','monitor','tools','configs','assistant','friends','account','settings',
]);

const storageKey = 'nuse.notifications.v1';
const limit = 200;

export function createNotificationStore(storage, validKeys, {
  now = () => Date.now(), id = () => crypto.randomUUID(),
} = {}) {
  let entries = [];
  try {
    const saved = JSON.parse(storage.getItem(storageKey) ?? '[]');
    if (Array.isArray(saved)) entries = saved.filter(entry => entry && typeof entry.id === 'string' &&
      validKeys.has(entry.key) && notificationTargets.has(entry.target) &&
      Number.isFinite(entry.time) && entry.time > 0 && entry.time <= 8640000000000000 &&
      ['info','success','error'].includes(entry.kind) && typeof entry.read === 'boolean').slice(0,limit);
  } catch { /* Storage may be unavailable or contain invalid data. */ }

  function save() {
    try { storage.setItem(storageKey, JSON.stringify(entries)); } catch { /* Keep this session usable. */ }
  }

  function add(key, target, kind = 'info') {
    if (!validKeys.has(key) || !notificationTargets.has(target) || !['info','success','error'].includes(kind)) return null;
    const time = now();
    const last = entries[0];
    if (last && !last.read && last.key === key && last.target === target && last.kind === kind &&
        time >= last.time && time - last.time < 60000) {
      last.time = time;
      save();
      return { ...last };
    }
    const entry = { id:id(), key, target, kind, time, read:false };
    entries.unshift(entry);
    entries = entries.slice(0,limit);
    save();
    return { ...entry };
  }

  function mark(id, read) {
    const entry = entries.find(item => item.id === id);
    if (!entry) return false;
    entry.read = Boolean(read);
    save();
    return true;
  }

  function markAll() {
    entries.forEach(entry => { entry.read = true; });
    save();
  }

  return {
    add, mark, markAll,
    list: () => entries.map(entry => ({ ...entry })),
    get: id => { const entry = entries.find(item => item.id === id); return entry ? { ...entry } : null; },
    unread: () => entries.filter(entry => !entry.read).length,
  };
}
