"use strict";

/**
 * Labyrinth Session Store
 * =======================
 * Persists Double Ratchet session state per threadID to disk.
 * Each session is JSON-serialised and saved to the session file.
 */

const fs   = require("fs-extra");
const path = require("path");
const DR   = require("./DoubleRatchet");

function _log(msg) {
  try {
    if (global.loggeryuki) {
      global.loggeryuki.log([
        { message: "[ LABYRINTH-SESSION ]: ", color: ["red", "cyan"] },
        { message: msg, color: "white" }
      ]);
      return;
    }
  } catch (_) {}
  console.log("[LABYRINTH-SESSION]", msg);
}

class SessionStore {
  constructor(filePath) {
    this._file     = filePath || path.join(process.cwd(), "data", "labyrinth-sessions.json");
    this._sessions = {};      // threadID → DR state
    this._pending  = {};      // threadID → { ikAPub, ekAPub, opkId } (awaiting receiver init)
    this._dirty    = false;
    this._saveTimer = null;
  }

  async init() {
    await fs.ensureDir(path.dirname(this._file));
    try {
      if (await fs.pathExists(this._file)) {
        const raw = await fs.readJSON(this._file);
        for (const [tid, s] of Object.entries(raw.sessions || {})) {
          this._sessions[tid] = DR.deserializeState(s);
        }
        this._pending = raw.pending || {};
        _log(`Sessions loaded — ${Object.keys(this._sessions).length} active session(s).`);
      }
    } catch (e) {
      _log("Session load error: " + (e.message || e));
    }
  }

  has(threadID) {
    return !!this._sessions[String(threadID)];
  }

  get(threadID) {
    return this._sessions[String(threadID)] || null;
  }

  set(threadID, state) {
    this._sessions[String(threadID)] = state;
    this._scheduleSave();
  }

  delete(threadID) {
    delete this._sessions[String(threadID)];
    delete this._pending[String(threadID)];
    this._scheduleSave();
  }

  setPending(threadID, initData) {
    this._pending[String(threadID)] = initData;
    this._scheduleSave();
  }

  getPending(threadID) {
    return this._pending[String(threadID)] || null;
  }

  clearPending(threadID) {
    delete this._pending[String(threadID)];
    this._scheduleSave();
  }

  _scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._flush().catch(() => {});
    }, 2000);
  }

  async _flush() {
    const out = {
      version: 1,
      sessions: {},
      pending:  this._pending
    };
    for (const [tid, st] of Object.entries(this._sessions)) {
      out.sessions[tid] = DR.serializeState(st);
    }
    await fs.writeJSON(this._file, out, { spaces: 2 });
  }

  // Prune expired skipped keys across all sessions
  pruneAll() {
    for (const st of Object.values(this._sessions)) {
      DR.pruneSkipped(st);
    }
    this._scheduleSave();
  }
}

module.exports = SessionStore;
