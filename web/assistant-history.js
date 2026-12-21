let dbPromise;

function database() {
  dbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('nuse-assistant', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('history');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

export async function getHistory(scope) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const request = db.transaction('history').objectStore('history').get(scope);
    request.onsuccess = () => resolve(request.result ?? { threads:[], deleted:[] });
    request.onerror = () => reject(request.error);
  });
}

export async function putHistory(scope, history) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('history','readwrite');
    transaction.objectStore('history').put(history, scope);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

const check = response => {
  if (response.error) throw new Error('aiSyncFailed');
  return response.data;
};

export async function pushHistory(cloud, history, isCurrent) {
  for (const id of [...history.deleted]) {
    if (!isCurrent()) return;
    check(await cloud.from('ai_conversations').delete().eq('id',id));
    history.deleted = history.deleted.filter(item => item !== id);
  }
  for (const thread of history.threads) {
    if (!isCurrent()) return;
    if (!thread.messages.some(message => !message.synced)) continue;
    check(await cloud.from('ai_conversations').upsert({
      id:thread.id, title:thread.title, updated_at:thread.updatedAt,
    },{ onConflict:'id' }));
    const unsynced = thread.messages.filter(message => !message.synced);
    for (const message of unsynced) {
      if (!isCurrent()) return;
      check(await cloud.from('ai_messages').upsert({
        id:message.id, conversation_id:thread.id, role:message.role,
        content:message.content, created_at:message.createdAt,
      }, { onConflict:'id', ignoreDuplicates:true }));
      message.synced = true;
    }
  }
}

export async function pullThreads(cloud) {
  return check(await cloud.from('ai_conversations').select('id,title,updated_at')
    .order('updated_at',{ ascending:false }).limit(150));
}

export async function pullMessages(cloud, id) {
  const result = [];
  for (let offset = 0; ; offset += 200) {
    const page = check(await cloud.from('ai_messages').select('id,role,content,created_at')
      .eq('conversation_id', id).order('created_at').order('id').range(offset,offset + 199));
    result.push(...page.map(row => ({
      id:row.id, role:row.role, content:row.content, createdAt:row.created_at, synced:true,
    })));
    if (page.length < 200) return result;
  }
}

export function mergeMessages(local, remote) {
  const messages = new Map([...local, ...remote].map(message => [message.id,message]));
  return [...messages.values()].sort((a,b) => {
    const time = new Date(a.createdAt) - new Date(b.createdAt);
    return time || a.id.localeCompare(b.id);
  });
}
