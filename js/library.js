/*
 * Bibliothèque persistante des morceaux (IndexedDB, stockée dans le navigateur).
 */
const Library = (() => {
    const DB_NAME = 'pitch-studio';
    const STORE = 'tracks';
    let dbPromise = null;

    function open() {
        if (!dbPromise) {
            dbPromise = new Promise((resolve, reject) => {
                const req = indexedDB.open(DB_NAME, 1);
                req.onupgradeneeded = () => {
                    const store = req.result.createObjectStore(STORE, { keyPath: 'id' });
                    store.createIndex('createdAt', 'createdAt');
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            });
        }
        return dbPromise;
    }

    async function run(mode, action) {
        const db = await open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, mode);
            const req = action(tx.objectStore(STORE));
            tx.oncomplete = () => resolve(req ? req.result : undefined);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    }

    function newId() {
        if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
        return Date.now().toString(36) + Math.random().toString(36).slice(2);
    }

    return {
        newId,
        async all() {
            const list = await run('readonly', s => s.getAll());
            return list.sort((a, b) => b.createdAt - a.createdAt);
        },
        get: id => run('readonly', s => s.get(id)),
        put: track => run('readwrite', s => s.put(track)),
        remove: id => run('readwrite', s => s.delete(id)),
    };
})();
