"use strict";

/**
 * nameLocks.js — persistent group-name lock store.
 *
 * Backed by includes/kvStore.js so:
 *   - Every set/delete/clear is auto-persisted (debounced 50 ms;
 *     callers that want a hard guarantee call `saveLocks()` which
 *     flushes synchronously).
 *   - Keys are always String(threadID) — fixes the long-standing bug
 *     where a Number threadID set in-memory could not be deleted after
 *     a restart loaded String keys back from JSON, causing "I unlocked
 *     this group but the lock came back".
 *   - Multiple call sites (nm.js, cp.js, ZAO.js shutdown) all share
 *     the SAME underlying map — no more racing writers stomping each
 *     other and saving "only the last group".
 *
 * Public API kept stable:
 *   loadLocks()           → Map-like wrapper (callers can still use
 *                           .set/.get/.has/.delete/.entries/.size).
 *   saveLocks(/* ignored *\/) → forces a sync flush.
 *   getLocks(), setLock(t,n), clearLock(t), getLock(t), flush().
 */

const path = require("path");
const { createStore } = require("./kvStore");

const LOCKS_FILE = path.join(__dirname, "..", "data", "nm-locks.json");
const store = createStore(LOCKS_FILE);

function asMap() {
  return {
    set(k, v)    { store.set(k, v); return this; },
    get(k)       { return store.get(k); },
    has(k)       { return store.has(k); },
    delete(k)    { return store.delete(k); },
    clear()      { store.clear(); return this; },
    entries()    { return store.entries(); },
    keys()       { return store.keys(); },
    values()     { return store.values(); },
    forEach(cb)  { for (const [k, v] of store.entries()) cb(v, k, this); },
    get size()   { return store.size(); }
  };
}

function loadLocks() { store.load(); return asMap(); }
function saveLocks() { store.flushSync(); }
function getLocks()  { if (!global.nameLocks) global.nameLocks = asMap(); return global.nameLocks; }
function setLock(threadID, name) { store.set(threadID, name); store.flushSync(); }
function clearLock(threadID)     { const had = store.delete(threadID); store.flushSync(); return had; }
function getLock(threadID)       { return store.get(threadID) || null; }
function flush()                 { store.flushSync(); }

module.exports = {
  LOCKS_FILE,
  loadLocks,
  saveLocks,
  getLocks,
  setLock,
  clearLock,
  getLock,
  flush,
  _store: store
};
