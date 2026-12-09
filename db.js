/* IndexedDB for the pages of the current scan, so they survive a reload or the phone closing the tab.
   The database name is prefixed with the tool name because the origin (afonsobranco.github.io) is
   shared with the hub and the other tools. Store: pages (keyPath id). */
const DB_NAME = 'doc-scanner';
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    if (!('indexedDB' in self)) return reject(new Error('IndexedDB is not available'));
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('pages')) req.result.createObjectStore('pages', { keyPath: 'id' }); };
    req.onsuccess = () => { const db = req.result; db.onversionchange = () => { db.close(); dbp = null; }; resolve(db); };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('The database is open in another tab with an older version'));
  });
  dbp.catch(() => { dbp = null; });
  return dbp;
}
const done = tx => new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('aborted')); });
const result = req => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

export async function allPages() { const db = await open(); return result(db.transaction('pages').objectStore('pages').getAll()); }
export async function putPages(list) { const db = await open(); const tx = db.transaction('pages', 'readwrite'); const st = tx.objectStore('pages'); for (const p of list) st.put(p); return done(tx); }
export async function delPage(id) { const db = await open(); const tx = db.transaction('pages', 'readwrite'); tx.objectStore('pages').delete(id); return done(tx); }
/* Replaces every page in one transaction (used when a Drive copy is pulled). */
export async function replacePages(list) { const db = await open(); const tx = db.transaction('pages', 'readwrite'); const st = tx.objectStore('pages'); st.clear(); for (const p of list) st.put(p); return done(tx); }
export async function clearPages() { const db = await open(); const tx = db.transaction('pages', 'readwrite'); tx.objectStore('pages').clear(); return done(tx); }
