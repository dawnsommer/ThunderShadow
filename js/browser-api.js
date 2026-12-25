(() => {
  "use strict";

  const DB_NAME = "ThunderShadowBrowserDB";
  const DB_VERSION = 1;
  const ACTIVE_DB_KEY = "thundershadow:active-browser-db:v1";
  const STORAGE_RECOVERY_KEY = "thundershadow:storage-recovery:v1";
  const DB_OPEN_TIMEOUT_MS = 3500;
  const DB_TX_TIMEOUT_MS = 6500;
  const EMERGENCY_STORAGE_KEY = "thundershadow:emergency-storage:v1";
  const EMERGENCY_STORE_PREFIX = "thundershadow:emergency-store:v1:";
  let emergencyStorage = (() => { try { return localStorage.getItem(EMERGENCY_STORAGE_KEY) === "1"; } catch { return false; } })();
  let cachedDb = null;
  let cachedDbName = null;
  let activeDbName = (() => {
    try { return localStorage.getItem(ACTIVE_DB_KEY) || DB_NAME; } catch { return DB_NAME; }
  })();
  const STORES = { forms: "forms", rules: "rules", settings: "settings", backups: "backups", meta: "meta" };
  const BACKUP_VERSION = 7;
  const SCHEMA_VERSION = 1;
  const BACKUP_RETENTION = 14;
  const BACKUP_INTERVAL_HOURS = 24;
  const MAX_FORM_LENGTH = 1000;
  const MAX_ENTRY_NUMBER = 2147483647;
  const ZOOM_LEVELS = new Set([80, 85, 90, 95, 100, 105, 110, 115, 120]);
  const DEFAULT_REVIEW_INTERVALS = Object.freeze({ again: 1, hard: 3, good: 7, easy: 30 });
  const DEFAULT_REVIEW_SHORTCUTS = Object.freeze({ again: "1", hard: "2", good: "3", easy: "4", quickGood: "Space" });
  const ERROR_CODES = new Set(["1", "2", "3", "4", "5", "6", "7"]);
  const { PATTERNS, SPEED_FLAGS, PATTERN_VALUES, SPEED_VALUES, canonicalPattern, canonicalSpeedFlags, canonicalNoteKind, noteIdFor, normalizeExamItem } = window.ThunderShadowReasoning;
  const { calculateAnalytics, findRuleDuplicates, nextReviewSchedule, normalizedRuleText } = window.ThunderShadowAnalytics;
  const PATTERN_LABELS = new Map(PATTERNS.map((item) => [item.value, `${item.code} — ${item.label}`]));
  const SPEED_LABELS = new Map(SPEED_FLAGS.map((item) => [item.value, `${item.code} — ${item.label}`]));
  const restorePreviews = new Map();
  let scheduledBackupChecked = false;
  let scheduledBackupQueued = false;
  let logRulesReady = false;
  let logRulesError = "";
  let dataWork = Promise.resolve();
  const queueDataWork = (work) => { const result = dataWork.then(work); dataWork = result.catch(() => {}); return result; };
  const thunderShadowId = (id) => id ? `thundershadow:${id}` : "";
  const BACKUP_METADATA_KEY = "thundershadow:backup-metadata:v1";

  const nowISO = () => new Date().toISOString();
  const uuid = () => (window.ThunderShadowUUID ? window.ThunderShadowUUID() : crypto.randomUUID());
  const deepClone = (value) => value == null ? value : structuredClone(value);
  const jsonBytes = (value) => new TextEncoder().encode(JSON.stringify(value, null, 2));
  const byteLength = (value) => jsonBytes(value).byteLength;

  function activateEmergencyStorage(reason) {
    if (!emergencyStorage) {
      emergencyStorage = true;
      try {
        localStorage.setItem(EMERGENCY_STORAGE_KEY, "1");
        localStorage.setItem(STORAGE_RECOVERY_KEY, JSON.stringify({
          active: true,
          mode: "localStorage-emergency",
          previousDbName: activeDbName,
          reason: String(reason?.message || reason || "IndexedDB is unavailable in this browser profile."),
          activatedAt: nowISO()
        }));
        // The fallback starts from its own local state. Force Drive to rebuild its
        // file index on reconnect, but do not fabricate deletion tombstones.
        localStorage.removeItem("thundershadow:drive-remote-index");
        // Preserve the lightweight forms cache used by the UI if IndexedDB dies
        // before Drive is reconnected. This is best-effort and never deletes the
        // original IndexedDB database.
        const emergencyFormsKey = emergencyStoreKey(STORES.forms);
        if (!localStorage.getItem(emergencyFormsKey)) {
          try {
            const cachedForms = JSON.parse(localStorage.getItem("thundershadow:cache:forms") || "null")?.value;
            if (Array.isArray(cachedForms) && cachedForms.length) {
              const records = {};
              for (const form of cachedForms) if (form?.id) records[String(form.id)] = form;
              localStorage.setItem(emergencyFormsKey, JSON.stringify(records));
            }
          } catch {}
        }
      } catch {}
      try { cachedDb?.close(); } catch {}
      cachedDb = null; cachedDbName = null;
      window.dispatchEvent(new CustomEvent("thundershadow-storage-emergency", { detail: { reason: String(reason?.message || reason || "IndexedDB unavailable") } }));
    }
    return true;
  }

  function emergencyStoreKey(storeName) { return `${EMERGENCY_STORE_PREFIX}${storeName}`; }
  function emergencyKeyFor(storeName, value) {
    if (storeName === STORES.forms || storeName === STORES.rules) return String(value?.id || "");
    if (storeName === STORES.settings || storeName === STORES.meta) return String(value?.key || "");
    if (storeName === STORES.backups) return String(value?.filename || "");
    return "";
  }
  function readEmergencyStore(storeName) {
    if (storeName === STORES.backups) return {}; // Full snapshots are disabled in emergency mode.
    try {
      const value = JSON.parse(localStorage.getItem(emergencyStoreKey(storeName)) || "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch { return {}; }
  }
  function writeEmergencyStore(storeName, records) {
    if (storeName === STORES.backups) return;
    try {
      localStorage.setItem(emergencyStoreKey(storeName), JSON.stringify(records || {}));
    } catch (error) {
      const wrapped = new Error("Emergency browser storage is full. Reconnect Google Drive and export/delete old local data before adding more.");
      wrapped.cause = error;
      throw wrapped;
    }
  }
  async function emergencyGet(storeName, key) { return deepClone(readEmergencyStore(storeName)[String(key)] ?? undefined); }
  async function emergencyGetAll(storeName) { return Object.values(readEmergencyStore(storeName)).map(deepClone); }
  async function emergencyGetAllKeys(storeName) { return Object.keys(readEmergencyStore(storeName)); }
  async function emergencyPut(storeName, value) {
    if (storeName === STORES.backups) return value;
    const key = emergencyKeyFor(storeName, value);
    if (!key) throw new Error(`Emergency storage could not determine a key for ${storeName}.`);
    const records = readEmergencyStore(storeName); records[key] = deepClone(value); writeEmergencyStore(storeName, records); return key;
  }
  async function emergencyDelete(storeName, key) { const records = readEmergencyStore(storeName); delete records[String(key)]; writeEmergencyStore(storeName, records); }
  async function emergencyClear(storeName) { writeEmergencyStore(storeName, {}); }

  function markRecoveryDatabase(reason) {
    const previous = activeDbName;
    const recoveryName = `${DB_NAME}_recovery_${Date.now()}`;
    activeDbName = recoveryName;
    try {
      localStorage.setItem(ACTIVE_DB_KEY, recoveryName);
      localStorage.setItem(STORAGE_RECOVERY_KEY, JSON.stringify({
        active: true,
        previousDbName: previous,
        recoveryDbName: recoveryName,
        reason: String(reason?.message || reason || "Browser storage became unresponsive."),
        activatedAt: nowISO()
      }));
      // A recovery database begins empty. Do not carry a stale local dirty-state or
      // cached Drive file index into it; the next Google connection must rebuild
      // state from Drive rather than treating the empty recovery DB as authoritative.
      localStorage.removeItem("thundershadow:cloud-dirty-state");
      localStorage.removeItem("thundershadow:drive-remote-index");
    } catch {}
    try { cachedDb?.close(); } catch {}
    cachedDb = null;
    cachedDbName = null;
    window.dispatchEvent(new CustomEvent("thundershadow-storage-recovered", { detail: { previousDbName: previous, recoveryDbName: recoveryName } }));
    return recoveryName;
  }

  function openDbNamed(name) {
    if (cachedDb && cachedDbName === name) return Promise.resolve(cachedDb);
    return new Promise((resolve, reject) => {
      let settled = false;
      const request = indexedDB.open(name, DB_VERSION);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`Browser storage open timed out (${name}).`));
      }, DB_OPEN_TIMEOUT_MS);
      const finish = (fn, value) => {
        if (settled) {
          if (fn === resolve && value) { try { value.close(); } catch {} }
          return;
        }
        settled = true; clearTimeout(timer); fn(value);
      };
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORES.forms)) db.createObjectStore(STORES.forms, { keyPath: "id" });
        if (!db.objectStoreNames.contains(STORES.rules)) db.createObjectStore(STORES.rules, { keyPath: "id" });
        if (!db.objectStoreNames.contains(STORES.settings)) db.createObjectStore(STORES.settings, { keyPath: "key" });
        if (!db.objectStoreNames.contains(STORES.backups)) db.createObjectStore(STORES.backups, { keyPath: "filename" });
        if (!db.objectStoreNames.contains(STORES.meta)) db.createObjectStore(STORES.meta, { keyPath: "key" });
      };
      request.onblocked = () => finish(reject, new Error(`Browser storage is blocked by another page or stale connection (${name}).`));
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { try { db.close(); } catch {} if (cachedDb === db) { cachedDb = null; cachedDbName = null; } };
        cachedDb = db; cachedDbName = name;
        finish(resolve, db);
      };
      request.onerror = () => finish(reject, request.error || new Error("Could not open browser storage."));
    });
  }

  async function openDb({ allowRecovery = true } = {}) {
    if (emergencyStorage) return null;
    try {
      return await openDbNamed(activeDbName);
    } catch (error) {
      if (!allowRecovery) { activateEmergencyStorage(error); return null; }
      try {
        const recoveryName = markRecoveryDatabase(error);
        return await openDbNamed(recoveryName);
      } catch (recoveryError) {
        activateEmergencyStorage(recoveryError);
        return null;
      }
    }
  }

  async function withStore(storeName, mode, operation, allowRetry = true) {
    const db = await openDb();
    if (!db || emergencyStorage) throw new Error("IndexedDB is unavailable; emergency storage should handle this operation.");
    try {
      return await new Promise((resolve, reject) => {
        let settled = false;
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { tx.abort(); } catch {}
          reject(new Error(`Browser storage transaction timed out (${storeName}).`));
        }, DB_TX_TIMEOUT_MS);
        const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
        let request;
        try { request = operation(store); }
        catch (error) { finish(reject, error); return; }
        if (request && typeof request.onsuccess !== "undefined") {
          request.onsuccess = () => finish(resolve, request.result);
          request.onerror = () => finish(reject, request.error || tx.error || new Error("Storage operation failed."));
        } else {
          tx.oncomplete = () => finish(resolve, request);
        }
        tx.onerror = () => finish(reject, tx.error || new Error("Storage transaction failed."));
        tx.onabort = () => finish(reject, tx.error || new Error("Storage transaction was aborted."));
      });
    } catch (error) {
      if (!allowRetry || activeDbName !== DB_NAME) throw error;
      markRecoveryDatabase(error);
      return withStore(storeName, mode, operation, false);
    }
  }

  const get = async (store, key) => { const db = await openDb(); if (!db || emergencyStorage) return emergencyGet(store, key); return withStore(store, "readonly", (s) => s.get(key)); };
  const getAll = async (store) => { const db = await openDb(); if (!db || emergencyStorage) return emergencyGetAll(store); return withStore(store, "readonly", (s) => s.getAll()); };
  const getAllKeys = async (store) => { const db = await openDb(); if (!db || emergencyStorage) return emergencyGetAllKeys(store); return withStore(store, "readonly", (s) => s.getAllKeys()); };
  const put = async (store, value) => { const db = await openDb(); if (!db || emergencyStorage) return emergencyPut(store, deepClone(value)); return withStore(store, "readwrite", (s) => s.put(deepClone(value))); };
  const del = async (store, key) => { const db = await openDb(); if (!db || emergencyStorage) return emergencyDelete(store, key); return withStore(store, "readwrite", (s) => s.delete(key)); };
  const clear = async (store) => { const db = await openDb(); if (!db || emergencyStorage) return emergencyClear(store); return withStore(store, "readwrite", (s) => s.clear()); };

  async function updateRecordAtomically(storeName, key, transform, allowRetry = true) {
    const db = await openDb();
    if (!db || emergencyStorage) {
      const current = await emergencyGet(storeName, key);
      const result = transform(current == null ? null : deepClone(current));
      if (result == null) await emergencyDelete(storeName, key); else await emergencyPut(storeName, result);
      return result;
    }
    try {
      return await new Promise((resolve, reject) => {
        let settled = false;
        const tx = db.transaction(storeName, "readwrite");
        const store = tx.objectStore(storeName);
        const request = store.get(key);
        let result = null;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { tx.abort(); } catch {}
          reject(new Error(`Browser storage transaction timed out (${storeName}).`));
        }, DB_TX_TIMEOUT_MS);
        const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
        request.onerror = () => { try { tx.abort(); } catch {} finish(reject, request.error || new Error("Storage read failed.")); };
        request.onsuccess = () => {
          try {
            result = transform(request.result == null ? null : deepClone(request.result));
            if (result == null) store.delete(key);
            else store.put(deepClone(result));
          } catch (error) {
            try { tx.abort(); } catch {}
            finish(reject, error);
          }
        };
        tx.oncomplete = () => finish(resolve, result);
        tx.onerror = () => finish(reject, tx.error || new Error("Storage transaction failed."));
        tx.onabort = () => finish(reject, tx.error || new Error("Storage transaction was aborted."));
      });
    } catch (error) {
      if (!allowRetry) { activateEmergencyStorage(error); return updateRecordAtomically(storeName, key, transform, false); }
      markRecoveryDatabase(error);
      return updateRecordAtomically(storeName, key, transform, false);
    }
  }

  async function getMeta(key, fallback = null) {
    const record = await get(STORES.meta, key).catch(() => null);
    return record?.value ?? fallback;
  }
  async function setMeta(key, value) { await put(STORES.meta, { key, value }); return value; }
  async function getSetting(key, fallback = null) {
    const record = await get(STORES.settings, key).catch(() => null);
    return record?.value ?? fallback;
  }
  async function setSetting(key, value) { await put(STORES.settings, { key, value, updatedAt: nowISO() }); return value; }

  function normalizeReviewIntervals(input, strict = false) {
    const source = input && typeof input === "object" ? input : {};
    const output = {};
    for (const [key, fallback] of Object.entries(DEFAULT_REVIEW_INTERVALS)) {
      const value = Number(source[key]);
      if (Number.isInteger(value) && value >= 1 && value <= 3650) output[key] = value;
      else if (strict) throw new Error(`${key[0].toUpperCase()}${key.slice(1)} must be 1–3650 days.`);
      else output[key] = fallback;
    }
    return output;
  }

  function normalizeReviewShortcuts(input, strict = false) {
    const source = input && typeof input === "object" ? input : {};
    const output = {};
    for (const [key, fallback] of Object.entries(DEFAULT_REVIEW_SHORTCUTS)) {
      const raw = String(source[key] ?? fallback);
      const value = raw === " " || raw.toLowerCase() === "space" ? "Space" : raw.toLowerCase();
      if (/^[a-z0-9]$/.test(value) || value === "Space" || (key === "quickGood" && value === "none")) output[key] = value;
      else if (strict) throw new Error("Use one letter, one number, or Space for each shortcut.");
      else return { ...DEFAULT_REVIEW_SHORTCUTS };
    }
    const keys = Object.values(output).filter((value) => value !== "none");
    if (new Set(keys).size !== keys.length) {
      if (strict) throw new Error("Each review shortcut must use a different key.");
      return { ...DEFAULT_REVIEW_SHORTCUTS };
    }
    return output;
  }

  function blankEntry(number) {
    return { number, entryNumber: number, originalQuestionNumber: null, errorCode: "", pattern: "", speedFlags: [], reasoningNote: "", manualRule: "", noteKind: "clinical", examItem: "", deleted: false, createdAt: null, updatedAt: null, revision: 0 };
  }

  function isLogged(entry) {
    return Boolean(entry && !entry.deleted && (entry.errorCode || entry.pattern || entry.reasoningNote?.trim() || entry.manualRule?.trim() || entry.speedFlags?.length));
  }

  function normalizeEntry(input, number = Number(input?.entryNumber || input?.number || 1)) {
    const rawPattern = typeof input?.pattern === "string" ? input.pattern : "";
    const pattern = canonicalPattern(rawPattern);
    const rawSpeed = Array.isArray(input?.speedFlags) ? input.speedFlags : [];
    const speedFlags = canonicalSpeedFlags(rawSpeed, rawPattern).filter((value) => SPEED_VALUES.has(value));
    const errorCode = typeof input?.errorCode === "string" && ERROR_CODES.has(input.errorCode) ? input.errorCode : "";
    const reasoningNote = String(input?.reasoningNote ?? input?.manualRule ?? "").slice(0, 12000);
    return {
      ...blankEntry(number),
      ...deepClone(input || {}),
      number,
      entryNumber: number,
      originalQuestionNumber: input?.originalQuestionNumber ?? null,
      errorCode,
      pattern: PATTERN_VALUES.has(pattern) ? pattern : "",
      speedFlags: [...new Set(speedFlags)],
      reasoningNote,
      noteKind: canonicalNoteKind(input?.noteKind, pattern),
      manualRule: reasoningNote,
      examItem: normalizeExamItem(input?.examItem) || "",
      ruleId: typeof input?.ruleId === "string" ? input.ruleId : null,
      ruleSyncIdentity: typeof input?.ruleSyncIdentity === "string" ? input.ruleSyncIdentity : null,
      ruleSyncText: typeof input?.ruleSyncText === "string" ? input.ruleSyncText : null,
      ThunderShadowID: thunderShadowId(input?.ruleId),
      deleted: Boolean(input?.deleted),
      revision: Number.isSafeInteger(input?.revision) && input.revision >= 0 ? input.revision : 0,
      createdAt: typeof input?.createdAt === "string" ? input.createdAt : null,
      updatedAt: typeof input?.updatedAt === "string" ? input.updatedAt : null
    };
  }

  function normalizeForm(input, existing = null) {
    if (!input || typeof input !== "object") throw new Error("Form payload must be an object.");
    const id = String(existing?.id || input.id || "").trim();
    if (!id || id.length > 128) throw new Error("Form id is invalid.");
    const name = String(input.name ?? existing?.name ?? "").trim();
    if (!name || name.length > 80) throw new Error("Form name must contain 1–80 characters.");
    const subject = String(input.subject ?? existing?.subject ?? "").trim().slice(0, 80);
    const examType = String(input.examType ?? existing?.examType ?? "").trim().slice(0, 80);
    const date = String(input.date ?? existing?.date ?? nowISO().slice(0, 10));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Date must use YYYY-MM-DD format.");
    // An explicit null means "no total set". Only legacy shapes without the field fall back to the
    // questionCount alias, which is stored as 1 for such forms and must not become a real total.
    let originalFormLength = Object.prototype.hasOwnProperty.call(input || {}, "originalFormLength") ? input.originalFormLength : (input.questionCount ?? existing?.originalFormLength ?? null);
    if (originalFormLength === "" || originalFormLength == null) originalFormLength = null;
    else {
      originalFormLength = Number(originalFormLength);
      if (!Number.isInteger(originalFormLength) || originalFormLength < 1 || originalFormLength > MAX_FORM_LENGTH) throw new Error("Original form length must be 1–1000.");
    }
    let expectedScreenshotCount = input.expectedScreenshotCount ?? existing?.expectedScreenshotCount ?? null;
    if (expectedScreenshotCount === "" || expectedScreenshotCount == null) expectedScreenshotCount = null;
    else {
      expectedScreenshotCount = Number(expectedScreenshotCount);
      if (!Number.isInteger(expectedScreenshotCount) || expectedScreenshotCount < 0 || expectedScreenshotCount > MAX_FORM_LENGTH) throw new Error("Expected screenshot count must be 0–1000.");
    }
    const sourceEntries = input.entries ?? input.questions ?? existing?.entries ?? [];
    const entries = Array.isArray(sourceEntries) ? sourceEntries.map((entry, index) => normalizeEntry(entry, Number(entry?.entryNumber || entry?.number || index + 1))).sort((a, b) => a.entryNumber - b.entryNumber) : [];
    for (const entry of entries) entry.noteId = noteIdFor(id, entry.entryNumber);
    const maxFromEntries = entries.length ? Math.max(...entries.map((entry) => entry.entryNumber)) : 0;
    const maxEntryNumber = Math.max(Number(existing?.maxEntryNumber || 0), Number(input.maxEntryNumber || 0), maxFromEntries);
    const currentEntry = Math.max(1, Number(input.currentEntry ?? input.currentQuestion ?? existing?.currentEntry ?? entries.at(-1)?.entryNumber ?? 1));
    const createdAt = existing?.createdAt || input.createdAt || nowISO();
    const updatedAt = input.updatedAt || nowISO();
    const revision = Number.isSafeInteger(input.revision) && input.revision >= 0 ? input.revision : Number(existing?.revision || 0);
    return {
      id, name, subject, examType, date, originalFormLength, expectedScreenshotCount,
      questionCount: originalFormLength || 1, currentQuestion: currentEntry, currentEntry,
      finished: Boolean(input.finished ?? input.isFinished ?? existing?.finished), maxEntryNumber,
      createdAt, updatedAt, revision, entries, questions: entries
    };
  }

  function normalizeRule(input, existing = null) {
    if (!input || typeof input !== "object") throw new Error("Rule payload must be an object.");
    const id = String(existing?.id || input.id || uuid());
    const pattern = canonicalPattern(input.pattern ?? existing?.pattern ?? "");
    const noteKind = canonicalNoteKind(input.noteKind ?? existing?.noteKind, pattern);
    if (pattern && !PATTERN_VALUES.has(pattern)) throw new Error("Canonical rule pattern is not recognized.");
    const ruleText = String(input.ruleText ?? existing?.ruleText ?? "").trim();
    if (!ruleText || ruleText.length > 12000) throw new Error("Rule text must contain 1–12000 characters.");
    const statuses = new Set(["new", "active", "improving", "mastered", "archived"]);
    const status = String(input.status ?? existing?.status ?? "new");
    if (!statuses.has(status)) throw new Error("Rule status is not recognized.");
    const notes = String(input.notes ?? existing?.notes ?? "").slice(0, 12000);
    const createdAt = existing?.createdAt || input.createdAt || nowISO();
    return {
      id, ThunderShadowID: thunderShadowId(id), pattern, noteKind, patternLabel: PATTERN_LABELS.get(pattern) || "No pattern", ruleText,
      sourceFormName: input.sourceFormName ?? existing?.sourceFormName ?? null,
      sourceNoteId: input.sourceNoteId ?? existing?.sourceNoteId ?? null,
      metadataVersion: Number(input.metadataVersion ?? existing?.metadataVersion ?? 0),
      sourceFormId: input.sourceFormId ?? existing?.sourceFormId ?? null,
      sourceQuestionNumber: input.sourceQuestionNumber ?? existing?.sourceQuestionNumber ?? null,
      status, notes, nextReviewAt: input.nextReviewAt ?? existing?.nextReviewAt ?? nowISO().slice(0, 10),
      successfulReviews: Number(input.successfulReviews ?? existing?.successfulReviews ?? 0) || 0,
      aliases: Array.isArray(input.aliases) ? deepClone(input.aliases) : deepClone(existing?.aliases || []),
      reviewHistory: Array.isArray(input.reviewHistory) ? deepClone(input.reviewHistory) : deepClone(existing?.reviewHistory || []),
      createdAt, updatedAt: input.updatedAt ?? existing?.updatedAt ?? nowISO()
    };
  }

  function formSort(forms) { return forms.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))); }
  async function allForms() { return formSort((await getAll(STORES.forms)).map((form) => normalizeForm(form, form))); }
  async function allStoredRules() { return (await getAll(STORES.rules)).map((rule) => normalizeRule(rule, rule)); }

  function ruleIdentity(item) {
    const kind = canonicalNoteKind(item.noteKind, item.pattern);
    return `${kind}\n${canonicalPattern(item.pattern)}\n${normalizedRuleText(item.ruleText ?? item.reasoningNote)}`;
  }

  // Canonical rules are materialized from authored notes, never from blank/error-
  // only entries. Existing rule IDs, review history, suspension and wording edits
  // remain authoritative. Persist the binding so later note edits keep their ID.
  async function synchronizeLogRules({ formIds = null, notify = true, safety = false } = {}) {
    const forms = formIds ? (await Promise.all(formIds.map((id) => get(STORES.forms, id)))).filter(Boolean).map((form) => normalizeForm(form, form)) : await allForms();
    const rules = (await allStoredRules()).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id));
    const deleted = (await tombstones()).rules;
    const byId = new Map(rules.map((rule) => [rule.id, rule]));
    const identities = new Map(), aliases = new Map(), sources = new Map();
    const indexRule = (rule) => {
      if (!identities.has(ruleIdentity(rule))) identities.set(ruleIdentity(rule), rule.id);
      for (const alias of rule.aliases) {
        if (!identities.has(ruleIdentity(alias))) identities.set(ruleIdentity(alias), rule.id);
        if (!aliases.has(ruleIdentity(alias))) aliases.set(ruleIdentity(alias), rule.id);
      }
      if (rule.sourceFormId && rule.sourceQuestionNumber) sources.set(noteIdFor(rule.sourceFormId, rule.sourceQuestionNumber), rule.id);
    };
    rules.forEach(indexRule);
    const scope = formIds ? new Set(formIds) : null;
    const pending = forms.filter((form) => !scope || scope.has(form.id));
    if (safety && !emergencyStorage && pending.some((form) => form.entries.some((entry) => !entry.deleted && entry.reasoningNote.trim() && !entry.ruleId)) && !await getMeta("automatic_rules_v1", false)) {
      await createSnapshot("safety-before-auto-rules");
    }
    const changedRules = new Set(), changedForms = new Set();
    for (const form of pending) {
      const links = new Map();
      for (const entry of form.entries) {
        if (entry.deleted || !entry.reasoningNote.trim()) continue;
        const identity = ruleIdentity(entry), noteId = noteIdFor(form.id, entry.entryNumber);
        const generatedId = `log:${encodeURIComponent(form.id)}:entry-${entry.entryNumber}`;
        let id = entry.ruleId;
        // A deliberate merge can move an old binding to the surviving alias.
        // Otherwise tombstoned rules must not be recreated from their old notes.
        if (deleted[id] || (!id && deleted[generatedId])) {
          id = aliases.get(identity);
          if (!id) {
            // A genuinely rewritten note after deletion is a new card. Never
            // reuse the deleted ID or recreate unchanged historical text.
            if (entry.ruleSyncIdentity && entry.ruleSyncIdentity !== identity && objectTimestamp(entry) > (deleted[entry.ruleId] || deleted[generatedId])) id = `${generatedId}:v${entry.revision}`;
            else continue;
          }
        }
        let rule = byId.get(id);
        if (!rule && !entry.ruleId) rule = byId.get(sources.get(noteId));
        if (!rule) rule = byId.get(identities.get(identity));
        if (!rule) {
          id = id || generatedId;
          if (deleted[id]) continue;
          const createdAt = entry.createdAt || form.createdAt || nowISO();
          const candidate = normalizeRule({ id, ruleText: entry.reasoningNote, noteKind: entry.noteKind, pattern: entry.pattern, status: "active", sourceFormId: form.id, sourceFormName: form.name, sourceQuestionNumber: entry.entryNumber, sourceNoteId: noteId, metadataVersion: 1, createdAt, updatedAt: entry.updatedAt || form.updatedAt || createdAt, nextReviewAt: createdAt.slice(0, 10) });
          rule = normalizeRule(await updateRecordAtomically(STORES.rules, id, (stored) => stored || candidate));
          // A second tab may have deleted the card after our initial read.
          const deletedAt = (await tombstones()).rules[id];
          if (deletedAt && objectTimestamp(rule) <= deletedAt) {
            await updateRecordAtomically(STORES.rules, id, (stored) => stored && objectTimestamp(stored) > deletedAt ? stored : null);
            continue;
          }
          byId.set(id, rule); changedRules.add(id); indexRule(rule);
          if (notify) notifyMutation("rule.from-log", { ruleId: id });
        } else if (entry.ruleId === rule.id && entry.ruleSyncIdentity && (entry.ruleSyncIdentity !== identity || (entry.ruleSyncText != null && entry.ruleSyncText !== entry.reasoningNote))) {
          // Canonical edits in the library don't alter the source note marker;
          // only a subsequent note edit updates the canonical wording/tags.
          const oldParts = entry.ruleSyncIdentity.split("\n");
          const wordingChanged = entry.ruleSyncText != null ? entry.ruleSyncText !== entry.reasoningNote : oldParts.slice(2).join("\n") !== normalizedRuleText(entry.reasoningNote);
          const changes = { ...(wordingChanged ? { ruleText: entry.reasoningNote } : {}), ...(oldParts[0] !== entry.noteKind ? { noteKind: entry.noteKind } : {}), ...(oldParts[1] !== entry.pattern ? { pattern: entry.pattern } : {}) };
          const exactId = identities.get(ruleIdentity({ ...rule, ...changes }));
          if (exactId && exactId !== rule.id) rule = byId.get(exactId);
          else if (objectTimestamp(entry) >= objectTimestamp(rule)) {
            const previousIdentity = ruleIdentity(rule);
            rule = await updateRecordAtomically(STORES.rules, rule.id, (stored) => {
              if (!stored || objectTimestamp(stored) > objectTimestamp(entry)) return stored;
              const prior = normalizeRule(stored, stored);
              // Source bindings retain provenance; don't accumulate an alias
              // for every intermediate autosaved word while the user types.
              return normalizeRule({ ...prior, ...changes, updatedAt: entry.updatedAt || nowISO() }, prior);
            });
            if (!rule) continue;
            byId.set(rule.id, rule); changedRules.add(rule.id);
            if (notify) notifyMutation("rule.from-log", { ruleId: rule.id });
            if (identities.get(previousIdentity) === rule.id) identities.delete(previousIdentity);
            indexRule(rule);
          }
        }
        if (entry.ruleId !== rule.id || entry.ruleSyncIdentity !== identity || entry.ruleSyncText !== entry.reasoningNote) links.set(entry.entryNumber, { ruleId: rule.id, ruleSyncIdentity: identity, noteText: entry.reasoningNote, noteIdentity: identity });
      }
      if (links.size) {
        await updateRecordAtomically(STORES.forms, form.id, (stored) => {
          if (!stored) return stored;
          const live = normalizeForm(stored, stored);
          live.entries = live.entries.map((entry) => {
            const link = links.get(entry.entryNumber);
            return link && !entry.deleted && entry.reasoningNote === link.noteText && ruleIdentity(entry) === link.noteIdentity ? { ...entry, ruleId: link.ruleId, ruleSyncIdentity: link.ruleSyncIdentity, ruleSyncText: link.noteText, ThunderShadowID: thunderShadowId(link.ruleId) } : entry;
          });
          live.questions = live.entries;
          return live;
        });
        changedForms.add(form.id);
        if (notify) notifyMutation("form.rule-links", { formId: form.id });
      }
    }
    if (safety && (changedForms.size || changedRules.size)) await setMeta("automatic_rules_v1", true);
  }

  async function reconcileSavedForm(formId, kind, detail) {
    try { await synchronizeLogRules({ formIds: [formId] }); }
    catch (error) { logRulesReady = false; reportLogRuleError(error); }
    finally {
      // Even if derivative rule storage fails, the authored note is already
      // durable and must remain dirty for cloud/backup recovery.
      notifyMutation(kind, detail);
    }
  }

  function reportLogRuleError(error) {
    const message = String(error?.message || "Automatic rule storage is unavailable.");
    if (message !== logRulesError) window.dispatchEvent(new CustomEvent("thundershadow-rule-storage-error", { detail: { message } }));
    logRulesError = message;
  }

  function ruleOccurrences(rule, forms) {
    const identities = new Set([ruleIdentity(rule), ...(rule.aliases || []).map(ruleIdentity)]);
    const matches = [];
    for (const form of forms) {
      for (const entry of form.entries || []) {
        if (entry.deleted || !String(entry.reasoningNote || "").trim()) continue;
        const directSource = form.id === rule.sourceFormId && entry.entryNumber === Number(rule.sourceQuestionNumber);
        const sourceTextMatches = [rule.ruleText, ...(rule.aliases || []).map((alias) => alias.ruleText)].some((text) => normalizedRuleText(text) === normalizedRuleText(entry.reasoningNote));
        if (entry.ruleId === rule.id || (!entry.ruleId && ((directSource && sourceTextMatches) || identities.has(ruleIdentity(entry))))) {
          matches.push({ formId: form.id, formName: form.name, date: form.date, noteId: noteIdFor(form.id, entry.entryNumber), questionNumber: entry.entryNumber, entryNumber: entry.entryNumber });
        }
      }
    }
    return matches.sort((a, b) => a.date.localeCompare(b.date) || a.entryNumber - b.entryNumber);
  }

  async function hydrateRule(rawRule, forms = null) {
    const rule = normalizeRule(rawRule, rawRule);
    const all = forms || await allForms();
    const occurrences = ruleOccurrences(rule, all);
    const sourceForm = all.find((form) => form.id === rule.sourceFormId);
    const sourceEntry = sourceForm?.entries.find((entry) => entry.entryNumber === Number(rule.sourceQuestionNumber));
    const source = sourceEntry ? { formId: sourceForm.id, formName: sourceForm.name, entryNumber: sourceEntry.entryNumber, noteId: noteIdFor(sourceForm.id, sourceEntry.entryNumber) } : (!rule.sourceFormId ? occurrences[0] : null);
    return {
      ...rule, sourceFormId: rule.sourceFormId || source?.formId || null,
      sourceQuestionNumber: rule.sourceQuestionNumber || source?.entryNumber || null,
      sourceFormName: source?.formName || sourceForm?.name || rule.sourceFormName || null,
      sourceNoteId: source?.noteId || rule.sourceNoteId || (rule.sourceFormId && rule.sourceQuestionNumber ? noteIdFor(rule.sourceFormId, rule.sourceQuestionNumber) : null),
      occurrenceCount: occurrences.length,
      firstSeen: occurrences[0]?.date || String(rule.createdAt || nowISO()).slice(0, 10),
      lastSeen: occurrences.at(-1)?.date || String(rule.createdAt || nowISO()).slice(0, 10),
      occurrences
    };
  }

  async function allHydratedRules() {
    const forms = await allForms();
    const stored = await allStoredRules();
    const hydrated = [];
    for (const rule of stored) hydrated.push(await hydrateRule(rule, forms));
    return hydrated.sort((a, b) => (a.status === "archived") - (b.status === "archived") || String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  }

  async function duplicateMatches(candidate, rules = null, excludeId = null) {
    const hydrated = rules || await allHydratedRules();
    const comparisons = hydrated.filter((rule) => !excludeId || rule.id !== excludeId).flatMap((rule) => [rule, ...(rule.aliases || []).map((alias) => ({ ...rule, noteKind: canonicalNoteKind(alias.noteKind, alias.pattern), pattern: canonicalPattern(alias.pattern), ruleText: alias.ruleText }))]);
    const matches = findRuleDuplicates(candidate, comparisons);
    const unique = (items) => [...new Map(items.map((item) => [item.id, item])).values()];
    return { exact: unique(matches.exact), near: unique(matches.near) };
  }

  async function noteUpgradeStatus() {
    const forms = await getAll(STORES.forms), rules = await getAll(STORES.rules);
    const entries = forms.flatMap((form) => form.entries || form.questions || []).filter((entry) => String(entry.reasoningNote ?? entry.manualRule ?? "").trim() && (!entry.noteId || !["clinical", "reasoning"].includes(entry.noteKind))).length;
    return { entries, rules: rules.filter((rule) => !rule.metadataVersion).length };
  }

  async function upgradeNoteMetadata() {
    const pending = await noteUpgradeStatus();
    if (!pending.entries && !pending.rules) return { entries: 0, rules: 0 };
    const safety = emergencyStorage ? null : await createSnapshot("safety");
    let entriesUpdated = 0, rulesUpdated = 0;
    for (const raw of await getAll(STORES.forms)) {
      let changed = false;
      await updateRecordAtomically(STORES.forms, raw.id, (stored) => {
        if (!stored) return null;
        const original = stored.entries || stored.questions || [];
        const form = normalizeForm(stored, stored);
        for (const entry of form.entries) {
          const old = original.find((item) => Number(item.entryNumber || item.number) === entry.entryNumber);
          if (String(entry.reasoningNote || "").trim() && (!old?.noteId || !["clinical", "reasoning"].includes(old?.noteKind))) {
            entry.updatedAt = nowISO(); entry.revision += 1; entriesUpdated += 1; changed = true;
          }
        }
        if (!changed) return stored;
        form.updatedAt = nowISO(); form.revision += 1;
        return form;
      });
      if (changed) notifyMutation("form.note-metadata", { formId: raw.id });
    }
    const forms = await allForms();
    for (const raw of await getAll(STORES.rules)) {
      let changed = false;
      await updateRecordAtomically(STORES.rules, raw.id, (stored) => {
        if (!stored || stored.metadataVersion) return stored;
        const rule = normalizeRule(stored, stored), matches = ruleOccurrences(rule, forms);
        const source = matches.find((item) => item.formId === rule.sourceFormId && item.entryNumber === Number(rule.sourceQuestionNumber)) || (!rule.sourceFormId ? matches[0] : null);
        if (source) {
          rule.sourceFormId = source.formId; rule.sourceFormName = source.formName;
          rule.sourceQuestionNumber = source.entryNumber; rule.sourceNoteId = source.noteId;
        } else if (rule.sourceFormId && rule.sourceQuestionNumber) { rule.sourceNoteId = noteIdFor(rule.sourceFormId, rule.sourceQuestionNumber); rule.sourceFormName = forms.find((form) => form.id === rule.sourceFormId)?.name || rule.sourceFormName; }
        rule.metadataVersion = 1; rule.updatedAt = nowISO(); changed = true; rulesUpdated += 1;
        return rule;
      });
      if (changed) notifyMutation("rule.note-metadata", { ruleId: raw.id });
    }
    return { entries: entriesUpdated, rules: rulesUpdated, safetyBackup: safety?.filename || null };
  }

  function tsvEscape(value, preserveLines = false) {
    const clean = String(value ?? "").replace(/\t/g, " ");
    return (preserveLines ? clean.replace(/\r\n?|\n/g, "<br>") : clean.replace(/\r?\n/g, " ")).trim();
  }
  function safeFilename(value) {
    const safe = String(value || "ThunderShadow").normalize("NFKD").replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "");
    return safe || "ThunderShadow";
  }
  function formToTsv(form) {
    const headers = ["ThunderShadowID", "Form", "Date", "Entry_Number", "Error_Code", "Rule_Pattern", "Speed_Flags", "Reasoning_Note", "Note_Type", "Form_ID", "Note_ID", "Rule_Text", "Exam_Item"];
    const rows = (form.entries || []).filter(isLogged).sort((a, b) => a.entryNumber - b.entryNumber).map((entry) => [
      entry.exportRule ? thunderShadowId(entry.exportRule.id) : "", form.name, form.date, entry.entryNumber, entry.errorCode, PATTERN_LABELS.get(entry.pattern) || "",
      (entry.speedFlags || []).map((flag) => SPEED_LABELS.get(flag) || flag).join(" | "), tsvEscape(entry.reasoningNote, true), entry.noteKind === "reasoning" ? "Broad Pattern" : "Clinical Pattern", form.id, noteIdFor(form.id, entry.entryNumber), tsvEscape(entry.exportRule?.ruleText || "", true), entry.examItem || ""
    ].map((value, index) => [7, 11].includes(index) ? value : tsvEscape(value)).map(ankiTsvCell).join("\t"));
    return [headers.join("\t"), ...rows].join("\n");
  }
  function allFormsToTsv(forms) { return [formToTsv({ entries: [] }), ...forms.flatMap((form) => formToTsv(form).split("\n").slice(1))].join("\n"); }
  async function formsForExport(forms) {
    const byId = new Map((await allStoredRules()).map((rule) => [rule.id, rule]));
    return forms.map((form) => ({ ...form, entries: form.entries.map((entry) => ({ ...entry, exportRule: entry.reasoningNote.trim() ? byId.get(entry.ruleId) : null })) }));
  }
  function activeRulesTsv(rules) {
    const headers = ["ThunderShadowID", "Rule_ID", "Canonical_Pattern", "Rule_Text", "Status", "Occurrence_Count", "First_Seen", "Last_Seen", "Next_Review", "Notes", "Note_Type", "Source_Form_ID", "Source_Form", "Source_Entry", "Source_Note_ID", "All_Sources"];
    const rows = rules.filter((rule) => rule.status !== "archived").map((rule) => [thunderShadowId(rule.id), rule.id, rule.patternLabel, rule.ruleText, rule.status, rule.occurrenceCount, rule.firstSeen, rule.lastSeen, rule.nextReviewAt || "", rule.notes, rule.noteKind === "reasoning" ? "Broad Pattern" : "Clinical Pattern", rule.sourceFormId, rule.sourceFormName, rule.sourceQuestionNumber, rule.sourceNoteId, JSON.stringify(rule.occurrences || [])].map((value) => ankiTsvCell(tsvEscape(value))).join("\t"));
    return [headers.join("\t"), ...rows].join("\n");
  }
  function ankiHtml(value) {
    return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\r\n?|\n/g, "<br>").replace(/\t/g, "&#9;");
  }
  function ankiTsvCell(value) {
    const text = String(value ?? "");
    return /["\t\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }
  function ankiSourceLabel(source) {
    const name = source.formName || source.sourceFormName;
    const entry = source.entryNumber || source.questionNumber || source.sourceQuestionNumber;
    return name ? `${name}${entry ? ` · Entry ${entry}` : ""}` : "Source unavailable";
  }
  function activeRulesAnkiTsv(rules) {
    const active = rules.filter((rule) => rule.status !== "archived");
    if (!active.length) throw new Error("No active saved rules to export. Save rules in the Rule Library or resume suspended rules first.");
    // The first field is a stable external ID. Anki recommends this over
    // assigning our own values to its internal GUID; Front/Back stay unchanged.
    const headers = ["#separator:Tab", "#html:true", "#notetype:ThunderShadow Basic", "#tags column:4", "#columns:ThunderShadowID\tFront\tBack\tTags"];
    const tagPart = (value) => String(value || "").normalize("NFKC").replace(/[^\p{L}\p{N}_-]+/gu, "_").replace(/^_+|_+$/g, "");
    const rows = active.map((rule) => {
      const kind = rule.noteKind === "reasoning" ? "Broad Pattern" : "Clinical Pattern";
      const pattern = PATTERNS.find((item) => item.value === rule.pattern);
      const back = [];
      if (String(rule.notes || "").trim()) back.push(`<div>${ankiHtml(rule.notes)}</div><br>`);
      back.push(`<div><b>Kind:</b> ${kind}</div>`);
      if (pattern) back.push(`<div><b>Reasoning pattern:</b> ${ankiHtml(rule.patternLabel)}</div>`);
      back.push(`<div><b>Source:</b> ${ankiHtml(ankiSourceLabel(rule))}</div>`);
      const otherSources = (rule.occurrences || []).filter((source) => source.formId !== rule.sourceFormId || Number(source.entryNumber || source.questionNumber) !== Number(rule.sourceQuestionNumber));
      if (otherSources.length) back.push(`<div><b>Also seen in:</b></div><ul>${otherSources.map((source) => `<li>${ankiHtml(ankiSourceLabel(source))}</li>`).join("")}</ul>`);
      const formNames = [rule.sourceFormName, ...(rule.occurrences || []).map((source) => source.formName)];
      const tags = ["ThunderShadow", `ThunderShadow::${kind.replace(/ /g, "_")}`, ...(pattern ? [`ThunderShadow::${pattern.code}`] : []), ...formNames.filter(Boolean).map(tagPart).filter(Boolean).map((name) => `ThunderShadow::Form::${name}`)];
      return [ankiHtml(thunderShadowId(rule.id)), ankiHtml(rule.ruleText), back.join(""), [...new Set(tags)].join(" ")].map(ankiTsvCell).join("\t");
    });
    return [...headers, ...rows].join("\n");
  }
  async function tombstones() {
    const stored = await getMeta("tombstones", { forms: {}, rules: {}, entries: {} });
    return { forms: { ...(stored?.forms || {}) }, rules: { ...(stored?.rules || {}) }, entries: { ...(stored?.entries || {}) } };
  }
  async function markDeleted(kind, id, timestamp = nowISO()) {
    const value = await tombstones();
    const bucket = kind === "form" ? value.forms : kind === "rule" ? value.rules : value.entries;
    if (!bucket[id] || bucket[id] < timestamp) bucket[id] = timestamp;
    await setMeta("tombstones", value);
  }
  async function clearTombstone(kind, id) {
    const value = await tombstones();
    const bucket = kind === "form" ? value.forms : kind === "rule" ? value.rules : value.entries;
    if (bucket[id]) { delete bucket[id]; await setMeta("tombstones", value); }
  }

  async function exportPackage({ includeBrowserSettings = true } = {}) {
    const forms = await allForms();
    const rules = await allHydratedRules();
    const uiScaleRecord = includeBrowserSettings ? await get(STORES.settings, "ui_scale").catch(() => null) : null;
    const reviewIntervalsRecord = includeBrowserSettings ? await get(STORES.settings, "review_intervals").catch(() => null) : null;
    const shortcutsRecord = includeBrowserSettings ? await get(STORES.settings, "review_shortcuts").catch(() => null) : null;
    const settings = includeBrowserSettings ? { uiScale: Number(uiScaleRecord?.value ?? 100) || 100, reviewIntervals: normalizeReviewIntervals(reviewIntervalsRecord?.value), reviewShortcuts: normalizeReviewShortcuts(shortcutsRecord?.value) } : {};
    const settingsUpdatedAt = [uiScaleRecord?.updatedAt || "", reviewIntervalsRecord?.updatedAt || "", shortcutsRecord?.updatedAt || ""].sort().at(-1) || "";
    return { app: "ThunderShadow", version: BACKUP_VERSION, storage: emergencyStorage ? "browser-localstorage-emergency" : "browser-indexeddb", exportedAt: nowISO(), schemaVersion: SCHEMA_VERSION, forms, rules, settings, settingsUpdatedAt, tombstones: await tombstones() };
  }

  function previewPackage(payload) {
    const forms = Array.isArray(payload?.forms) ? payload.forms : [];
    const rules = Array.isArray(payload?.rules) ? payload.rules : [];
    const validForms = forms.filter((form) => form && typeof form === "object");
    const validRules = rules.filter((rule) => rule && typeof rule === "object");
    return { integrity: "verified JSON", schemaVersion: payload?.schemaVersion || 1, counts: { forms: validForms.length, questionLogs: validForms.reduce((sum, form) => sum + (Array.isArray(form.entries) ? form.entries.length : (Array.isArray(form.questions) ? form.questions.length : 0)), 0), rules: validRules.length, reviews: validRules.reduce((sum, rule) => sum + (Array.isArray(rule.reviewHistory) ? rule.reviewHistory.length : 0), 0) } };
  }

  function validateBackupPayload(payload) {
    if (!payload || typeof payload !== "object" || payload.app !== "ThunderShadow" || !Array.isArray(payload.forms)) throw new Error("This is not a valid ThunderShadow backup.");
    if (payload.version != null && ![1, 2, 3, 4, 5, 6, 7].includes(Number(payload.version))) throw new Error(`Backup version ${payload.version} is not supported.`);
    return payload;
  }

  async function replacePackage(payload, { preserveBackups = true } = {}) {
    validateBackupPayload(payload);
    const forms = payload.forms
      .filter((form) => form && typeof form === "object" && form.id)
      .map((form) => {
        const rawEntries = Array.isArray(form.entries) ? form.entries : (Array.isArray(form.questions) ? form.questions : []);
        return normalizeForm({ ...form, entries: rawEntries.filter((entry) => entry && typeof entry === "object").map((entry) => normalizeEntry(entry)) });
      });
    const rules = Array.isArray(payload.rules) ? payload.rules
      .filter((rule) => rule && typeof rule === "object")
      .map((rule) => normalizeRule({ ...rule, pattern: canonicalPattern(rule.pattern), aliases: Array.isArray(rule.aliases) ? rule.aliases : [], reviewHistory: Array.isArray(rule.reviewHistory) ? rule.reviewHistory : [] }, null)) : [];
    await clear(STORES.forms); await clear(STORES.rules);
    for (const form of forms) await put(STORES.forms, form);
    for (const rule of rules) await put(STORES.rules, rule);
    if (payload.settings?.uiScale && ZOOM_LEVELS.has(Number(payload.settings.uiScale))) {
      await put(STORES.settings, { key: "ui_scale", value: Number(payload.settings.uiScale), updatedAt: payload.settingsUpdatedAt || nowISO() });
    }
    if (payload.settings?.reviewIntervals && typeof payload.settings.reviewIntervals === "object") {
      await put(STORES.settings, { key: "review_intervals", value: normalizeReviewIntervals(payload.settings.reviewIntervals), updatedAt: payload.settingsUpdatedAt || nowISO() });
    }
    if (payload.settings?.reviewShortcuts) await put(STORES.settings, { key: "review_shortcuts", value: normalizeReviewShortcuts(payload.settings.reviewShortcuts), updatedAt: payload.settingsUpdatedAt || nowISO() });
    await setMeta("tombstones", { forms: { ...(payload.tombstones?.forms || {}) }, rules: { ...(payload.tombstones?.rules || {}) }, entries: { ...(payload.tombstones?.entries || {}) } });
    if (!preserveBackups) await clear(STORES.backups);
    await synchronizeLogRules({ notify: false });
    logRulesReady = true;
    return { restored: forms.length, rulesRestored: rules.length };
  }

  function objectTimestamp(value) { return String(value?.updatedAt || value?.createdAt || ""); }
  function newer(a, b) { return objectTimestamp(a) >= objectTimestamp(b) ? a : b; }
  function mergeEntries(aEntries = [], bEntries = []) {
    const map = new Map();
    for (const entry of [...aEntries, ...bEntries]) {
      const n = Number(entry.entryNumber || entry.number);
      const normalized = normalizeEntry(entry, n);
      const prior = map.get(n);
      if (!prior || objectTimestamp(normalized) > objectTimestamp(prior) || (objectTimestamp(normalized) === objectTimestamp(prior) && normalized.revision >= prior.revision)) map.set(n, normalized);
    }
    return [...map.values()].sort((a, b) => a.entryNumber - b.entryNumber);
  }
  function mergeForms(a, b, entryTombstones = {}, formId = a?.id || b?.id) {
    if (!a && !b) return null;

    // Cross-device sync can legitimately merge a form that exists on only one
    // device. Older Safari/iOS snapshots can also contain sparse/null records.
    // Normalize each side defensively and never dereference a missing peer.
    const left = a && typeof a === "object" ? normalizeForm(a, a) : null;
    const right = b && typeof b === "object" ? normalizeForm(b, b) : null;
    if (!left && !right) return null;

    const base = deepClone(left && right ? newer(left, right) : (left || right));
    const resolvedFormId = formId || base?.id || left?.id || right?.id || "";
    const entries = mergeEntries(
      left?.entries || left?.questions || [],
      right?.entries || right?.questions || []
    ).filter((entry) => objectTimestamp(entry) > (entryTombstones?.[`${resolvedFormId}:${entry.entryNumber}`] || ""));

    base.entries = entries;
    base.questions = entries;
    const lastEntryNumber = entries.length ? Number(entries[entries.length - 1]?.entryNumber || 0) : 0;
    base.maxEntryNumber = Math.max(
      Number(left?.maxEntryNumber || 0),
      Number(right?.maxEntryNumber || 0),
      lastEntryNumber
    );
    base.revision = Math.max(Number(left?.revision || 0), Number(right?.revision || 0));

    const leftTs = objectTimestamp(left);
    const rightTs = objectTimestamp(right);
    base.updatedAt = leftTs >= rightTs
      ? (left?.updatedAt || left?.createdAt || base.updatedAt || base.createdAt)
      : (right?.updatedAt || right?.createdAt || base.updatedAt || base.createdAt);

    return normalizeForm(base, base);
  }
  function mergeRuleObjects(a, b) {
    if (!a) return deepClone(b);
    if (!b) return deepClone(a);
    const base = deepClone(newer(a, b));
    const aliasMap = new Map();
    for (const alias of [...(a.aliases || []), ...(b.aliases || [])]) aliasMap.set(ruleIdentity(alias), { noteKind: canonicalNoteKind(alias.noteKind, alias.pattern), pattern: canonicalPattern(alias.pattern), ruleText: alias.ruleText });
    const reviewMap = new Map();
    for (const review of [...(a.reviewHistory || []), ...(b.reviewHistory || [])]) reviewMap.set(review.id || `${review.reviewedAt}:${review.response}`, deepClone(review));
    base.aliases = [...aliasMap.values()]; base.reviewHistory = [...reviewMap.values()].sort((x, y) => String(y.reviewedAt || "").localeCompare(String(x.reviewedAt || "")));
    base.successfulReviews = Math.max(Number(a.successfulReviews || 0), Number(b.successfulReviews || 0));
    return base;
  }

  function mergePackage(remotePayload) {
    return queueDataWork(async () => {
      await mergePackageData(remotePayload);
      await synchronizeLogRules({ notify: false });
      logRulesReady = true;
      return exportPackage();
    });
  }
  async function mergePackageData(remotePayload) {
    validateBackupPayload(remotePayload);

    // Cloud sync must never clear/rebuild the live IndexedDB stores. A destructive
    // replace creates a race where a form or note saved while Drive is syncing can
    // disappear when an older merge snapshot is written back. Apply only the
    // remote delta/tombstones to the current browser state instead.
    const localTombstones = await tombstones();
    const combinedTombstones = {
      forms: { ...(localTombstones?.forms || {}) },
      rules: { ...(localTombstones?.rules || {}) },
      entries: { ...(localTombstones?.entries || {}) }
    };
    for (const [id, ts] of Object.entries(remotePayload.tombstones?.forms || {})) if (!combinedTombstones.forms[id] || combinedTombstones.forms[id] < ts) combinedTombstones.forms[id] = ts;
    for (const [id, ts] of Object.entries(remotePayload.tombstones?.rules || {})) if (!combinedTombstones.rules[id] || combinedTombstones.rules[id] < ts) combinedTombstones.rules[id] = ts;
    for (const [id, ts] of Object.entries(remotePayload.tombstones?.entries || {})) if (!combinedTombstones.entries[id] || combinedTombstones.entries[id] < ts) combinedTombstones.entries[id] = ts;

    const remoteForms = new Map((remotePayload.forms || [])
      .filter((form) => form && typeof form === "object" && form.id)
      .map((form) => [String(form.id), normalizeForm(form, form)]));
    const affectedFormIds = new Set([...remoteForms.keys(), ...Object.keys(combinedTombstones.forms)]);
    for (const entryKey of Object.keys(combinedTombstones.entries || {})) {
      const split = String(entryKey).lastIndexOf(":");
      if (split > 0) affectedFormIds.add(String(entryKey).slice(0, split));
    }

    for (const id of affectedFormIds) {
      await updateRecordAtomically(STORES.forms, id, (stored) => {
        const localForm = stored ? normalizeForm(stored, stored) : null;
        const merged = mergeForms(localForm, remoteForms.get(id), combinedTombstones.entries, id);
        const deletedAt = combinedTombstones.forms[id] || "";
        return merged && objectTimestamp(merged) > deletedAt ? merged : null;
      });
    }

    const remoteRules = new Map((remotePayload.rules || [])
      .filter((rule) => rule && typeof rule === "object" && rule.id)
      .map((rule) => [String(rule.id), normalizeRule(rule, rule)]));
    const affectedRuleIds = new Set([...remoteRules.keys(), ...Object.keys(combinedTombstones.rules)]);
    for (const id of affectedRuleIds) {
      await updateRecordAtomically(STORES.rules, id, (stored) => {
        const merged = mergeRuleObjects(stored, remoteRules.get(id));
        const deletedAt = combinedTombstones.rules[id] || "";
        return merged && objectTimestamp(merged) > deletedAt ? normalizeRule(merged, merged) : null;
      });
    }

    const remoteSettingsUpdatedAt = String(remotePayload.settingsUpdatedAt || "");
    const remoteUiScale = Number(remotePayload.settings?.uiScale);
    if (remoteSettingsUpdatedAt && ZOOM_LEVELS.has(remoteUiScale)) {
      await updateRecordAtomically(STORES.settings, "ui_scale", (stored) => {
        const localSettingsUpdatedAt = String(stored?.updatedAt || "");
        return remoteSettingsUpdatedAt > localSettingsUpdatedAt
          ? { key: "ui_scale", value: remoteUiScale, updatedAt: remoteSettingsUpdatedAt }
          : stored;
      });
    }
    if (remoteSettingsUpdatedAt && remotePayload.settings?.reviewIntervals && typeof remotePayload.settings.reviewIntervals === "object") {
      const remoteReviewIntervals = normalizeReviewIntervals(remotePayload.settings.reviewIntervals);
      await updateRecordAtomically(STORES.settings, "review_intervals", (stored) => {
        const localSettingsUpdatedAt = String(stored?.updatedAt || "");
        return remoteSettingsUpdatedAt > localSettingsUpdatedAt
          ? { key: "review_intervals", value: remoteReviewIntervals, updatedAt: remoteSettingsUpdatedAt }
          : stored;
      });
    }

    if (remoteSettingsUpdatedAt && remotePayload.settings?.reviewShortcuts) {
      const value = normalizeReviewShortcuts(remotePayload.settings.reviewShortcuts);
      await updateRecordAtomically(STORES.settings, "review_shortcuts", (stored) => remoteSettingsUpdatedAt > String(stored?.updatedAt || "") ? { key: "review_shortcuts", value, updatedAt: remoteSettingsUpdatedAt } : stored);
    }
    await updateRecordAtomically(STORES.meta, "tombstones", (record) => {
      const current = record?.value && typeof record.value === "object" ? record.value : { forms: {}, rules: {}, entries: {} };
      const merged = { forms: { ...(current.forms || {}) }, rules: { ...(current.rules || {}) }, entries: { ...(current.entries || {}) } };
      for (const bucket of ["forms", "rules", "entries"]) {
        for (const [id, ts] of Object.entries(combinedTombstones[bucket] || {})) {
          if (!merged[bucket][id] || merged[bucket][id] < ts) merged[bucket][id] = ts;
        }
      }
      return { key: "tombstones", value: merged };
    });
    // The caller reconciles derived log links silently before returning a snapshot.
  }

  function readBackupMetadataCache() {
    try {
      const parsed = JSON.parse(localStorage.getItem(BACKUP_METADATA_KEY) || "{}");
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch { return {}; }
  }
  function writeBackupMetadataCache(cache) {
    try { localStorage.setItem(BACKUP_METADATA_KEY, JSON.stringify(cache || {})); } catch {}
  }
  function rememberBackupMetadata(record) {
    if (!record?.filename) return;
    const cache = readBackupMetadataCache();
    const { payload, ...metadata } = record;
    cache[record.filename] = metadata;
    const names = Object.keys(cache).sort((a, b) => String(cache[b]?.modifiedAt || b).localeCompare(String(cache[a]?.modifiedAt || a)));
    for (const name of names.slice(BACKUP_RETENTION * 2)) delete cache[name];
    writeBackupMetadataCache(cache);
  }
  function forgetBackupMetadata(filename) {
    const cache = readBackupMetadataCache();
    if (Object.prototype.hasOwnProperty.call(cache, filename)) { delete cache[filename]; writeBackupMetadataCache(cache); }
  }
  function metadataFromBackupFilename(filename) {
    const match = String(filename || "").match(/^ThunderShadow_Browser_([^_]+)_(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})/);
    const modifiedAt = match ? match[2].replace(/T(\d{2})-(\d{2})-(\d{2})/, "T$1:$2:$3") : "";
    return {
      filename: String(filename || ""),
      type: match?.[1] || "snapshot",
      modifiedAt: modifiedAt || "",
      createdAt: modifiedAt || "",
      valid: true,
      sizeBytes: null,
      counts: null,
      metadataOnly: true
    };
  }

  function backupName(type = "manual") { return `ThunderShadow_Browser_${type}_${nowISO().replace(/[:.]/g, "-")}.json`; }
  async function createSnapshot(type = "manual") {
    if (emergencyStorage) throw new Error("Verified browser snapshots are disabled while IndexedDB is unavailable. Use JSON export and Google Drive sync instead.");
    const payload = await exportPackage();
    const filename = backupName(type);
    const record = { filename, type, modifiedAt: nowISO(), createdAt: nowISO(), valid: true, sizeBytes: byteLength(payload), counts: previewPackage(payload).counts, payload };
    await put(STORES.backups, record);
    rememberBackupMetadata(record);
    // Retention cleanup uses keys + cached metadata rather than cloning every full
    // snapshot payload into memory. Large libraries can otherwise freeze Safari/Chrome.
    const keys = (await getAllKeys(STORES.backups)).map(String);
    const cache = readBackupMetadataCache();
    keys.sort((a, b) => String(cache[b]?.modifiedAt || b).localeCompare(String(cache[a]?.modifiedAt || a)));
    for (const filename of keys.slice(BACKUP_RETENTION)) { await del(STORES.backups, filename); forgetBackupMetadata(filename); }
    await setMeta("last_backup_at", record.modifiedAt);
    return record;
  }
  async function maybeScheduledBackup() {
    if (scheduledBackupChecked) return;
    scheduledBackupChecked = true;
    const last = await getMeta("last_backup_at", null);
    const parsedLast = last ? Date.parse(last) : NaN;
    if (!last || !Number.isFinite(parsedLast) || Date.now() - parsedLast >= BACKUP_INTERVAL_HOURS * 3600_000) {
      await createSnapshot("scheduled").catch((error) => console.warn("ThunderShadow scheduled backup skipped:", error));
    }
  }

  function queueScheduledBackupCheck() {
    if (scheduledBackupChecked || scheduledBackupQueued) return;
    scheduledBackupQueued = true;
    const run = () => {
      scheduledBackupQueued = false;
      maybeScheduledBackup().catch((error) => console.warn("ThunderShadow scheduled backup check failed:", error));
    };
    // Backups are maintenance, never a prerequisite for opening/saving forms.
    // Run only after the foreground request has been allowed to complete.
    if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 5000 });
    else setTimeout(run, 1500);
  }

  function base64FromBytes(bytes) { let binary = ""; const chunk = 0x8000; for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk)); return btoa(binary); }
  function bytesFromBase64(text) { const binary = atob(text); const bytes = new Uint8Array(binary.length); for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i); return bytes; }
  async function derivePortableKey(passphrase, salt, iterations) {
    const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
  async function encryptPortable(payload, passphrase) {
    if (String(passphrase || "").length < 8) throw new Error("Enter a passphrase of at least 8 characters.");
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const iterations = 240000;
    const key = await derivePortableKey(passphrase, salt, iterations);
    const plaintext = new TextEncoder().encode(JSON.stringify(payload));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext));
    return new TextEncoder().encode(JSON.stringify({ app: "ThunderShadow", format: "tsbackup-browser-v2", version: 2, exportedAt: nowISO(), kdf: { name: "PBKDF2", hash: "SHA-256", iterations, salt: base64FromBytes(salt) }, cipher: { name: "AES-GCM", iv: base64FromBytes(iv) }, data: base64FromBytes(ciphertext) }));
  }
  async function decryptPortable(buffer, passphrase) {
    let envelope;
    try { envelope = JSON.parse(new TextDecoder().decode(buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : new Uint8Array(buffer.buffer || buffer))); }
    catch { throw new Error("This encrypted archive is not a browser-edition ThunderShadow archive. Older SQLite/scrypt .tsbackup files must first be restored in the Mac version and exported as JSON."); }
    if (envelope?.app !== "ThunderShadow" || envelope?.format !== "tsbackup-browser-v2") throw new Error("Unsupported encrypted backup format.");
    const salt = bytesFromBase64(envelope.kdf.salt), iv = bytesFromBase64(envelope.cipher.iv), ciphertext = bytesFromBase64(envelope.data);
    try {
      const key = await derivePortableKey(passphrase, salt, Number(envelope.kdf.iterations));
      const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
      return validateBackupPayload(JSON.parse(new TextDecoder().decode(plaintext)));
    } catch { throw new Error("Passphrase is incorrect or the encrypted archive is damaged."); }
  }

  function jsonResponse(data, status = 200, headers = {}) { return new Response(data == null ? null : JSON.stringify(data), { status, headers: { ...(data == null ? {} : { "Content-Type": "application/json; charset=utf-8" }), ...headers } }); }
  function textResponse(text, contentType, filename = null, status = 200) { const headers = { "Content-Type": contentType }; if (filename) headers["Content-Disposition"] = `attachment; filename="${safeFilename(filename)}"`; return new Response(text, { status, headers }); }
  function bytesResponse(bytes, contentType, filename) { return new Response(bytes, { status: 200, headers: { "Content-Type": contentType, "Content-Disposition": `attachment; filename="${safeFilename(filename)}"` } }); }
  function errorResponse(error, status = 400, code = "BROWSER_API_ERROR") { return jsonResponse({ error: { code, message: error?.message || String(error) } }, status); }
  async function parseBody(options = {}) {
    const body = options.body;
    if (body == null || body === "") return {};
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body instanceof ArrayBuffer ? body : body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
    if (typeof body === "object") return deepClone(body);
    try { return JSON.parse(body); } catch { return body; }
  }
  function routePath(path) { return new URL(path, location.href); }
  function match(pathname, regex) { const m = pathname.match(regex); return m ? m.slice(1).map(decodeURIComponent) : null; }
  const CLOUD_DIRTY_KEY = "thundershadow:cloud-dirty-state";
  const LEGACY_CLOUD_DIRTY_KEY = "thundershadow:firebase-dirty-state";

  function readCloudDirtyState() {
    try {
      if (!localStorage.getItem(CLOUD_DIRTY_KEY) && localStorage.getItem(LEGACY_CLOUD_DIRTY_KEY)) {
        localStorage.setItem(CLOUD_DIRTY_KEY, localStorage.getItem(LEGACY_CLOUD_DIRTY_KEY));
      }
      const parsed = JSON.parse(localStorage.getItem(CLOUD_DIRTY_KEY) || "null");
      return parsed && typeof parsed === "object" ? parsed : { dirty: false, forms: [], entries: [], rules: [], settings: false, tombstones: false, full: false, updatedAt: null };
    } catch {
      return { dirty: false, forms: [], entries: [], rules: [], settings: false, tombstones: false, full: false, updatedAt: null };
    }
  }

  function persistCloudDirty(kind, detail = {}) {
    const state = readCloudDirtyState();
    const forms = new Set(Array.isArray(state.forms) ? state.forms : []);
    const entries = new Set(Array.isArray(state.entries) ? state.entries : []);
    const rules = new Set(Array.isArray(state.rules) ? state.rules : []);
    if (detail.formId) forms.add(String(detail.formId));
    if (detail.formId && detail.entryNumber != null) entries.add(`${detail.formId}:${detail.entryNumber}`);
    if (detail.ruleId) rules.add(String(detail.ruleId));
    if (detail.removedRuleId) rules.add(String(detail.removedRuleId));
    const deletion = /deleted|permanent-delete|restored/.test(kind);
    const next = {
      dirty: true,
      forms: [...forms],
      entries: [...entries],
      rules: [...rules],
      settings: Boolean(state.settings || kind.startsWith("settings.")),
      tombstones: Boolean(state.tombstones || deletion || kind === "database.restored"),
      full: Boolean(state.full || kind === "database.restored"),
      updatedAt: nowISO()
    };
    localStorage.setItem(CLOUD_DIRTY_KEY, JSON.stringify(next));
    return next;
  }

  function notifyMutation(kind, detail = {}) {
    const dirtyState = persistCloudDirty(kind, detail);
    const eventDetail = { kind, ...detail, dirtyState, at: nowISO() };
    window.dispatchEvent(new CustomEvent("thundershadow-local-data-changed", { detail: eventDetail }));
  }

  function request(path, options = {}) {
    return queueDataWork(async () => {
      try {
        if (!logRulesReady) {
          try {
            await synchronizeLogRules({ safety: true });
            logRulesReady = true;
            logRulesError = "";
          } catch (error) { reportLogRuleError(error); }
        }
        return await routeRequest(path, options);
      } catch (error) { return errorResponse(error); }
    });
  }
  // ---------- Form log TSV import (inverse of formToTsv) ----------
  // Preview parses and finds an existing match; commit takes a safety snapshot, writes one form,
  // lets the normal note→rule reconciliation build cards, and keeps an in-memory undo record.
  const tsvImportPreviews = new Map();
  const tsvImportUndo = new Map();
  const IMPORT_FIELDS = ["errorCode", "pattern", "speedFlags", "reasoningNote", "noteKind", "examItem"];
  const importFieldsEqual = (a, b) => IMPORT_FIELDS.every((field) => field === "speedFlags" ? [...(a.speedFlags || [])].sort().join("|") === [...(b.speedFlags || [])].sort().join("|") : String(a[field] || "") === String(b[field] || ""));
  function pruneImportMaps() { const now = Date.now(); for (const map of [tsvImportPreviews, tsvImportUndo]) for (const [key, value] of map) if (value.expiresAt < now) map.delete(key); }
  function inferExamType(name) { return /\bCMS(?=\b|\d)|clinical\s+mastery/i.test(name || "") ? "CMS" : /\bNBME(?=\b|\d)/i.test(name || "") ? "NBME" : ""; }
  // "C-IM-03", "CMS IM 3" and "N-06"/"NBME 6" name the same form.
  const canonicalFormName = (name) => String(name || "").trim().toLowerCase().replace(/^c-/, "cms ").replace(/^n-(?=\d)/, "nbme ").replace(/[-_\s]+/g, " ").replace(/\b0+(?=\d)/g, "");
  function importMatches(parsed, forms) {
    const byId = parsed.form.formId ? forms.find((form) => form.id === parsed.form.formId) : null;
    const byName = forms.filter((form) => form !== byId && parsed.form.name && canonicalFormName(form.name) === canonicalFormName(parsed.form.name) && form.date === parsed.form.date);
    return [...(byId ? [{ form: byId, matchedBy: "id" }] : []), ...byName.map((form) => ({ form, matchedBy: "name-date" }))].map(({ form, matchedBy }) => {
      const active = form.entries.filter(isLogged);
      return { id: form.id, name: form.name, date: form.date, examType: form.examType, entryCount: active.length, matchedBy, plan: { merge: planImport("merge", form, parsed.entries).summary, replace: planImport("replace", form, parsed.entries).summary } };
    });
  }
  function importedEntry(base, row, timestamp, number) {
    return normalizeEntry({ ...base, entryNumber: number, number, errorCode: row.errorCode, pattern: row.pattern, speedFlags: row.speedFlags, reasoningNote: row.reasoningNote, manualRule: row.reasoningNote, noteKind: row.noteKind, examItem: row.examItem, deleted: false, revision: Number(base?.revision || 0) + 1, createdAt: base?.createdAt || timestamp, updatedAt: timestamp }, number);
  }
  // Pure planning step shared by preview counts and commit.
  function planImport(mode, form, rows, timestamp = nowISO()) {
    const summary = { added: 0, updated: 0, unchanged: 0, removed: 0 };
    if (mode === "new") {
      const entries = rows.map((row) => { summary.added += 1; return importedEntry(null, row, timestamp, row.entryNumber); });
      return { entries, summary, addedNumbers: entries.map((entry) => entry.entryNumber) };
    }
    const entries = (form.entries || []).map((entry) => normalizeEntry(entry));
    const addedNumbers = [];
    let max = Math.max(Number(form.maxEntryNumber || 0), 0, ...entries.map((entry) => entry.entryNumber));
    const write = (index, row) => {
      const existing = entries[index];
      if (!existing.deleted && importFieldsEqual(existing, row)) { summary.unchanged += 1; return; }
      entries[index] = importedEntry(existing, row, timestamp, existing.entryNumber); summary.updated += 1;
    };
    const append = (row, number) => { entries.push(importedEntry(null, row, timestamp, number)); addedNumbers.push(number); summary.added += 1; };
    if (mode === "replace") {
      const incoming = new Set(rows.map((row) => row.entryNumber));
      for (const row of rows) {
        const index = entries.findIndex((entry) => entry.entryNumber === row.entryNumber);
        if (index >= 0) write(index, row); else { append(row, row.entryNumber); max = Math.max(max, row.entryNumber); }
      }
      entries.forEach((entry, index) => {
        if (!incoming.has(entry.entryNumber) && isLogged(entry)) { entries[index] = normalizeEntry({ ...entry, deleted: true, revision: entry.revision + 1, updatedAt: timestamp }); summary.removed += 1; }
      });
    } else {
      // Merge: rows with an exam item match only that item; rows without one match the same entry number when it has no item either.
      const claimed = new Set();
      for (const row of rows) {
        const index = row.examItem
          ? entries.findIndex((entry, i) => !claimed.has(i) && !entry.deleted && entry.examItem === row.examItem)
          : entries.findIndex((entry, i) => !claimed.has(i) && !entry.deleted && !entry.examItem && entry.entryNumber === row.entryNumber);
        if (index >= 0) { claimed.add(index); write(index, row); }
        else { max += 1; append(row, max); }
      }
    }
    return { entries: entries.sort((a, b) => a.entryNumber - b.entryNumber), summary, addedNumbers };
  }
  async function previewTsvImport(body) {
    const parser = window.ThunderShadowTsvImport;
    if (!parser?.parse) throw new Error("The TSV importer did not load. Reload the app and try again.");
    const parsed = parser.parse(String(body.text || ""), { filename: body.filename || "" });
    if (!parsed.ok) return { ok: false, error: parsed.error };
    pruneImportMaps();
    const token = uuid();
    tsvImportPreviews.set(token, { parsed, expiresAt: Date.now() + 30 * 60_000 });
    return {
      ok: true, token, filename: body.filename || "", form: { ...parsed.form, examType: inferExamType(parsed.form.name) },
      entries: parsed.entries, problems: parsed.problems, skipped: parsed.skipped, rowCount: parsed.rowCount,
      matches: importMatches(parsed, await allForms()), snapshots: !emergencyStorage
    };
  }
  async function commitTsvImport(body) {
    pruneImportMaps();
    const preview = tsvImportPreviews.get(body.token);
    if (!preview) throw new Error("This import preview expired. Choose the file again.");
    const mode = ["new", "merge", "replace"].includes(body.mode) ? body.mode : "new";
    const { parsed } = preview;
    let target = null;
    if (mode !== "new") {
      target = await get(STORES.forms, String(body.targetFormId || ""));
      if (!target) throw new Error("The form to merge into no longer exists.");
    }
    const safety = emergencyStorage ? null : await createSnapshot("safety-before-tsv-import");
    const { record, saved, summary } = await writeImport(parsed, mode, target, body);
    const undoToken = rememberUndo([record]);
    tsvImportPreviews.delete(body.token);
    return { form: normalizeForm(await get(STORES.forms, saved.id)), mode, summary, cardsCreated: record.createdRuleIds.length, undoToken, safetyBackup: safety?.filename || null };
  }
  // Only the latest import of a form can be undone; an older record would overwrite this one's changes.
  function rememberUndo(records) {
    const ids = new Set(records.map((record) => record.formId));
    for (const [key, value] of tsvImportUndo) if (value.records.some((record) => ids.has(record.formId))) tsvImportUndo.delete(key);
    const undoToken = uuid();
    tsvImportUndo.set(undoToken, { records, expiresAt: Date.now() + 60 * 60_000 });
    return undoToken;
  }
  async function writeImport(parsed, mode, target, body) {
    const timestamp = nowISO();
    const rulesBefore = new Map((await getAll(STORES.rules)).map((rule) => [rule.id, deepClone(rule)]));
    let saved;
    let summary;
    let addedNumbers;
    if (mode === "new") {
      const id = uuid();
      const plan = planImport("new", null, parsed.entries, timestamp);
      ({ summary, addedNumbers } = plan);
      const last = plan.entries.at(-1)?.entryNumber || 1;
      saved = normalizeForm({
        id, name: String(body.name ?? parsed.form.name), date: String(body.date || parsed.form.date || timestamp.slice(0, 10)), examType: String(body.examType ?? inferExamType(parsed.form.name)),
        subject: String(body.subject || ""), originalFormLength: body.originalFormLength ?? null, expectedScreenshotCount: null,
        entries: plan.entries, maxEntryNumber: last, currentEntry: plan.entries[0]?.entryNumber || 1, finished: false, revision: 1, createdAt: timestamp, updatedAt: timestamp
      });
      if (await get(STORES.forms, id)) throw new Error("Generated form id collided; try again.");
      await put(STORES.forms, saved);
      await clearTombstone("form", id);
    } else {
      const before = normalizeForm(target, target);
      const plan = planImport(mode, before, parsed.entries, timestamp);
      ({ summary, addedNumbers } = plan);
      const length = before.originalFormLength ?? body.originalFormLength ?? null;
      saved = normalizeForm({ ...before, originalFormLength: length, entries: plan.entries, questions: plan.entries, maxEntryNumber: Math.max(before.maxEntryNumber, ...plan.entries.map((entry) => entry.entryNumber)), revision: before.revision + 1, updatedAt: timestamp }, before);
      await put(STORES.forms, saved);
    }
    for (const n of addedNumbers) await clearTombstone("entry", `${saved.id}:${n}`);
    await reconcileSavedForm(saved.id, "form.imported", { formId: saved.id, immediate: true });
    const rulesAfter = await getAll(STORES.rules);
    const createdRuleIds = rulesAfter.filter((rule) => !rulesBefore.has(rule.id)).map((rule) => rule.id);
    const changedRules = rulesAfter.filter((rule) => rulesBefore.has(rule.id) && JSON.stringify(rulesBefore.get(rule.id)) !== JSON.stringify(rule)).map((rule) => rulesBefore.get(rule.id));
    return { saved, summary, record: { mode, formId: saved.id, formBefore: target ? deepClone(target) : null, addedNumbers, createdRuleIds, changedRules } };
  }

  // Combined file: several forms in one import, one safety snapshot, one Undo.
  async function previewBulkTsvImport(body) {
    const parser = window.ThunderShadowTsvImport;
    if (!parser?.parseAll) throw new Error("The TSV importer did not load. Reload the app and try again.");
    const all = parser.parseAll(String(body.text || ""), { filename: body.filename || "" });
    if (!all.ok) return { ok: false, error: all.error };
    if (!all.multi) return previewTsvImport(body);
    pruneImportMaps();
    const token = uuid();
    tsvImportPreviews.set(token, { bulk: all.forms, expiresAt: Date.now() + 30 * 60_000 });
    const existing = await allForms();
    const forms = all.forms.map((parsed, index) => {
      const match = importMatches(parsed, existing)[0] || null;
      return {
        index, name: parsed.form.name, date: parsed.form.date, examType: parsed.meta.examType || inferExamType(parsed.form.name),
        totalQuestions: parsed.meta.totalQuestions, entryCount: parsed.entries.length,
        noteCount: parsed.entries.filter((entry) => entry.reasoningNote.trim()).length,
        problems: parsed.problems, skippedCount: parsed.skipped.length, match
      };
    });
    return { ok: true, bulk: true, token, filename: body.filename || "", forms, empty: all.empty, snapshots: !emergencyStorage };
  }
  async function commitBulkTsvImport(body) {
    pruneImportMaps();
    const preview = tsvImportPreviews.get(body.token);
    if (!preview?.bulk) throw new Error("This import preview expired. Choose the file again.");
    const actions = new Map((body.selections || []).map((item) => [Number(item.index), item.action]));
    const existing = await allForms();
    // Check every choice before the first write.
    const jobs = [];
    preview.bulk.forEach((parsed, index) => {
      const action = actions.get(index);
      if (action !== "new" && action !== "merge") return;
      const match = importMatches(parsed, existing)[0];
      if (action === "new" && match) throw new Error(`${parsed.form.name} is already in ThunderShadow. Choose Merge or leave it out.`);
      if (action === "merge" && !match) throw new Error(`${parsed.form.name} no longer exists to merge into. Choose the file again.`);
      if (!parsed.form.date) throw new Error(`${parsed.form.name} has no YYYY-MM-DD date.`);
      jobs.push({ parsed, mode: action, targetId: match?.id });
    });
    if (!jobs.length) throw new Error("Tick at least one form to import.");
    const safety = emergencyStorage ? null : await createSnapshot("safety-before-tsv-import");
    const records = [], results = [];
    try {
      for (const { parsed, mode, targetId } of jobs) {
        const target = mode === "merge" ? await get(STORES.forms, targetId) : null;
        const { record, saved, summary } = await writeImport(parsed, mode, target, {
          examType: parsed.meta.examType || inferExamType(parsed.form.name), originalFormLength: parsed.meta.totalQuestions >= parsed.entries.length ? parsed.meta.totalQuestions : null
        });
        records.push(record);
        results.push({ formId: saved.id, name: saved.name, mode, summary });
      }
    } catch (error) {
      if (records.length) await revertImports(records);
      throw new Error(`Nothing was imported: ${error.message}`);
    }
    const undoToken = rememberUndo(records);
    tsvImportPreviews.delete(body.token);
    return { results, cardsCreated: records.reduce((n, record) => n + record.createdRuleIds.length, 0), undoToken, safetyBackup: safety?.filename || null };
  }
  async function revertImports(records) {
    let last;
    for (const record of [...records].reverse()) last = await revertImport(record);
    return last;
  }
  async function undoTsvImport(body) {
    const undo = tsvImportUndo.get(body.undoToken);
    if (!undo) throw new Error("This import can no longer be undone here. Restore the “safety-before-tsv-import” snapshot in Settings → Data & backups instead.");
    tsvImportUndo.delete(body.undoToken);
    const last = await revertImports(undo.records);
    return { ...last, forms: undo.records.length };
  }
  async function revertImport(record) {
    const timestamp = nowISO();
    for (const id of record.createdRuleIds) {
      if (await get(STORES.rules, id)) { await del(STORES.rules, id); await markDeleted("rule", id, timestamp); notifyMutation("rule.deleted", { ruleId: id }); }
    }
    for (const rule of record.changedRules) { await put(STORES.rules, { ...rule, updatedAt: timestamp }); notifyMutation("rule.updated", { ruleId: rule.id }); }
    if (record.mode === "new") {
      await del(STORES.forms, record.formId);
      await markDeleted("form", record.formId, timestamp);
      notifyMutation("form.deleted", { formId: record.formId, immediate: true });
      return { undone: true, formId: record.formId, removedForm: true };
    }
    // Write the earlier form back with newer timestamps/revisions so a cloud merge keeps it,
    // and tombstone entries the import added so another device cannot resurrect them.
    const current = await get(STORES.forms, record.formId);
    const currentEntries = new Map((current?.entries || []).map((entry) => [entry.entryNumber, entry]));
    const restored = normalizeForm({
      ...record.formBefore,
      entries: (record.formBefore.entries || []).map((entry) => ({ ...entry, revision: Math.max(Number(entry.revision || 0), Number(currentEntries.get(entry.entryNumber)?.revision || 0)) + 1, updatedAt: timestamp })),
      revision: Math.max(Number(record.formBefore.revision || 0), Number(current?.revision || 0)) + 1, updatedAt: timestamp
    }, record.formBefore);
    await put(STORES.forms, restored);
    for (const n of record.addedNumbers) await markDeleted("entry", `${record.formId}:${n}`, timestamp);
    notifyMutation("form.import-undone", { formId: record.formId, immediate: true });
    notifyMutation("entry.permanent-delete", { formId: record.formId, immediate: true });
    return { undone: true, formId: record.formId, removedForm: false };
  }

  async function routeRequest(path, options = {}) {
    queueScheduledBackupCheck();
    const url = routePath(path);
    const pathname = url.pathname.replace(/\/+/g, "/");
    const method = String(options.method || "GET").toUpperCase();
    try {
      if (pathname.endsWith("/api/forms") && method === "GET") return jsonResponse(await allForms());
      if (pathname.endsWith("/api/forms") && method === "POST") {
        const body = await parseBody(options); if (await get(STORES.forms, body.id)) return errorResponse(new Error("A form with that id already exists."), 409, "CONFLICT");
        const form = normalizeForm({ ...body, revision: 1, createdAt: nowISO(), updatedAt: nowISO() }); await put(STORES.forms, form); await clearTombstone("form", form.id); await reconcileSavedForm(form.id, "form.created", { formId: form.id, immediate: true }); return jsonResponse(normalizeForm(await get(STORES.forms, form.id)), 201);
      }

      let m = match(pathname, /\/api\/forms\/([^/]+)$/);
      if (m) {
        const [id] = m; const form = await get(STORES.forms, id); if (!form) return errorResponse(new Error("Form not found."), 404, "NOT_FOUND");
        if (method === "GET") return jsonResponse(normalizeForm(form, form));
        if (method === "PUT") { const body = await parseBody(options); const finishedChanged = Object.prototype.hasOwnProperty.call(body || {}, "finished") && Boolean(body.finished) !== Boolean(form.finished); const saved = normalizeForm({ ...form, ...body, id, entries: form.entries, questions: form.entries, revision: Number(form.revision || 0) + 1, updatedAt: nowISO() }, form); await put(STORES.forms, saved); notifyMutation(finishedChanged ? "form.finished-state" : "form.updated", { formId: id, immediate: finishedChanged }); return jsonResponse(saved); }
        if (method === "DELETE") { await del(STORES.forms, id); await markDeleted("form", id); notifyMutation("form.deleted", { formId: id, immediate: true }); return new Response(null, { status: 204 }); }
      }

      m = match(pathname, /\/api\/forms\/([^/]+)\/(?:entries|questions)$/);
      if (m) {
        const [formId] = m; const form = await get(STORES.forms, formId); if (!form) return errorResponse(new Error("Form not found."), 404, "NOT_FOUND");
        if (method === "GET") return jsonResponse((form.entries || []).map((entry) => normalizeEntry(entry)));
        if (method === "POST") {
          const entries = (form.entries || []).map((entry) => normalizeEntry(entry)); const active = entries.filter((entry) => !entry.deleted); const last = active.at(-1); const trailing = last && !isLogged(last) ? last : null;
          form.entries = entries.filter((entry) => entry.deleted || isLogged(entry) || entry === trailing);
          if (trailing) { form.questions = form.entries; await put(STORES.forms, form); return jsonResponse(trailing); }
          const n = Math.max(Number(form.maxEntryNumber || 0), ...entries.map((entry) => entry.entryNumber), 0) + 1; if (n > MAX_ENTRY_NUMBER) throw new Error("Entry number limit reached.");
          const timestamp = nowISO(); const entry = { ...blankEntry(n), noteId: noteIdFor(formId, n), createdAt: timestamp, updatedAt: timestamp, revision: 1 };
          form.entries.push(entry); form.entries.sort((a, b) => a.entryNumber - b.entryNumber); form.questions = form.entries; form.maxEntryNumber = n; form.currentEntry = n; form.currentQuestion = n; form.updatedAt = timestamp;
          await put(STORES.forms, form); notifyMutation("entry.created", { formId, entryNumber: n }); return jsonResponse(entry, 201);
        }
      }

      m = match(pathname, /\/api\/forms\/([^/]+)\/(?:entries|questions)\/(\d+)$/);
      if (m) {
        const [formId, nText] = m, n = Number(nText); const form = await get(STORES.forms, formId); if (!form) return errorResponse(new Error("Form not found."), 404, "NOT_FOUND");
        let entries = (form.entries || []).map((entry) => normalizeEntry(entry)); let index = entries.findIndex((entry) => entry.entryNumber === n);
        if (method === "GET") return jsonResponse(index >= 0 ? entries[index] : blankEntry(n));
        if (method === "PUT") {
          if (index < 0) {
            while (Number(form.maxEntryNumber || 0) < n) { const next = Number(form.maxEntryNumber || 0) + 1; entries.push({ ...blankEntry(next), createdAt: nowISO(), updatedAt: nowISO(), revision: 0 }); form.maxEntryNumber = next; }
            index = entries.findIndex((entry) => entry.entryNumber === n);
          }
          const existing = entries[index]; const body = await parseBody(options); const saved = normalizeEntry({ ...existing, ...body, ruleId: existing.ruleId, ruleSyncIdentity: existing.ruleSyncIdentity, ruleSyncText: existing.ruleSyncText, noteId: noteIdFor(formId, n), entryNumber: n, number: n, deleted: existing.deleted, revision: Number(existing.revision || 0) + 1, createdAt: existing.createdAt || nowISO(), updatedAt: nowISO() }, n);
          entries[index] = saved; form.entries = entries.sort((a, b) => a.entryNumber - b.entryNumber); form.questions = form.entries; form.currentEntry = n; form.currentQuestion = n; form.updatedAt = nowISO(); await put(STORES.forms, form); await reconcileSavedForm(formId, "entry.updated", { formId, entryNumber: n }); return jsonResponse(normalizeForm(await get(STORES.forms, formId)).entries.find((entry) => entry.entryNumber === n));
        }
        if (method === "DELETE") {
          if (index < 0) return errorResponse(new Error("Entry not found."), 404, "NOT_FOUND"); const entry = entries[index]; entry.deleted = true; entry.revision = Number(entry.revision || 0) + 1; entry.updatedAt = nowISO(); entries[index] = entry; form.entries = entries; form.questions = entries; form.updatedAt = nowISO(); await put(STORES.forms, form); notifyMutation("entry.deleted", { formId, entryNumber: n, immediate: true }); return new Response(null, { status: 204 });
        }
      }

      m = match(pathname, /\/api\/forms\/([^/]+)\/entries\/(\d+)\/restore$/);
      if (m && method === "POST") {
        const [formId, nText] = m, n = Number(nText); const form = await get(STORES.forms, formId); if (!form) return errorResponse(new Error("Form not found."), 404, "NOT_FOUND"); const entries = (form.entries || []).map((entry) => normalizeEntry(entry)); const index = entries.findIndex((entry) => entry.entryNumber === n); if (index < 0) return errorResponse(new Error("Entry not found."), 404, "NOT_FOUND"); entries[index].deleted = false; entries[index].revision += 1; entries[index].updatedAt = nowISO(); form.entries = entries; form.questions = entries; form.updatedAt = nowISO(); await put(STORES.forms, form); await reconcileSavedForm(formId, "entry.restored", { formId, entryNumber: n, immediate: true }); return jsonResponse(normalizeForm(await get(STORES.forms, formId)).entries.find((entry) => entry.entryNumber === n));
      }
      m = match(pathname, /\/api\/forms\/([^/]+)\/entries\/(\d+)\/permanent$/);
      if (m && method === "DELETE") {
        const [formId, nText] = m, n = Number(nText); const body = await parseBody(options); const form = await get(STORES.forms, formId); if (!form) return errorResponse(new Error("Form not found."), 404, "NOT_FOUND"); const entries = (form.entries || []).map((entry) => normalizeEntry(entry)); const target = entries.find((entry) => entry.entryNumber === n); if (!target?.deleted) return errorResponse(new Error("Only deleted entries can be permanently removed."), 400); if (body.confirmation !== `DELETE ENTRY ${n}`) return errorResponse(new Error(`Type DELETE ENTRY ${n} to confirm.`), 400); form.entries = entries.filter((entry) => entry.entryNumber !== n); form.questions = form.entries; form.updatedAt = nowISO(); await put(STORES.forms, form); await markDeleted("entry", `${formId}:${n}`); notifyMutation("entry.permanent-delete", { formId, entryNumber: n, immediate: true }); return new Response(null, { status: 204 });
      }
      m = match(pathname, /\/api\/forms\/([^/]+)\/export\.tsv$/);
      if (m && method === "GET") { const form = await get(STORES.forms, m[0]); if (!form) return errorResponse(new Error("Form not found."), 404, "NOT_FOUND"); return textResponse(formToTsv((await formsForExport([normalizeForm(form, form)]))[0]), "text/tab-separated-values; charset=utf-8", `${safeFilename(form.name)}_ThunderShadow_Log.tsv`); }

      if (pathname.endsWith("/api/import/form-tsv/preview") && method === "POST") return jsonResponse(await previewTsvImport(await parseBody(options)));
      if (pathname.endsWith("/api/import/bulk-tsv/preview") && method === "POST") return jsonResponse(await previewBulkTsvImport(await parseBody(options)));
      if (pathname.endsWith("/api/import/bulk-tsv/commit") && method === "POST") return jsonResponse(await commitBulkTsvImport(await parseBody(options)), 201);
      if (pathname.endsWith("/api/import/form-tsv/commit") && method === "POST") return jsonResponse(await commitTsvImport(await parseBody(options)), 201);
      if (pathname.endsWith("/api/import/form-tsv/undo") && method === "POST") return jsonResponse(await undoTsvImport(await parseBody(options)));
      if (pathname.endsWith("/api/backup") && method === "GET") return jsonResponse(await exportPackage());
      if (pathname.endsWith("/api/restore") && method === "POST") {
        const body = await parseBody(options); const payload = typeof body === "string" ? JSON.parse(body) : body; await createSnapshot("safety-before-json-restore"); const result = await replacePackage(payload); notifyMutation("database.restored", { immediate: true }); return jsonResponse(result);
      }
      if (pathname.endsWith("/api/backups") && method === "GET") {
        if (emergencyStorage) return jsonResponse({ directory: "Emergency local storage · IndexedDB unavailable", retention: 0, intervalHours: 0, backups: [], disabled: true });
        // Listing backups must be O(metadata), not O(total snapshot payload size).
        // getAll() cloned every historical full-library payload and could lock the UI.
        const keys = (await getAllKeys(STORES.backups)).map(String);
        const cache = readBackupMetadataCache();
        const backups = keys.map((filename) => cache[filename] || metadataFromBackupFilename(filename))
          .sort((a, b) => String(b.modifiedAt || b.filename).localeCompare(String(a.modifiedAt || a.filename)));
        return jsonResponse({ directory: "Browser IndexedDB snapshots", retention: BACKUP_RETENTION, intervalHours: BACKUP_INTERVAL_HOURS, backups });
      }
      if (pathname.endsWith("/api/backups") && method === "POST") { const record = await createSnapshot("manual"); const { payload, ...metadata } = record; return jsonResponse(metadata, 201); }
      m = match(pathname, /\/api\/backups\/([^/]+)\/download$/);
      if (m && method === "GET") { const record = await get(STORES.backups, m[0]); if (!record?.payload) return errorResponse(new Error("Backup not found."), 404, "NOT_FOUND"); return textResponse(JSON.stringify(record.payload, null, 2), "application/json; charset=utf-8", record.filename); }
      if (pathname.endsWith("/api/backups/preview") && method === "POST") { const body = await parseBody(options); const record = await get(STORES.backups, body.filename); if (!record?.payload) return errorResponse(new Error("Backup not found."), 404, "NOT_FOUND"); const token = uuid(); restorePreviews.set(token, { payload: record.payload, source: { type: "browser", filename: record.filename }, expiresAt: Date.now() + 10 * 60_000 }); return jsonResponse({ token, expiresIn: 600, source: { type: "browser", filename: record.filename }, preview: previewPackage(record.payload) }); }
      if (pathname.endsWith("/api/backups/restore") && method === "POST") {
        const body = await parseBody(options); if (body.confirmation !== "RESTORE") return errorResponse(new Error("Type RESTORE to confirm database restoration."), 400); const preview = restorePreviews.get(body.previewToken); restorePreviews.delete(body.previewToken); if (!preview || preview.expiresAt < Date.now()) return errorResponse(new Error("Restore preview is missing or expired."), 400, "RESTORE_PREVIEW_EXPIRED"); const safety = await createSnapshot("safety"); await replacePackage(preview.payload); notifyMutation("database.restored", { immediate: true }); return jsonResponse({ restored: true, safetyBackup: safety.filename, preview: previewPackage(preview.payload), reauthenticationRequired: false });
      }
      if (pathname.endsWith("/api/portable/export") && method === "POST") { const body = await parseBody(options); const bytes = await encryptPortable(await exportPackage(), body.passphrase); return bytesResponse(bytes, "application/octet-stream", `ThunderShadow_Encrypted_${nowISO().slice(0, 10)}.tsbackup`); }
      if (pathname.endsWith("/api/portable/import/preview") && method === "POST") { const headers = new Headers(options.headers || {}); const passphrase = headers.get("X-ThunderShadow-Passphrase") || ""; const filename = headers.get("X-ThunderShadow-Filename") || "portable.tsbackup"; const buffer = await parseBody(options); const payload = await decryptPortable(buffer, passphrase); const token = uuid(); const source = { type: "encrypted-browser", filename }; restorePreviews.set(token, { payload, source, expiresAt: Date.now() + 10 * 60_000 }); return jsonResponse({ token, expiresIn: 600, source, preview: previewPackage(payload) }); }

      if (pathname.endsWith("/api/analytics") && method === "GET") { const filters = { startDate: url.searchParams.get("startDate") || undefined, endDate: url.searchParams.get("endDate") || undefined, formIds: (url.searchParams.get("formIds") || "").split(",").filter(Boolean) }; return jsonResponse(calculateAnalytics(await allForms(), filters)); }
      if (pathname.endsWith("/api/rules") && method === "GET") {
        const rules = await allHydratedRules(); const output = [];
        for (const rule of rules) { const duplicates = await duplicateMatches(rule, rules); output.push({ ...rule, nearDuplicates: duplicates.near.map((item) => ({ id: item.id, ruleText: item.ruleText, similarity: item.similarity })) }); }
        return jsonResponse({ rules: output });
      }
      if (pathname.endsWith("/api/rules/review") && method === "GET") {
        const limit = Math.max(1, Math.min(30, Number(url.searchParams.get("limit")) || 10)), today = nowISO().slice(0, 10); const allRules = await allHydratedRules(); const due = allRules.filter((rule) => (!url.searchParams.get("noteKind") || rule.noteKind === url.searchParams.get("noteKind")) && rule.status !== "archived" && (!rule.nextReviewAt || rule.nextReviewAt <= today)).sort((a, b) => String(a.nextReviewAt || "").localeCompare(String(b.nextReviewAt || "")) || b.occurrenceCount - a.occurrenceCount || b.lastSeen.localeCompare(a.lastSeen)); return jsonResponse({ date: today, due: due.length, suspended: allRules.filter((rule) => rule.status === "archived").length, rules: due.slice(0, limit) });
      }
      if (pathname.endsWith("/api/rules/review-selection") && method === "POST") {
        const body = await parseBody(options);
        if (!Array.isArray(body.ruleIds) || body.ruleIds.some((id) => typeof id !== "string")) return errorResponse(new Error("Select saved rule IDs to review."), 400);
        const allRules = await allHydratedRules();
        const byId = new Map(allRules.filter((rule) => rule.status !== "archived").map((rule) => [rule.id, rule]));
        const rules = [...new Set(body.ruleIds)].map((id) => byId.get(id)).filter(Boolean);
        return jsonResponse({ date: nowISO().slice(0, 10), due: rules.length, suspended: allRules.filter((rule) => rule.status === "archived").length, rules });
      }
      if (pathname.endsWith("/api/rules") && method === "POST") {
        const body = await parseBody(options); let source = null, sourceForm = null; if (body.sourceFormId && body.sourceQuestionNumber) { const form = await get(STORES.forms, body.sourceFormId); sourceForm = form; source = form?.entries?.find((entry) => entry.entryNumber === Number(body.sourceQuestionNumber)); }
        const candidate = normalizeRule({ ...body, metadataVersion: 1, noteKind: body.noteKind ?? (source ? canonicalNoteKind(source.noteKind, source.pattern) : "clinical"), sourceFormName: sourceForm?.name ?? body.sourceFormName, sourceNoteId: body.sourceFormId && body.sourceQuestionNumber ? noteIdFor(body.sourceFormId, body.sourceQuestionNumber) : null, pattern: body.pattern || source?.pattern, ruleText: body.ruleText || source?.reasoningNote }); const duplicates = await duplicateMatches(candidate); if (duplicates.exact.length) return jsonResponse({ error: { code: "EXACT_DUPLICATE", message: "This exact rule is already in the library.", details: { rules: duplicates.exact } } }, 409); await put(STORES.rules, candidate); await clearTombstone("rule", candidate.id); notifyMutation("rule.created", { ruleId: candidate.id }); return jsonResponse({ rule: await hydrateRule(candidate), nearDuplicates: duplicates.near }, 201);
      }
      m = match(pathname, /\/api\/rules\/([^/]+)$/);
      if (m && method === "PUT") {
        const id = m[0], existing = await get(STORES.rules, id); if (!existing) return errorResponse(new Error("Rule not found."), 404, "NOT_FOUND"); const body = await parseBody(options); const priorIdentity = ruleIdentity(existing); const updated = normalizeRule({ ...existing, ...body, id, updatedAt: nowISO() }, existing); const nextIdentity = ruleIdentity(updated); if (priorIdentity !== nextIdentity) updated.aliases = [...(updated.aliases || []), { noteKind: canonicalNoteKind(existing.noteKind, existing.pattern), pattern: existing.pattern, ruleText: existing.ruleText }]; const duplicates = await duplicateMatches(updated, null, id); if (duplicates.exact.length) return jsonResponse({ error: { code: "EXACT_DUPLICATE", message: "This exact rule is already in the library.", details: { rules: duplicates.exact } } }, 409); await put(STORES.rules, updated); notifyMutation("rule.updated", { ruleId: id }); return jsonResponse({ rule: await hydrateRule(updated), nearDuplicates: duplicates.near });
      }
      if (m && method === "DELETE") {
        const id = m[0], existing = await get(STORES.rules, id);
        if (!existing) return errorResponse(new Error("Rule not found."), 404, "NOT_FOUND");
        await del(STORES.rules, id);
        await markDeleted("rule", id);
        notifyMutation("rule.deleted", { ruleId: id, immediate: true });
        return new Response(null, { status: 204 });
      }
      m = match(pathname, /\/api\/rules\/([^/]+)\/merge$/);
      if (m && method === "POST") {
        const target = await get(STORES.rules, m[0]); const body = await parseBody(options); const source = await get(STORES.rules, body.sourceRuleId); if (!target || !source) return errorResponse(new Error("Merge rule was not found."), 404, "NOT_FOUND"); if (target.id === source.id) return errorResponse(new Error("A rule cannot be merged into itself."), 400); const merged = normalizeRule({ ...target, pattern: body.pattern || target.pattern, ruleText: body.ruleText ?? target.ruleText, updatedAt: nowISO() }, target); merged.aliases = [...(target.aliases || []), { noteKind: canonicalNoteKind(source.noteKind, source.pattern), pattern: source.pattern, ruleText: source.ruleText }, ...(source.aliases || [])]; merged.reviewHistory = [...(target.reviewHistory || []), ...(source.reviewHistory || [])]; merged.successfulReviews = Number(target.successfulReviews || 0) + Number(source.successfulReviews || 0); await put(STORES.rules, merged); await del(STORES.rules, source.id); await markDeleted("rule", source.id); await synchronizeLogRules(); notifyMutation("rule.merged", { ruleId: target.id, removedRuleId: source.id, immediate: true }); return jsonResponse(await hydrateRule(merged));
      }
      m = match(pathname, /\/api\/rules\/([^/]+)\/reviews$/);
      if (m && method === "POST") {
        const rule = await get(STORES.rules, m[0]); if (!rule) return errorResponse(new Error("Rule not found."), 404, "NOT_FOUND"); const body = await parseBody(options), reviewedAt = nowISO(); const intervals = normalizeReviewIntervals(await getSetting("review_intervals", DEFAULT_REVIEW_INTERVALS)); const schedule = nextReviewSchedule(body.response, Number(rule.successfulReviews || 0), new Date(reviewedAt), intervals); const status = schedule.status || (["hard", "good", "partly_reliable", "reliable_today"].includes(body.response) ? "improving" : rule.status); const review = { id: uuid(), response: body.response, reviewedAt, intervalDays: schedule.intervalDays, nextReviewAt: schedule.nextReviewAt }; rule.reviewHistory = [review, ...(rule.reviewHistory || [])]; rule.status = status; rule.nextReviewAt = schedule.nextReviewAt; rule.successfulReviews = schedule.successfulReviews; rule.updatedAt = reviewedAt; await put(STORES.rules, rule); notifyMutation("rule.reviewed", { ruleId: rule.id }); return jsonResponse(await hydrateRule(rule));
      }

      if (pathname.endsWith("/api/export/all-forms.tsv") && method === "GET") return textResponse(allFormsToTsv(await formsForExport(await allForms())), "text/tab-separated-values; charset=utf-8", "ThunderShadow_Longitudinal_Log.tsv");
      if (pathname.endsWith("/api/export/active-rules.tsv") && method === "GET") return textResponse(activeRulesTsv(await allHydratedRules()), "text/tab-separated-values; charset=utf-8", "ThunderShadow_Active_Rules.tsv");
      if (pathname.endsWith("/api/export/anki.tsv") && method === "GET") {
        const formId = url.searchParams.get("formId");
        const form = formId ? await get(STORES.forms, formId) : null;
        if (formId && !form) return errorResponse(new Error("Form not found."), 404, "NOT_FOUND");
        const rules = (await allHydratedRules()).filter((rule) => !formId || rule.sourceFormId === formId || rule.occurrences.some((item) => item.formId === formId));
        return textResponse(activeRulesAnkiTsv(rules), "text/tab-separated-values; charset=utf-8", form ? `${safeFilename(form.name)}_ThunderShadow_Anki.tsv` : "ThunderShadow_Anki.tsv");
      }
      if (pathname.endsWith("/api/export/analytics.json") && method === "GET") { const filters = { startDate: url.searchParams.get("startDate") || undefined, endDate: url.searchParams.get("endDate") || undefined, formIds: (url.searchParams.get("formIds") || "").split(",").filter(Boolean) }; return textResponse(JSON.stringify(calculateAnalytics(await allForms(), filters), null, 2), "application/json; charset=utf-8", "ThunderShadow_Analytics.json"); }

      if (pathname.endsWith("/api/notes/upgrade") && method === "GET") return jsonResponse(await noteUpgradeStatus());
      if (pathname.endsWith("/api/notes/upgrade") && method === "POST") return jsonResponse(await upgradeNoteMetadata());
      if (pathname.endsWith("/api/settings") && method === "GET") {
        let storageRecovery = null;
        try { storageRecovery = JSON.parse(localStorage.getItem(STORAGE_RECOVERY_KEY) || "null"); } catch {}
        return jsonResponse({ uiScale: Number(await getSetting("ui_scale", 100)) || 100, reviewIntervals: normalizeReviewIntervals(await getSetting("review_intervals", DEFAULT_REVIEW_INTERVALS)), reviewShortcuts: normalizeReviewShortcuts(await getSetting("review_shortcuts", DEFAULT_REVIEW_SHORTCUTS)), backup: emergencyStorage ? { directory: "Disabled while IndexedDB is unavailable", retention: 0, intervalHours: 0 } : { directory: "Browser IndexedDB snapshots", retention: BACKUP_RETENTION, intervalHours: BACKUP_INTERVAL_HOURS }, schemaVersion: SCHEMA_VERSION, storage: { mode: emergencyStorage ? "localStorage-emergency" : "indexedDB", database: emergencyStorage ? null : activeDbName, recovery: storageRecovery } });
      }
      if (pathname.endsWith("/api/settings") && method === "PUT") {
        const body = await parseBody(options); let changed = false;
        if (body.uiScale != null) { const uiScale = Number(body.uiScale); if (!ZOOM_LEVELS.has(uiScale)) return errorResponse(new Error("UI scale must be 80–120 in 5% steps."), 400); const previous = Number(await getSetting("ui_scale", 100)) || 100; if (previous !== uiScale) { await setSetting("ui_scale", uiScale); changed = true; } }
        if (body.reviewIntervals != null) { const reviewIntervals = normalizeReviewIntervals(body.reviewIntervals, true); const previous = normalizeReviewIntervals(await getSetting("review_intervals", DEFAULT_REVIEW_INTERVALS)); if (JSON.stringify(previous) !== JSON.stringify(reviewIntervals)) { await setSetting("review_intervals", reviewIntervals); changed = true; } }
        if (body.reviewShortcuts != null) { const value = normalizeReviewShortcuts(body.reviewShortcuts, true); const previous = normalizeReviewShortcuts(await getSetting("review_shortcuts", DEFAULT_REVIEW_SHORTCUTS)); if (JSON.stringify(previous) !== JSON.stringify(value)) { await setSetting("review_shortcuts", value); changed = true; } }
        if (body.uiScale == null && body.reviewIntervals == null && body.reviewShortcuts == null) return errorResponse(new Error("No recognized setting was provided."), 400);
        if (changed) notifyMutation("settings.updated", { setting: body.reviewShortcuts != null ? "reviewShortcuts" : body.reviewIntervals != null ? "reviewIntervals" : "uiScale" });
        return jsonResponse({ uiScale: Number(await getSetting("ui_scale", 100)) || 100, reviewIntervals: normalizeReviewIntervals(await getSetting("review_intervals", DEFAULT_REVIEW_INTERVALS)), reviewShortcuts: normalizeReviewShortcuts(await getSetting("review_shortcuts", DEFAULT_REVIEW_SHORTCUTS)) });
      }

      return errorResponse(new Error("Browser API endpoint not found."), 404, "NOT_FOUND");
    } catch (error) {
      console.error("ThunderShadow browser API error", pathname, method, error);
      return errorResponse(error, 400);
    }
  }

  async function storageSummary() {
    const estimate = navigator.storage?.estimate ? await navigator.storage.estimate().catch(() => null) : null;
    return { forms: (await getAll(STORES.forms)).length, rules: (await getAll(STORES.rules)).length, backups: (await getAll(STORES.backups)).length, usage: estimate?.usage ?? null, quota: estimate?.quota ?? null };
  }

  window.ThunderShadowBrowserApi = { request, exportPackage, replacePackage, mergePackage, createSnapshot, storageSummary, allForms, allHydratedRules, getSetting, setSetting, getMeta, setMeta };
})();
