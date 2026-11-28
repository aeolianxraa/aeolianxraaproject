export const STORAGE_KEYS = Object.freeze({
  WRONG: 'ukmppd_wrong_ids',
  SAVED: 'ukmppd_saved_ids',
  MASTERED: 'ukmppd_mastered_ids',
  MASTERED_STASE: 'ukmppd_mastered_stase',
  WRONG_BANK: 'ukmppd_wrong_bank',
  SAVED_BANK: 'ukmppd_saved_bank',
  STREAK: 'ukmppd_streak_data',
  THEME: 'ukmppd_theme',
  CACHED_LABEL: 'ukmppd_cached_label',
  ACTIVE_UID: 'ukmppd_active_uid',
  THEME_TOUCHED: 'ukmppd_theme_touched',
  DIRTY_SYNC: 'ukmppd_dirty_sync'
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_STREAK_COUNT = 10000;

export function isValidIsoDate(dateStr) {
  if (typeof dateStr !== 'string' || !DATE_RE.test(dateStr)) return false;
  const [yStr, mStr, dStr] = dateStr.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (year >= 0 && year < 100) dt.setUTCFullYear(year, month - 1, day);
  if (Number.isNaN(dt.getTime())) return false;
  return dt.toISOString().slice(0, 10) === dateStr;
}

function clampStreakCount(value) {
  const rawCount = Number(value);
  if (!Number.isFinite(rawCount) || rawCount <= 0) return 0;
  return Math.min(MAX_STREAK_COUNT, Math.floor(rawCount));
}

export function getUtcTodayStr(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function getUtcYesterdayStr(todayStr = getUtcTodayStr()) {
  if (!isValidIsoDate(todayStr)) return '';
  try {
    const baseMs = Date.parse(`${todayStr}T00:00:00.000Z`);
    if (!Number.isFinite(baseMs)) return '';
    const yesterday = new Date(baseMs - 86400000).toISOString().slice(0, 10);
    return isValidIsoDate(yesterday) ? yesterday : '';
  } catch (_) {
    return '';
  }
}

export function createEmptyUserState(theme = 'dark') {
  return {
    masteredIds: [],
    masteredStaseMap: {},
    wrongIds: [],
    savedIds: [],
    streak: { count: 0, lastDate: '' },
    theme: theme === 'light' ? 'light' : 'dark'
  };
}

function uniqueStringList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sanitizeStaseMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()) {
      out[k.trim()] = v.trim();
    }
  }
  return out;
}

export function normalizeStreak(streak, todayStr = getUtcTodayStr()) {
  const safeToday = isValidIsoDate(todayStr) ? todayStr : getUtcTodayStr();
  const yesterdayStr = getUtcYesterdayStr(safeToday);
  const count = clampStreakCount(streak?.count);
  const lastDate = typeof streak?.lastDate === 'string' && isValidIsoDate(streak.lastDate)
    ? streak.lastDate
    : '';

  if (count <= 0 || !lastDate || (lastDate !== safeToday && lastDate !== yesterdayStr)) {
    return { count: 0, lastDate: '' };
  }

  return { count, lastDate };
}

export function mergeStreak(localStreak, serverStreak, todayStr = getUtcTodayStr()) {
  const safeToday = isValidIsoDate(todayStr) ? todayStr : getUtcTodayStr();
  const normLocal = normalizeStreak(localStreak, safeToday);
  const normServer = normalizeStreak(serverStreak, safeToday);
  const yesterdayStr = getUtcYesterdayStr(safeToday);

  let count = Math.max(normLocal.count, normServer.count);
  if (
    normServer.count > 0 &&
    normServer.lastDate === yesterdayStr &&
    normLocal.count > 0 &&
    normLocal.lastDate === safeToday
  ) {
    count = Math.max(normLocal.count, normServer.count + 1);
  } else if (
    normLocal.count > 0 &&
    normLocal.lastDate === yesterdayStr &&
    normServer.count > 0 &&
    normServer.lastDate === safeToday
  ) {
    count = Math.max(normServer.count, normLocal.count + 1);
  }
  count = clampStreakCount(count);

  let lastDate = '';
  if (normLocal.lastDate && normServer.lastDate) {
    lastDate = normLocal.lastDate >= normServer.lastDate ? normLocal.lastDate : normServer.lastDate;
  } else {
    lastDate = normLocal.lastDate || normServer.lastDate || '';
  }

  if (count === 0 || !lastDate) {
    return { count: 0, lastDate: '' };
  }
  return { count, lastDate };
}

export function sanitizeUserState(rawState, defaultTheme = 'dark') {
  const masteredIds = uniqueStringList(rawState?.masteredIds);
  const masteredSet = new Set(masteredIds);
  const wrongIds = uniqueStringList(rawState?.wrongIds).filter((id) => !masteredSet.has(id));
  const savedIds = uniqueStringList(rawState?.savedIds);
  const rawMap = sanitizeStaseMap(rawState?.masteredStaseMap);
  const masteredStaseMap = {};
  for (const id of masteredIds) {
    masteredStaseMap[id] = rawMap[id] || 'Umum';
  }
  const streakCount = clampStreakCount(rawState?.streak?.count);
  const streakLastDate = streakCount > 0 && typeof rawState?.streak?.lastDate === 'string' && isValidIsoDate(rawState.streak.lastDate)
    ? rawState.streak.lastDate
    : '';
  const streak = {
    count: streakLastDate ? streakCount : 0,
    lastDate: streakLastDate
  };
  const theme = rawState?.theme === 'light' || rawState?.theme === 'dark'
    ? rawState.theme
    : defaultTheme;

  return {
    masteredIds,
    masteredStaseMap,
    wrongIds,
    savedIds,
    streak,
    theme
  };
}

export function hasMeaningfulUserData(state) {
  if (!state || typeof state !== 'object') return false;
  if (Array.isArray(state.masteredIds) && state.masteredIds.length > 0) return true;
  if (Array.isArray(state.wrongIds) && state.wrongIds.length > 0) return true;
  if (Array.isArray(state.savedIds) && state.savedIds.length > 0) return true;
  if (state.masteredStaseMap && Object.keys(state.masteredStaseMap).length > 0) return true;
  if (state.streak && Number(state.streak.count) > 0) return true;
  return false;
}

export function mergeUserState(localState, serverState, options = {}) {
  const { todayStr = getUtcTodayStr(), themeTouched = false } = options;
  const local = sanitizeUserState(localState, 'dark');
  const hadLocalData = hasMeaningfulUserData(local) || Boolean(themeTouched);

  if (!serverState || typeof serverState !== 'object') {
    return {
      merged: {
        ...local,
        streak: normalizeStreak(local.streak, todayStr)
      },
      hadLocalData
    };
  }

  const server = sanitizeUserState(serverState, null);
  const savedIds = uniqueStringList([...server.savedIds, ...local.savedIds]);
  const masteredIds = uniqueStringList([...server.masteredIds, ...local.masteredIds]);
  const masteredSet = new Set(masteredIds);
  const wrongIds = uniqueStringList([...server.wrongIds, ...local.wrongIds]).filter(
    (id) => !masteredSet.has(id)
  );

  const rawLocalMap = sanitizeStaseMap(localState?.masteredStaseMap);
  const rawServerMap = sanitizeStaseMap(serverState?.masteredStaseMap);
  const masteredStaseMap = {};
  for (const id of masteredIds) {
    masteredStaseMap[id] = rawServerMap[id] || rawLocalMap[id] || 'Umum';
  }

  const streak = mergeStreak(local.streak, server.streak, todayStr);
  const serverTheme = serverState.theme === 'dark' || serverState.theme === 'light'
    ? serverState.theme
    : null;
  const localTheme = localState?.theme === 'dark' || localState?.theme === 'light'
    ? localState.theme
    : null;
  const theme = (serverTheme && !themeTouched)
    ? serverTheme
    : (localTheme || serverTheme || 'dark');

  return {
    merged: {
      masteredIds,
      masteredStaseMap,
      wrongIds,
      savedIds,
      streak,
      theme
    },
    hadLocalData
  };
}

export function findMissingBankIds(ids, existingBank = {}) {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const bank = existingBank && typeof existingBank === 'object' ? existingBank : {};
  const missing = [];
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) continue;
    seen.add(id);
    if (!Object.prototype.hasOwnProperty.call(bank, id) || !bank[id]) {
      missing.push(id);
    }
  }
  return missing;
}

export function hydrateBankFromPool(missingIds, questionsArray, existingBank = {}) {
  const nextBank = { ...(existingBank && typeof existingBank === 'object' ? existingBank : {}) };
  if (!Array.isArray(missingIds) || missingIds.length === 0 || !Array.isArray(questionsArray)) {
    return nextBank;
  }
  const missingSet = new Set(missingIds);
  for (const q of questionsArray) {
    if (q && typeof q.id === 'string' && missingSet.has(q.id)) {
      nextBank[q.id] = q;
    }
  }
  return nextBank;
}

function safeParseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

export function readLocalUserState(storage, todayStr = getUtcTodayStr()) {
  if (!storage) return createEmptyUserState('dark');
  const rawTheme = storage.getItem(STORAGE_KEYS.THEME);
  const theme = rawTheme === 'light' || rawTheme === 'dark' ? rawTheme : 'dark';
  const rawState = {
    masteredIds: safeParseJson(storage.getItem(STORAGE_KEYS.MASTERED), []),
    masteredStaseMap: safeParseJson(storage.getItem(STORAGE_KEYS.MASTERED_STASE), {}),
    wrongIds: safeParseJson(storage.getItem(STORAGE_KEYS.WRONG), []),
    savedIds: safeParseJson(storage.getItem(STORAGE_KEYS.SAVED), []),
    streak: normalizeStreak(safeParseJson(storage.getItem(STORAGE_KEYS.STREAK), { count: 0, lastDate: '' }), todayStr),
    theme
  };
  return sanitizeUserState(rawState, 'dark');
}

export function writeLocalUserState(storage, state) {
  if (!storage) return;
  const clean = sanitizeUserState(state, 'dark');
  storage.setItem(STORAGE_KEYS.WRONG, JSON.stringify(clean.wrongIds));
  storage.setItem(STORAGE_KEYS.SAVED, JSON.stringify(clean.savedIds));
  storage.setItem(STORAGE_KEYS.MASTERED, JSON.stringify(clean.masteredIds));
  storage.setItem(STORAGE_KEYS.MASTERED_STASE, JSON.stringify(clean.masteredStaseMap));
  storage.setItem(STORAGE_KEYS.STREAK, JSON.stringify(clean.streak));
  storage.setItem(STORAGE_KEYS.THEME, clean.theme);
}

export function clearAccountLocalState(storage, { resetTheme = true } = {}) {
  if (!storage) return createEmptyUserState('dark');
  const empty = createEmptyUserState('dark');
  storage.setItem(STORAGE_KEYS.WRONG, '[]');
  storage.setItem(STORAGE_KEYS.SAVED, '[]');
  storage.setItem(STORAGE_KEYS.MASTERED, '[]');
  storage.setItem(STORAGE_KEYS.MASTERED_STASE, '{}');
  storage.setItem(STORAGE_KEYS.WRONG_BANK, '{}');
  storage.setItem(STORAGE_KEYS.SAVED_BANK, '{}');
  storage.setItem(STORAGE_KEYS.STREAK, JSON.stringify(empty.streak));
  storage.removeItem(STORAGE_KEYS.ACTIVE_UID);
  storage.removeItem(STORAGE_KEYS.THEME_TOUCHED);
  storage.removeItem(STORAGE_KEYS.DIRTY_SYNC);
  if (resetTheme) {
    storage.setItem(STORAGE_KEYS.THEME, 'dark');
  }
  return empty;
}

/**
 * Menjalankan sinkronisasi sesi autentikasi secara deterministik (dipakai app.js dan tests).
 */
export async function reconcileSessionOnAuth({
  user,
  storage,
  client,
  todayStr = getUtcTodayStr()
}) {
  if (!user) {
    const prevUid = storage.getItem(STORAGE_KEYS.ACTIVE_UID);
    if (prevUid) {
      const cleared = clearAccountLocalState(storage);
      return { signedIn: false, clearedPreviousAccount: true, state: cleared, hasCloudDoc: false };
    }
    return {
      signedIn: false,
      clearedPreviousAccount: false,
      state: readLocalUserState(storage, todayStr),
      hasCloudDoc: false
    };
  }

  const prevUid = storage.getItem(STORAGE_KEYS.ACTIVE_UID);
  if (prevUid && prevUid !== user.uid) {
    clearAccountLocalState(storage);
  }

  const serverDoc = await client.fetchUserProgress(user.uid);
  const hasCloudDoc = Boolean(serverDoc);
  const dirtySync = storage.getItem(STORAGE_KEYS.DIRTY_SYNC) === '1';
  const themeTouched = storage.getItem(STORAGE_KEYS.THEME_TOUCHED) === '1';
  const isGuestTransition = !prevUid || prevUid !== user.uid;

  let finalState;
  if (isGuestTransition || dirtySync || !serverDoc) {
    const localSnapshot = readLocalUserState(storage, todayStr);
    const { merged, hadLocalData } = mergeUserState(localSnapshot, serverDoc, {
      todayStr,
      themeTouched
    });
    finalState = merged;
    writeLocalUserState(storage, finalState);
    if (!serverDoc || hadLocalData || dirtySync) {
      await client.saveUserProgress(user.uid, user.email || '', finalState, {
        isNew: !serverDoc,
        forceCreate: !serverDoc
      });
    }
  } else {
    finalState = sanitizeUserState(serverDoc, 'dark');
    finalState.streak = normalizeStreak(finalState.streak, todayStr);
    writeLocalUserState(storage, finalState);
  }

  storage.setItem(STORAGE_KEYS.ACTIVE_UID, user.uid);
  storage.removeItem(STORAGE_KEYS.THEME_TOUCHED);
  storage.removeItem(STORAGE_KEYS.DIRTY_SYNC);

  return {
    signedIn: true,
    clearedPreviousAccount: Boolean(prevUid && prevUid !== user.uid),
    state: finalState,
    hasCloudDoc: true
  };
}
