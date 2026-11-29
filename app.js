import { firebaseConfig } from './firebase-config.js?v=24';
import { createFirebaseClient, formatAuthError } from './firebase-client.js?v=44';
import {
  STORAGE_KEYS,
  normalizeStreak,
  findMissingBankIds,
  hydrateBankFromPool,
  reconcileSessionOnAuth,
  readLocalUserState,
  writeLocalUserState,
  mergeUserState,
  getUtcTodayStr
} from './sync-logic.js';

if ('serviceWorker' in navigator) {
  let swReloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!swReloaded && !isSessionActive) {
      swReloaded = true;
      window.location.reload();
    }
  });
  navigator.serviceWorker.register('./sw.js').then((reg) => {
    reg.update().catch(() => {});
  }).catch(() => {});
}

const ACTIVE_BATCH_CACHE = 'uknpdpd-active-batch';
const VIRTUAL_SESSION_URL = './data/chunks/_active-session.json';

const STORAGE_WRONG = STORAGE_KEYS.WRONG;
const STORAGE_SAVED = STORAGE_KEYS.SAVED;
const STORAGE_MASTERED = STORAGE_KEYS.MASTERED;
const STORAGE_MASTERED_STASE = STORAGE_KEYS.MASTERED_STASE;
const STORAGE_WRONG_BANK = STORAGE_KEYS.WRONG_BANK;
const STORAGE_SAVED_BANK = STORAGE_KEYS.SAVED_BANK;
const STORAGE_STREAK = STORAGE_KEYS.STREAK;
const STORAGE_THEME = STORAGE_KEYS.THEME;
const STORAGE_CACHED_LABEL = STORAGE_KEYS.CACHED_LABEL;

const TRYOUT_TARGET = 100;
const SERIOUS_TIERS = {
  lite: {
    key: 'lite',
    name: 'Versi Lite',
    count: 20,
    durationMin: 60,
    durationSec: 60 * 60,
    maxCheat: 10,
    maxHighlight: 10
  },
  medium: {
    key: 'medium',
    name: 'Versi Medium',
    count: 50,
    durationMin: 100,
    durationSec: 100 * 60,
    maxCheat: 5,
    maxHighlight: 5
  },
  uknpdpd: {
    key: 'uknpdpd',
    name: 'Versi UKNPDPD',
    count: 150,
    durationMin: 200,
    durationSec: 200 * 60,
    maxCheat: 3,
    maxHighlight: 3
  }
};
let selectedSeriousTier = 'lite';
let lastSessionWrongQuestions = [];

function getSeriousTier() {
  return SERIOUS_TIERS[selectedSeriousTier] || SERIOUS_TIERS.lite;
}

// =========================================================
// SISTEM RANK, LEVEL UP, XP ANTI-SPAM & LEADERBOARD HARIAN
// =========================================================
const STORAGE_XP = 'uknpdpd_user_xp';
const STORAGE_DAILY_STATS = 'uknpdpd_daily_stats';
const STORAGE_XP_CLAIMED_TODAY = 'uknpdpd_xp_claimed_today';
const STORAGE_BONUS_COOLDOWN = 'uknpdpd_bonus_cooldown';

const RANK_TIERS = [
  { level: 1, name: 'Koas Baru', icon: '🩺', minXp: 0 },
  { level: 2, name: 'Koas Jaga', icon: '📋', minXp: 300 },
  { level: 3, name: 'Dokter Internship', icon: '💉', minXp: 800 },
  { level: 4, name: 'Dokter Umum', icon: '⚕️', minXp: 1600 },
  { level: 5, name: 'Residen Senior', icon: '🏅', minXp: 3000 },
  { level: 6, name: 'Spesialis', icon: '🎖️', minXp: 5000 },
  { level: 7, name: 'Konsulen', icon: '👑', minXp: 8000 },
  { level: 8, name: 'One Shot Legend', icon: '🔥', minXp: 12000 }
];

let userXp = Math.max(0, Math.floor(Number(localStorage.getItem(STORAGE_XP)) || 0));
let sessionStartTimeMs = 0;

function getRankInfo(xpVal = userXp) {
  const safeXp = Math.max(0, Math.floor(Number(xpVal) || 0));
  let cur = RANK_TIERS[0];
  let next = null;
  for (let i = 0; i < RANK_TIERS.length; i++) {
    if (safeXp >= RANK_TIERS[i].minXp) {
      cur = RANK_TIERS[i];
      next = RANK_TIERS[i + 1] || null;
    }
  }
  const span = next ? (next.minXp - cur.minXp) : 1;
  const pct = next ? Math.min(100, Math.round(((safeXp - cur.minXp) / span) * 100)) : 100;
  return { ...cur, xp: safeXp, nextMinXp: next ? next.minXp : null, progressPct: pct };
}

function getLocalTodayKey() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function loadDailyStats() {
  const today = getLocalTodayKey();
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_DAILY_STATS) || '{}');
    if (parsed && parsed.date === today) {
      return {
        date: today,
        answered: Math.max(0, Math.floor(Number(parsed.answered) || 0)),
        correct: Math.max(0, Math.floor(Number(parsed.correct) || 0))
      };
    }
  } catch (_) {}
  return { date: today, answered: 0, correct: 0 };
}

function saveDailyStats(stats) {
  localStorage.setItem(STORAGE_DAILY_STATS, JSON.stringify(stats));
}

function loadClaimedTodaySet() {
  const today = getLocalTodayKey();
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_XP_CLAIMED_TODAY) || '{}');
    if (parsed && parsed.date === today && Array.isArray(parsed.ids)) {
      return new Set(parsed.ids);
    }
  } catch (_) {}
  return new Set();
}

function saveClaimedTodaySet(setObj) {
  localStorage.setItem(STORAGE_XP_CLAIMED_TODAY, JSON.stringify({
    date: getLocalTodayKey(),
    ids: [...setObj].slice(-1000)
  }));
}

function renderRankUI() {
  const info = getRankInfo(userXp);
  const daily = loadDailyStats();
  const acc = daily.answered > 0 ? Math.round((daily.correct / daily.answered) * 100) : 0;
  if ($('landRankIcon')) $('landRankIcon').textContent = info.icon;
  if ($('landRankName')) $('landRankName').textContent = info.name;
  if ($('landRankLevel')) $('landRankLevel').textContent = `Lv. ${info.level}`;
  if ($('landRankBar')) $('landRankBar').style.width = `${info.progressPct}%`;
  if ($('landRankXpText')) {
    const xpLabel = info.nextMinXp ? `${info.xp.toLocaleString('id-ID')} / ${info.nextMinXp.toLocaleString('id-ID')} XP` : `${info.xp.toLocaleString('id-ID')} XP (MAX)`;
    $('landRankXpText').textContent = `${xpLabel} • Hari ini: ${daily.answered} soal (${acc}% benar)`;
  }
}

function awardSessionXpAndStats({ mode, tierKey, total, answeredCount, correctCount, abortedByCheat, elapsedSec, correctQIds }) {
  const prevRank = getRankInfo(userXp);
  const daily = loadDailyStats();
  const claimedSet = loadClaimedTodaySet();

  // Anti-spam: hitung hanya soal unik hari ini untuk XP per-soal
  let freshCorrect = 0;
  (correctQIds || []).forEach((qid) => {
    if (!claimedSet.has(qid)) {
      claimedSet.add(qid);
      freshCorrect++;
    }
  });
  saveClaimedTodaySet(claimedSet);

  // Update statistik harian (hanya soal yang benar-benar dijawab & tidak terlalu instan)
  const validPace = elapsedSec >= Math.max(5, answeredCount * 1.5);
  if (answeredCount > 0 && validPace) {
    daily.answered += answeredCount;
    daily.correct += correctCount;
    saveDailyStats(daily);
  }

  let perQRate = 3;
  if (mode === 'serious') {
    perQRate = tierKey === 'uknpdpd' ? 6 : (tierKey === 'medium' ? 5 : 4);
  }
  const perQXp = freshCorrect * perQRate;

  let bonusXp = 0;
  let antiSpamNote = '';
  const pct = total > 0 ? Math.round((correctCount / total) * 100) : 0;

  if (mode === 'cbt' || mode === 'serious') {
    const minAnsweredRatio = mode === 'serious' ? 0.6 : 0.5;
    const minAnswered = Math.max(1, Math.ceil(total * minAnsweredRatio));
    const minSec = mode === 'cbt' ? Math.max(180, answeredCount * 3) : Math.max(60, answeredCount * 3);

    // Cooldown anti-spam: maks 1x bonus per mode/tier setiap 30 menit
    const cdKey = `${mode}_${tierKey || 'std'}`;
    let cdMap = {};
    try { cdMap = JSON.parse(localStorage.getItem(STORAGE_BONUS_COOLDOWN) || '{}'); } catch (_) {}
    const lastBonusMs = Number(cdMap[cdKey]) || 0;
    const inCooldown = (Date.now() - lastBonusMs) < (30 * 60 * 1000);

    if (abortedByCheat) {
      antiSpamNote = '⚠️ Bonus XP dibatalkan karena pelanggaran Anti-Cheat.';
    } else if (answeredCount < minAnswered || elapsedSec < minSec) {
      antiSpamNote = `⚠️ Bonus XP tidak diberikan (Anti-Spam: minimal ${minAnswered} soal terjawab & durasi wajar).`;
    } else if (inCooldown) {
      antiSpamNote = '⏳ Bonus XP sesi sedang cooldown (maks 1× bonus per 30 menit).';
    } else {
      if (mode === 'cbt') {
        if (pct >= 40) bonusXp = 120;
        else antiSpamNote = 'ℹ️ Akurasi minimal 40% untuk bonus selesai Tryout CBT.';
      } else if (mode === 'serious') {
        const passed = pct >= 60;
        if (tierKey === 'uknpdpd') bonusXp = passed ? 700 : 450;
        else if (tierKey === 'medium') bonusXp = passed ? 260 : 180;
        else bonusXp = passed ? 120 : 80;
      }
      if (bonusXp > 0) {
        cdMap[cdKey] = Date.now();
        localStorage.setItem(STORAGE_BONUS_COOLDOWN, JSON.stringify(cdMap));
      }
    }
  }

  const gainedXp = perQXp + bonusXp;
  if (gainedXp > 0) {
    userXp += gainedXp;
    localStorage.setItem(STORAGE_XP, String(userXp));
  }
  const newRank = getRankInfo(userXp);
  const leveledUp = newRank.level > prevRank.level;

  renderRankUI();
  syncDailyLeaderboardIfLoggedIn();

  return { gainedXp, perQXp, bonusXp, antiSpamNote, prevRank, newRank, leveledUp };
}

async function syncDailyLeaderboardIfLoggedIn() {
  try {
    if (!currentUser || !isUserVerified(currentUser) || !firebaseClient?.isReady()) return;
    const daily = loadDailyStats();
    if (daily.answered <= 0) return;
    const info = getRankInfo(userXp);
    const rawName = (currentUser.email || 'Dokter').split('@')[0];
    const displayName = rawName.charAt(0).toUpperCase() + rawName.slice(1);
    await firebaseClient.saveDailyLeaderboardEntry(currentUser.uid, {
      date: daily.date,
      displayName,
      answered: daily.answered,
      correct: daily.correct,
      xp: info.xp,
      level: info.level,
      rankName: info.name,
      rankIcon: info.icon
    });
  } catch (_) {}
}

async function openLeaderboardModal() {
  const modal = $('leaderboardModal');
  if (!modal) return;
  modal.classList.remove('hidden');

  const info = getRankInfo(userXp);
  const daily = loadDailyStats();
  const acc = daily.answered > 0 ? Math.round((daily.correct / daily.answered) * 100) : 0;
  if ($('lbDateSub')) $('lbDateSub').textContent = `Tanggal ${daily.date} • Diurutkan dari soal terbanyak & % benar`;
  if ($('lbMySummary')) {
    const nextTxt = info.nextMinXp ? `${info.xp.toLocaleString('id-ID')} / ${info.nextMinXp.toLocaleString('id-ID')} XP` : `${info.xp.toLocaleString('id-ID')} XP (MAX)`;
    $('lbMySummary').innerHTML = `
      <div class="lb-me-row">
        <span class="lb-me-icon">${info.icon}</span>
        <div class="lb-me-info">
          <strong>${info.name} <span class="rank-lv-pill">Lv. ${info.level}</span></strong>
          <span>${nextTxt} • Hari ini: <strong>${daily.answered} soal</strong> (${acc}% benar)</span>
        </div>
      </div>
      <div class="progress-track progress-thin" style="margin-top:8px;">
        <div class="progress-fill" style="width:${info.progressPct}%"></div>
      </div>
    `;
  }

  const wrap = $('lbListWrap');
  if (!wrap) return;
  wrap.innerHTML = '<p class="subtitle" style="text-align:center;padding:16px 0;">Memuat peringkat hari ini...</p>';

  try {
    if (!firebaseClient?.isReady()) {
      await firebaseClient?.init?.();
    }
    if (!firebaseClient?.isReady()) {
      wrap.innerHTML = '<p class="subtitle" style="text-align:center;padding:14px;">Leaderboard membutuhkan koneksi internet &amp; akun Firebase aktif.</p>';
      return;
    }
    const rows = await firebaseClient.fetchDailyLeaderboard(daily.date, 20);
    if (!rows.length) {
      wrap.innerHTML = '<p class="subtitle" style="text-align:center;padding:18px;">Belum ada yang menyelesaikan soal hari ini. Jadilah #1 hari ini! 🚀</p>';
      return;
    }
    wrap.innerHTML = rows.map((r, idx) => {
      const medal = idx === 0 ? '🥇' : (idx === 1 ? '🥈' : (idx === 2 ? '🥉' : `#${idx + 1}`));
      const isMe = currentUser && r.uid === currentUser.uid;
      return `
        <div class="lb-row ${isMe ? 'lb-row-me' : ''}">
          <div class="lb-rank">${medal}</div>
          <div class="lb-user">
            <strong>${r.displayName}${isMe ? ' (Kamu)' : ''}</strong>
            <span>${r.rankIcon} ${r.rankName} • Lv.${r.level} • ${r.xp.toLocaleString('id-ID')} XP</span>
          </div>
          <div class="lb-score">
            <strong>${r.answered} soal</strong>
            <span class="lb-acc">${r.accuracy}% benar</span>
          </div>
        </div>
      `;
    }).join('');
  } catch (err) {
    wrap.innerHTML = '<p class="subtitle" style="text-align:center;padding:14px;">Leaderboard harian sementara belum dapat dimuat. Pastikan koneksi internet aktif lalu coba beberapa saat lagi.</p>';
  }
}


function playResultAudio(kind) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const playNote = (freq, start, dur, type = 'triangle', vol = 0.14) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now + start);
      gain.gain.setValueAtTime(0.001, now + start);
      gain.gain.exponentialRampToValueAtTime(vol, now + start + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, now + start + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + start);
      osc.stop(now + start + dur + 0.02);
    };
    if (kind === 'pass') {
      // Celebratory major fanfare arpeggio (C5-E5-G5-C6 + chord)
      playNote(523.25, 0.0, 0.22, 'triangle', 0.16);
      playNote(659.25, 0.14, 0.22, 'triangle', 0.16);
      playNote(783.99, 0.28, 0.24, 'triangle', 0.17);
      playNote(1046.5, 0.44, 0.65, 'triangle', 0.20);
      playNote(659.25, 0.44, 0.65, 'sine', 0.10);
      playNote(783.99, 0.44, 0.65, 'sine', 0.10);
    } else if (kind === 'fail') {
      // Warm gentle encouraging cadence (A4-G4-E4-G4)
      playNote(440.0, 0.0, 0.28, 'sine', 0.12);
      playNote(392.0, 0.22, 0.28, 'sine', 0.12);
      playNote(329.63, 0.44, 0.32, 'sine', 0.12);
      playNote(392.0, 0.72, 0.55, 'triangle', 0.13);
    } else if (kind === 'highlight') {
      playNote(880.0, 0.0, 0.12, 'sine', 0.09);
      playNote(1174.66, 0.08, 0.16, 'sine', 0.08);
    }
    setTimeout(() => ctx.close().catch(() => {}), 2000);
  } catch (_) {}
}

function launchConfetti() {
  const wrap = $('resultConfetti');
  if (!wrap) return;
  wrap.innerHTML = '';
  wrap.classList.remove('hidden');
  const colors = ['#38bdf8', '#22c55e', '#f59e0b', '#ec4899', '#a855f7', '#facc15'];
  for (let i = 0; i < 42; i++) {
    const piece = document.createElement('span');
    piece.className = 'confetti-piece';
    piece.style.left = `${Math.random() * 100}%`;
    piece.style.background = colors[i % colors.length];
    piece.style.animationDelay = `${(Math.random() * 0.9).toFixed(2)}s`;
    piece.style.animationDuration = `${(2.0 + Math.random() * 1.4).toFixed(2)}s`;
    piece.style.transform = `rotate(${Math.floor(Math.random() * 360)}deg)`;
    wrap.appendChild(piece);
  }
}

let manifest = null;
let fallbackQuestions = null; // Hanya dipakai jika manifest.json belum ada
let sessionQuestions = [];
let currentIndex = 0;

let selectedMode = 'practice'; // 'practice' | 'cbt' | 'serious'
let selectedStase = ''; // nama stase | 'Pernah Salah' | 'Bookmark'
let selectedBatchIndex = 1;
let activeBatchMeta = null; // { staseName, staseSlug, batchIndex, totalBatches, path }

let isReviewing = false;
let isSessionActive = false;
let showHighlight = false;
let comboCount = 0;

let answers = {}; // { qId: 'A' }
let flagged = new Set();
let wrongIds = new Set();
let savedIds = new Set();
let masteredIds = new Set();
let masteredStaseMap = {};
let wrongBank = {};
let savedBank = {};

const firebaseClient = createFirebaseClient({ config: firebaseConfig });
let currentUser = null;
let hasCloudDoc = false;
let needsInitialReconcile = false;
let authListenerAttached = false;
let authAttachInFlight = false;
let pendingAuthRetryOnOnline = false;
let syncStatus = 'idle'; // 'idle' | 'syncing' | 'synced' | 'offline' | 'error'
let lastSyncErrorMsg = '';
let lastCloudPullAt = 0;
let syncTimer = null;
let activeAuthTab = 'login';
let isAuthGateMode = false;
let authQueue = Promise.resolve();
let isHydratingBanks = false;
let pendingHydration = false;

const SESSION_GUEST_CHOSEN_KEY = 'ukmppd_guest_chosen';

function hasChosenGuestInSession() {
  try {
    return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(SESSION_GUEST_CHOSEN_KEY) === '1';
  } catch (_) {
    return false;
  }
}

function markGuestChosenInSession() {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(SESSION_GUEST_CHOSEN_KEY, '1');
    }
  } catch (_) {
    // Abaikan jika sessionStorage tidak tersedia
  }
}

function isUserVerified(user) {
  return Boolean(user) && user.emailVerified !== false;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function safeJsonStringArray(raw) {
  const parsed = safeJsonParse(raw, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item) => typeof item === 'string' && item.trim());
}

function safeJsonObject(raw) {
  const parsed = safeJsonParse(raw, {});
  return isPlainObject(parsed) ? parsed : {};
}

function loadStateFromLocal() {
  wrongIds = new Set(safeJsonStringArray(localStorage.getItem(STORAGE_WRONG)));
  savedIds = new Set(safeJsonStringArray(localStorage.getItem(STORAGE_SAVED)));
  masteredIds = new Set(safeJsonStringArray(localStorage.getItem(STORAGE_MASTERED)));
  masteredStaseMap = safeJsonObject(localStorage.getItem(STORAGE_MASTERED_STASE));
  wrongBank = safeJsonObject(localStorage.getItem(STORAGE_WRONG_BANK));
  savedBank = safeJsonObject(localStorage.getItem(STORAGE_SAVED_BANK));
}

// One-time reset cache & Pernah Salah ke 0 di setiap device pengguna
const ONE_TIME_RESET_KEY = 'uknpdpd_reset_wrong_20261129';
if (localStorage.getItem(ONE_TIME_RESET_KEY) !== '1') {
  localStorage.removeItem(STORAGE_WRONG);
  localStorage.removeItem(STORAGE_WRONG_BANK);
  localStorage.removeItem(STORAGE_CACHED_LABEL);
  localStorage.removeItem('uknpdpd_bank_version');
  localStorage.setItem(ONE_TIME_RESET_KEY, '1');
  if ('caches' in window) {
    caches.keys().then((keys) => keys.forEach((k) => caches.delete(k))).catch(() => {});
  }
}

loadStateFromLocal();

let timerInterval = null;
let secondsLeft = 0;

// Anti-cheat, pause & highlight quota state (Mode Serius)
let cheatStrikes = 0;
let lastCheatTime = 0;
let isPaused = false;
let seriousHighlightedIds = new Set();

const $ = (id) => document.getElementById(id);

function initTheme() {
  const saved = localStorage.getItem(STORAGE_THEME) || 'dark';
  applyTheme(saved, { markTouched: false, skipSync: true });
  initQuizFontSize();
}

const STORAGE_QUIZ_FONT = 'uknpdpd_quiz_font_size';
const STORAGE_AUTO_NEXT = 'uknpdpd_auto_next';
let autoNextEnabled = localStorage.getItem(STORAGE_AUTO_NEXT) === '1';
let autoNextTimer = null;

function updateAutoNextBtn() {
  const btn = $('btnAutoNext');
  if (!btn) return;
  const isPractice = selectedMode === 'practice';
  btn.classList.toggle('hidden', isPractice || isReviewing);
  btn.classList.toggle('active', autoNextEnabled);
  btn.textContent = autoNextEnabled ? '▷ Auto ON' : '▷ Auto OFF';
}

function applyQuizFontSize(size) {
  const valid = ['sm', 'md', 'lg'].includes(size) ? size : 'sm';
  const quizView = $('viewQuiz');
  if (quizView) quizView.setAttribute('data-quiz-font', valid);
  localStorage.setItem(STORAGE_QUIZ_FONT, valid);
  document.querySelectorAll('.font-size-btn').forEach((btn) => {
    const isActive = btn.dataset.font === valid;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  });
}

function initQuizFontSize() {
  const saved = localStorage.getItem(STORAGE_QUIZ_FONT) || 'sm';
  applyQuizFontSize(saved);
  document.querySelectorAll('.font-size-btn').forEach((btn) => {
    btn.onclick = () => applyQuizFontSize(btn.dataset.font);
  });
  const autoBtn = $('btnAutoNext');
  if (autoBtn) {
    autoBtn.onclick = () => {
      autoNextEnabled = !autoNextEnabled;
      localStorage.setItem(STORAGE_AUTO_NEXT, autoNextEnabled ? '1' : '0');
      updateAutoNextBtn();
    };
  }
  const sidebar = $('quizSidebar');
  const toggleBtn = $('btnToggleSidebarNav');
  if (sidebar && toggleBtn) {
    const isMobile = window.matchMedia('(max-width: 899px)').matches;
    sidebar.classList.toggle('collapsed', isMobile);
    toggleBtn.setAttribute('aria-expanded', isMobile ? 'false' : 'true');
    toggleBtn.onclick = () => {
      const collapsed = sidebar.classList.toggle('collapsed');
      toggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    };
  }
}

function renderSidebarNav() {
  const grid = $('sidebarNavGrid');
  if (!grid) return;
  grid.innerHTML = '';
  let answeredCount = 0;
  let flaggedCount = 0;
  const showResultColors = selectedMode === 'practice' || isReviewing;
  sessionQuestions.forEach((q, idx) => {
    const userAns = answers[q.id];
    const isAns = Boolean(userAns);
    const isFlag = flagged.has(q.id);
    if (isAns) answeredCount++;
    if (isFlag) flaggedCount++;
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'nav-cell';
    if (idx === currentIndex) cell.classList.add('current');
    if (showResultColors && isAns) {
      cell.classList.add(userAns === q.answer ? 'nav-correct' : 'nav-wrong');
    } else if (isFlag) {
      cell.classList.add('flagged');
    } else if (isAns) {
      cell.classList.add('answered');
    }
    cell.textContent = idx + 1;
    cell.onclick = () => {
      clearTimeout(autoNextTimer);
      currentIndex = idx;
      showHighlight = isReviewing;
      if (window.matchMedia('(max-width: 899px)').matches && $('quizSidebar')) {
        $('quizSidebar').classList.add('collapsed');
        if ($('btnToggleSidebarNav')) $('btnToggleSidebarNav').setAttribute('aria-expanded', 'false');
      }
      renderQuestion();
    };
    grid.appendChild(cell);
  });
  const emptyCount = Math.max(0, sessionQuestions.length - answeredCount);
  if ($('sideStatAnswered')) $('sideStatAnswered').textContent = answeredCount;
  if ($('sideStatFlagged')) $('sideStatFlagged').textContent = flaggedCount;
  if ($('sideStatEmpty')) $('sideStatEmpty').textContent = emptyCount;
  if ($('sideNavMini')) $('sideNavMini').textContent = `${answeredCount}/${sessionQuestions.length}`;
}

function applyTheme(theme, opts = {}) {
  const { markTouched = false, skipSync = false } = opts;
  const validTheme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', validTheme);
  localStorage.setItem(STORAGE_THEME, validTheme);
  if (markTouched && !currentUser) {
    localStorage.setItem(STORAGE_KEYS.THEME_TOUCHED, '1');
  }
  if ($('btnTheme')) {
    $('btnTheme').textContent = validTheme === 'dark' ? '☀' : '☾';
  }
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', validTheme === 'dark' ? '#080d1a' : '#f1f5f9');
  if (!skipSync) {
    scheduleCloudSync();
  }
}

function getTodayStr() {
  return getUtcTodayStr();
}

function loadStreak() {
  const raw = safeJsonParse(localStorage.getItem(STORAGE_STREAK), { count: 0, lastDate: '' });
  return normalizeStreak(isPlainObject(raw) ? raw : { count: 0, lastDate: '' }, getTodayStr());
}

function recordStudyActivity() {
  const data = loadStreak();
  const today = getTodayStr();
  let changed = false;
  if (data.lastDate !== today) {
    data.count = (data.count || 0) + 1;
    data.lastDate = today;
    localStorage.setItem(STORAGE_STREAK, JSON.stringify(data));
    changed = true;
  }
  if ($('streakCount')) $('streakCount').textContent = data.count;
  if (changed) scheduleCloudSync();
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function saveLocal(opts = {}) {
  localStorage.setItem(STORAGE_WRONG, JSON.stringify([...wrongIds]));
  localStorage.setItem(STORAGE_SAVED, JSON.stringify([...savedIds]));
  localStorage.setItem(STORAGE_MASTERED, JSON.stringify([...masteredIds]));
  localStorage.setItem(STORAGE_MASTERED_STASE, JSON.stringify(masteredStaseMap));
  try {
    localStorage.setItem(STORAGE_WRONG_BANK, JSON.stringify(wrongBank));
    localStorage.setItem(STORAGE_SAVED_BANK, JSON.stringify(savedBank));
  } catch (_) {
    // Abaikan jika storage penuh
  }
  if (!opts.skipSync) {
    scheduleCloudSync();
  }
}

function getCurrentUserStateSnapshot() {
  return {
    masteredIds: [...masteredIds],
    masteredStaseMap: { ...masteredStaseMap },
    wrongIds: [...wrongIds],
    savedIds: [...savedIds],
    streak: loadStreak(),
    xp: userXp,
    dailyStats: loadDailyStats(),
    theme: localStorage.getItem(STORAGE_THEME) === 'light' ? 'light' : 'dark'
  };
}

function applyUserStateToUi(state) {
  const safeState = isPlainObject(state) ? state : {};
  const nextWrong = new Set(Array.isArray(safeState.wrongIds) ? safeState.wrongIds : []);
  const nextSaved = new Set(Array.isArray(safeState.savedIds) ? safeState.savedIds : []);
  const nextMastered = new Set(Array.isArray(safeState.masteredIds) ? safeState.masteredIds : []);
  const nextMap = isPlainObject(safeState.masteredStaseMap) ? { ...safeState.masteredStaseMap } : {};
  const srvXp = Math.max(0, Math.floor(Number(safeState.xp) || 0));
  if (srvXp > userXp) { userXp = srvXp; localStorage.setItem(STORAGE_XP, String(userXp)); }
  if (safeState.dailyStats && safeState.dailyStats.date === getLocalTodayKey()) {
    const curD = loadDailyStats();
    const mAns = Math.max(curD.answered, Math.floor(Number(safeState.dailyStats.answered) || 0));
    const mCor = Math.max(curD.correct, Math.floor(Number(safeState.dailyStats.correct) || 0));
    saveDailyStats({ date: curD.date, answered: mAns, correct: Math.min(mAns, mCor) });
  }

  const nextWrongBank = {};
  for (const id of nextWrong) {
    if (isPlainObject(wrongBank) && wrongBank[id]) nextWrongBank[id] = wrongBank[id];
  }
  const nextSavedBank = {};
  for (const id of nextSaved) {
    if (isPlainObject(savedBank) && savedBank[id]) nextSavedBank[id] = savedBank[id];
  }

  wrongIds = nextWrong;
  savedIds = nextSaved;
  masteredIds = nextMastered;
  masteredStaseMap = nextMap;
  wrongBank = nextWrongBank;
  savedBank = nextSavedBank;

  const nextStreak = isPlainObject(safeState.streak) ? safeState.streak : { count: 0, lastDate: '' };
  localStorage.setItem(STORAGE_STREAK, JSON.stringify(nextStreak));
  applyTheme(safeState.theme || 'dark', { markTouched: false, skipSync: true });
  saveLocal({ skipSync: true });
  refreshAppUI();
  hydrateMissingBanks();
}

async function hydrateMissingBanks() {
  if (isHydratingBanks) {
    pendingHydration = true;
    return;
  }
  const missingWrong = findMissingBankIds([...wrongIds], wrongBank);
  const missingSaved = findMissingBankIds([...savedIds], savedBank);
  if (missingWrong.length === 0 && missingSaved.length === 0) return;

  isHydratingBanks = true;
  refreshAppUI();
  try {
    let pool = Array.isArray(fallbackQuestions) ? fallbackQuestions : null;
    if (!pool) {
      try {
        const bust = manifest?.version ? `?v=${encodeURIComponent(manifest.version)}` : `?t=${Date.now()}`;
        const res = await fetch('./questions.json' + bust, { cache: 'no-store' });
        if (res.ok) {
          pool = await res.json();
          fallbackQuestions = pool;
        }
      } catch (_) {
        // Fallback ke chunk manifest jika questions.json tidak tersedia
      }
    }
    if (!pool && manifest?.stases?.length) {
      const paths = [];
      manifest.stases.forEach((s) => {
        (s.batches || []).forEach((b) => {
          if (b.path) paths.push(b.path);
        });
      });
      const chunks = await Promise.all(
        paths.map(async (p) => {
          try {
            const r = await fetch('./' + p.replace(/^\.\//, ''));
            return r.ok ? await r.json() : [];
          } catch (_) {
            return [];
          }
        })
      );
      pool = chunks.flat();
    }
    if (Array.isArray(pool) && pool.length > 0) {
      const activeMissingWrong = findMissingBankIds([...wrongIds], wrongBank);
      const activeMissingSaved = findMissingBankIds([...savedIds], savedBank);
      if (activeMissingWrong.length > 0 || activeMissingSaved.length > 0) {
        if (activeMissingWrong.length > 0) {
          wrongBank = hydrateBankFromPool(activeMissingWrong, pool, wrongBank);
        }
        if (activeMissingSaved.length > 0) {
          savedBank = hydrateBankFromPool(activeMissingSaved, pool, savedBank);
        }
        saveLocal({ skipSync: true });
      }
    }
  } finally {
    isHydratingBanks = false;
    refreshAppUI();
    if (pendingHydration) {
      pendingHydration = false;
      await hydrateMissingBanks();
    }
  }
}

// === Cache API: Simpan 1 batch/sesi aktif, hapus batch lama setelah batch baru berhasil turun ===
async function replaceActiveCache(url, jsonData, label) {
  if (!('caches' in window)) return;
  const cache = await caches.open(ACTIVE_BATCH_CACHE);
  const existingKeys = await cache.keys();
  const response = new Response(JSON.stringify(jsonData), {
    headers: { 'Content-Type': 'application/json' }
  });
  await cache.put(url, response);
  // Hapus semua cache batch sebelumnya agar tidak memberatkan penyimpanan HP
  await Promise.all(
    existingKeys
      .filter((req) => new URL(req.url).pathname !== new URL(url, location.href).pathname)
      .map((req) => cache.delete(req))
  );
  if (label) localStorage.setItem(STORAGE_CACHED_LABEL, label);
}

async function clearActiveBatchCache() {
  localStorage.removeItem(STORAGE_CACHED_LABEL);
  if (!('caches' in window)) return;
  try {
    await caches.delete(ACTIVE_BATCH_CACHE);
  } catch (_) {}
}

async function fetchBatchWithOfflineCache(batchPath, label) {
  const url = './' + batchPath.replace(/^\.\//, '');

  // Jika sedang online, ambil versi terbaru dari server lalu perbarui cache aktif
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    try {
      const bust = manifest?.version ? `?v=${encodeURIComponent(manifest.version)}` : '';
      const res = await fetch(url + bust, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        await replaceActiveCache(url, data, label);
        return data;
      }
    } catch (_) {
      // Fallback ke cache offline di bawah
    }
  }

  // Mode offline atau gagal jaringan: gunakan cache batch aktif
  if ('caches' in window) {
    const cache = await caches.open(ACTIVE_BATCH_CACHE);
    const cached = await cache.match(url, { ignoreSearch: true });
    if (cached) {
      return await cached.json();
    }
  }

  throw new Error('Batch soal belum tersedia secara offline.');
}

async function buildRandomCrossStaseSession(targetCount, label) {
  if (!manifest || !manifest.stases.length) {
    if (fallbackQuestions) {
      return shuffleArray(fallbackQuestions).slice(0, targetCount);
    }
    throw new Error('Manifest soal tidak tersedia.');
  }

  // Ambil batch secara merata lintas stase (round-robin teracak) agar tidak cuma 1 stase
  const staseBuckets = shuffleArray(manifest.stases).map((s) => ({
    name: s.name,
    batches: shuffleArray(s.batches)
  }));

  const selectedBatchPaths = [];
  let estimatedCount = 0;
  let round = 0;

  while (estimatedCount < targetCount) {
    let addedInRound = false;
    for (const bucket of staseBuckets) {
      if (round < bucket.batches.length) {
        selectedBatchPaths.push(bucket.batches[round].path);
        estimatedCount += bucket.batches[round].count;
        addedInRound = true;
        if (estimatedCount >= targetCount + 25) break; // sedikit buffer untuk variasi acak
      }
    }
    if (!addedInRound) break;
    round++;
  }

  // Fetch paralel chunk yang dibutuhkan
  const fetchedArrays = await Promise.all(
    selectedBatchPaths.map(async (p) => {
      const res = await fetch('./' + p.replace(/^\.\//, ''));
      if (!res.ok) throw new Error(`Gagal unduh ${p}`);
      return res.json();
    })
  );

  const pool = fetchedArrays.flat();
  const picked = shuffleArray(pool).slice(0, targetCount);

  // Simpan HANYA paket tryout/serius ini ke cache aktif (hapus batch lama)
  await replaceActiveCache(VIRTUAL_SESSION_URL, picked, label);
  return picked;
}

async function init() {
  initTheme();
  $('streakCount').textContent = loadStreak().count;

  try {
    const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
    const manifestUrl = isOnline ? `./data/manifest.json?t=${Date.now()}` : './data/manifest.json';
    const res = await fetch(manifestUrl, isOnline ? { cache: 'no-store' } : {});
    if (res.ok) {
      manifest = await res.json();
    } else {
      throw new Error('No manifest');
    }
  } catch (_) {
    // Fallback ke questions.json jika manifest belum dibuat
    try {
      const res = await fetch('./questions.json');
      fallbackQuestions = await res.json();
      const byStase = new Map();
      fallbackQuestions.forEach((q) => {
        const s = q.stase || 'Umum';
        if (!byStase.has(s)) byStase.set(s, []);
        byStase.get(s).push(q);
      });
      manifest = {
        batchSize: 50,
        totalQuestions: fallbackQuestions.length,
        stases: [...byStase.entries()].map(([name, list]) => {
          const batches = [];
          for (let i = 0; i < list.length; i += 50) {
            batches.push({
              index: Math.floor(i / 50) + 1,
              count: Math.min(50, list.length - i),
              path: null
            });
          }
          return { name, slug: name.toLowerCase(), total: list.length, batches };
        })
      };
    } catch (e) {
      alert('Gagal memuat bank soal. Jalankan lewat local server atau GitHub Pages.');
      return;
    }
  }

  if (manifest.stases.length > 0) {
    selectedStase = manifest.stases[0].name;
  } else {
    selectedStase = 'Pernah Salah';
  }

  renderHomeContent();
  updateLandingDashboard();
  showView('viewLanding');
  bindEvents();
  initAuthAndSync();
  const isOnlineNow = typeof navigator === 'undefined' || navigator.onLine !== false;
  if (isOnlineNow && manifest?.version && localStorage.getItem('uknpdpd_bank_version') !== manifest.version) {
    wrongBank = {};
    savedBank = {};
    localStorage.setItem('uknpdpd_bank_version', manifest.version);
    clearActiveBatchCache();
  }
  hydrateMissingBanks();
}

function updateLandingDashboard() {
  const totalQ = manifest ? manifest.totalQuestions : 0;
  const pct = totalQ > 0 ? Math.round((masteredIds.size / totalQ) * 100) : 0;
  if ($('landStatTotal')) $('landStatTotal').textContent = totalQ;
  if ($('landStatPct')) $('landStatPct').textContent = `${pct}%`;
  if ($('landStatBar')) $('landStatBar').style.width = `${pct}%`;
  if ($('landStatWrong')) $('landStatWrong').textContent = wrongIds.size;
  renderRankUI();
}

function showView(viewId) {
  ['viewLanding', 'viewHome', 'viewQuiz', 'viewResult', 'viewMateriList', 'viewMateriDetail'].forEach((id) => {
    const el = $(id);
    if (!el) return;
    const active = id === viewId;
    el.classList.toggle('hidden', !active);
    if (active) {
      el.classList.remove('view-enter');
      void el.offsetWidth;
      el.classList.add('view-enter');
    }
  });
  const inQuiz = viewId === 'viewQuiz';
  $('btnNavGrid').classList.toggle('hidden', !inQuiz);
  $('streakPill').classList.toggle('hidden', inQuiz);
  if ($('btnMateriTop')) $('btnMateriTop').classList.toggle('hidden', inQuiz);
  if ($('btnAuthTop')) $('btnAuthTop').classList.toggle('hidden', inQuiz);
  if (inQuiz && $('authModal')) $('authModal').classList.add('hidden');
  if (!inQuiz) {
    clearInterval(timerInterval);
    $('timerBadge').classList.add('hidden');
    $('cheatBadge').classList.add('hidden');
    $('btnPause').classList.add('hidden');
    $('pauseModal').classList.add('hidden');
    $('viewQuiz').classList.remove('quiz-blurred');
    isPaused = false;
    isSessionActive = false;
  }
}

function getSelectedStaseObj() {
  return manifest?.stases?.find((s) => s.name === selectedStase) || null;
}

function refreshAppUI() {
  if ($('streakCount')) $('streakCount').textContent = loadStreak().count;
  renderHomeContent();
  updateLandingDashboard();
}

function renderHome() {
  renderHomeContent();
  showView('viewHome');
}

function renderHomeContent() {
  const totalQ = manifest?.totalQuestions || 0;
  $('statTotal').textContent = totalQ;
  $('statWrong').textContent = wrongIds.size;
  $('statSaved').textContent = savedIds.size;
  $('streakCount').textContent = loadStreak().count;

  const masteredCount = masteredIds.size;
  const pct = totalQ > 0 ? Math.min(100, Math.round((masteredCount / totalQ) * 100)) : 0;
  $('masterySub').textContent = `${masteredCount} dari ${totalQ} soal dikuasai`;
  $('masteryPct').textContent = `${pct}%`;
  $('masteryBar').style.width = `${pct}%`;

  // Per-stase mastery progress
  const smList = $('staseMasteryList');
  if (smList) {
    smList.innerHTML = '';
    const countByStase = {};
    Object.values(isPlainObject(masteredStaseMap) ? masteredStaseMap : {}).forEach((staseName) => {
      if (typeof staseName === 'string' && staseName) {
        countByStase[staseName] = (countByStase[staseName] || 0) + 1;
      }
    });
    (manifest?.stases || []).forEach((s) => {
      const done = Math.min(s.total, countByStase[s.name] || 0);
      const sPct = s.total > 0 ? Math.round((done / s.total) * 100) : 0;
      const card = document.createElement('div');
      card.className = 'sm-item';
      card.innerHTML = `
        <div class="sm-top">
          <span class="sm-name" title="${s.name}">${s.name}</span>
          <span class="sm-pct">${sPct}%</span>
        </div>
        <div class="progress-track progress-thin">
          <div class="progress-fill" style="width: ${sPct}%"></div>
        </div>
        <div class="sm-sub">${done}/${s.total} soal</div>
      `;
      smList.appendChild(card);
    });
  }

  const isPractice = selectedMode === 'practice';
  $('staseSection').classList.toggle('hidden', !isPractice);
  $('tryoutInfoBox').classList.toggle('hidden', isPractice);

  if (isPractice) {
    const container = $('staseChips');
    container.innerHTML = '';

    const items = [
      ...(manifest?.stases || []).map((s) => ({ name: s.name, count: s.total })),
      { name: 'Pernah Salah', count: Object.keys(isPlainObject(wrongBank) ? wrongBank : {}).length || wrongIds.size },
      { name: 'Bookmark', count: Object.keys(isPlainObject(savedBank) ? savedBank : {}).length || savedIds.size }
    ];

    items.forEach((item) => {
      const btn = document.createElement('button');
      btn.className = 'btn-chip' + (selectedStase === item.name ? ' active' : '');
      btn.innerHTML = `${item.name} <span class="chip-count">${item.count}</span>`;
      btn.onclick = () => {
        selectedStase = item.name;
        selectedBatchIndex = 1;
        renderHome();
      };
      container.appendChild(btn);
    });

    const staseObj = getSelectedStaseObj();
    if (staseObj && staseObj.batches.length > 0) {
      $('batchSection').classList.remove('hidden');
      const batchContainer = $('batchChips');
      batchContainer.innerHTML = '';

      const cachedLabel = localStorage.getItem(STORAGE_CACHED_LABEL) || '';
      const cachePill = $('offlineCacheInfo');
      if (cachedLabel) {
        cachePill.textContent = `Offline: ${cachedLabel}`;
        cachePill.classList.remove('hidden');
      } else {
        cachePill.classList.add('hidden');
      }

      if (selectedBatchIndex > staseObj.batches.length) selectedBatchIndex = 1;

      staseObj.batches.forEach((b) => {
        const startNo = (b.index - 1) * (manifest.batchSize || 50) + 1;
        const endNo = startNo + b.count - 1;
        const btn = document.createElement('button');
        btn.className = 'btn-chip' + (selectedBatchIndex === b.index ? ' active' : '');
        btn.innerHTML = `Batch ${b.index} <span class="chip-count">${startNo}–${endNo}</span>`;
        btn.onclick = () => {
          selectedBatchIndex = b.index;
          renderHome();
        };
        batchContainer.appendChild(btn);
      });

      const currentBatch = staseObj.batches.find((b) => b.index === selectedBatchIndex) || staseObj.batches[0];
      $('btnStart').textContent = `Mulai Latihan ${staseObj.name} — Batch ${currentBatch.index} (${currentBatch.count} Soal) →`;
      $('btnStart').disabled = false;
    } else {
      $('batchSection').classList.add('hidden');
      const count = selectedStase === 'Pernah Salah'
        ? Object.keys(isPlainObject(wrongBank) ? wrongBank : {}).length
        : Object.keys(isPlainObject(savedBank) ? savedBank : {}).length;
      const expectedCount = selectedStase === 'Pernah Salah' ? wrongIds.size : savedIds.size;
      if (isHydratingBanks && count === 0 && expectedCount > 0) {
        $('btnStart').textContent = 'Memuat soal tersimpan...';
      } else {
        $('btnStart').textContent = count > 0
          ? `Mulai Latihan ${selectedStase} (${count} Soal) →`
          : `Belum Ada Soal di ${selectedStase}`;
      }
      $('btnStart').disabled = count === 0;
    }
  } else {
    $('batchSection').classList.add('hidden');
    if ($('seriousTierSection')) {
      $('seriousTierSection').classList.toggle('hidden', selectedMode !== 'serious');
    }
    const tier = getSeriousTier();
    const target = selectedMode === 'serious' ? tier.count : TRYOUT_TARGET;
    const actualCount = Math.min(target, totalQ);
    const modeLabel = selectedMode === 'serious' ? `Mode Serius ${tier.name}` : 'Tryout CBT';
    $('tryoutInfoText').textContent = selectedMode === 'serious'
      ? `🛡️ ${tier.name}: ${actualCount} soal acak lintas stase • ${tier.durationMin} menit • Maks ${tier.maxCheat}× Anti-Cheat • ${tier.maxHighlight}× Bantuan Highlight. Passing grade 60%.`
      : `⏱️ Mengambil ${actualCount} soal acak lintas stase (${actualCount} menit). Soal diunduh sekali untuk sesi ini lalu bisa dikerjakan offline.`;
    $('btnStart').textContent = actualCount > 0
      ? `Mulai ${modeLabel} (${actualCount} Soal) →`
      : 'Bank Soal Masih Kosong';
    $('btnStart').disabled = actualCount === 0;
  }
  if (isPractice && $('seriousTierSection')) {
    $('seriousTierSection').classList.add('hidden');
  }
}

async function startSession(overrideBatch = null) {
  const btn = $('btnStart');
  const prevText = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Menyiapkan soal offline...';

  activeBatchMeta = null;

  try {
    if (selectedMode === 'practice') {
      if (selectedStase === 'Pernah Salah') {
        if (Object.keys(wrongBank).length < wrongIds.size) {
          await hydrateMissingBanks();
        }
        sessionQuestions = Object.values(wrongBank);
      } else if (selectedStase === 'Bookmark') {
        if (Object.keys(savedBank).length < savedIds.size) {
          await hydrateMissingBanks();
        }
        sessionQuestions = Object.values(savedBank);
      } else {
        const staseObj = getSelectedStaseObj();
        const bIdx = overrideBatch ?? selectedBatchIndex;
        const batchObj = staseObj?.batches.find((b) => b.index === bIdx);
        if (!staseObj || !batchObj) throw new Error('Batch tidak ditemukan');

        const label = `${staseObj.name} B${batchObj.index}`;
        if (batchObj.path) {
          sessionQuestions = await fetchBatchWithOfflineCache(batchObj.path, label);
        } else if (fallbackQuestions) {
          const filtered = fallbackQuestions.filter((q) => (q.stase || 'Umum') === staseObj.name);
          const start = (batchObj.index - 1) * 50;
          sessionQuestions = filtered.slice(start, start + 50);
        }

        activeBatchMeta = {
          staseName: staseObj.name,
          staseSlug: staseObj.slug,
          batchIndex: batchObj.index,
          totalBatches: staseObj.batches.length,
          path: batchObj.path
        };
      }
    } else {
      const tier = getSeriousTier();
      const target = selectedMode === 'serious' ? tier.count : TRYOUT_TARGET;
      const label = selectedMode === 'serious' ? `Serius ${tier.name} (${target})` : `Tryout (${target})`;
      sessionQuestions = await buildRandomCrossStaseSession(target, label);
    }
  } catch (err) {
    alert('Gagal memuat soal. Pastikan koneksi internet aktif saat mengunduh batch baru.\n' + err.message);
    btn.disabled = false;
    btn.textContent = prevText;
    return;
  }

  btn.disabled = false;
  btn.textContent = prevText;

  if (!sessionQuestions || sessionQuestions.length === 0) {
    alert('Belum ada soal yang tersedia untuk sesi ini.');
    return;
  }

  currentIndex = 0;
  answers = {};
  flagged = new Set();
  isReviewing = false;
  isSessionActive = true;
  sessionStartTimeMs = Date.now();
  showHighlight = false;
  comboCount = 0;
  cheatStrikes = 0;
  lastCheatTime = 0;
  isPaused = false;
  seriousHighlightedIds = new Set();

  if (selectedMode === 'cbt' || selectedMode === 'serious') {
    const tier = getSeriousTier();
    secondsLeft = selectedMode === 'serious'
      ? tier.durationSec
      : sessionQuestions.length * 60;
    let lastTickAt = Date.now();
    updateTimerDisplay();
    $('timerBadge').classList.remove('hidden');
    clearInterval(timerInterval);
    timerInterval = setInterval(() => {
      const now = Date.now();
      if (isPaused) {
        lastTickAt = now;
        return;
      }
      const elapsedSec = Math.floor((now - lastTickAt) / 1000);
      if (elapsedSec <= 0) return;
      lastTickAt += elapsedSec * 1000;
      secondsLeft = Math.max(0, secondsLeft - elapsedSec);
      updateTimerDisplay();
      if (secondsLeft <= 0) {
        finishSession();
      }
    }, 500);
  }

  if (selectedMode === 'serious') {
    const tier = getSeriousTier();
    $('cheatBadge').textContent = `🛡️ 0/${tier.maxCheat}`;
    $('cheatBadge').classList.remove('hidden');
    $('btnPause').classList.remove('hidden');
  } else {
    $('cheatBadge').classList.add('hidden');
    $('btnPause').classList.add('hidden');
  }

  showView('viewQuiz');
  renderQuestion();
}

function updateTimerDisplay() {
  const m = String(Math.floor(Math.max(0, secondsLeft) / 60)).padStart(2, '0');
  const s = String(Math.max(0, secondsLeft) % 60).padStart(2, '0');
  $('timerBadge').textContent = `⏱ ${m}:${s}`;
}

function handleCheatViolation() {
  if (!isSessionActive || isReviewing || selectedMode !== 'serious') return;
  const now = Date.now();
  if (now - lastCheatTime < 1200) return; // debounce blur + visibilitychange
  lastCheatTime = now;

  const maxCheat = getSeriousTier().maxCheat;
  cheatStrikes++;
  $('cheatBadge').textContent = `🛡️ ${cheatStrikes}/${maxCheat}`;

  if (cheatStrikes >= maxCheat) {
    $('cheatModal').classList.add('hidden');
    finishSession({ abortedByCheat: true });
    return;
  }

  const remaining = maxCheat - cheatStrikes;
  $('cheatCountPill').textContent = `PERINGATAN ${cheatStrikes} / ${maxCheat}`;
  $('cheatWarnNote').textContent = remaining === 1
    ? 'PERINGATAN TERAKHIR! Sekali lagi pindah tab, sesi langsung dibatalkan otomatis.'
    : `Sisa kesempatan: ${remaining}x lagi sebelum sesi dibatalkan otomatis.`;

  // Restart shake animation
  const modalBox = $('cheatModal').querySelector('.cheat-modal-content');
  modalBox.style.animation = 'none';
  void modalBox.offsetWidth;
  modalBox.style.animation = '';
  $('cheatModal').classList.remove('hidden');
}

function highlightText(text, keywords) {
  if (!showHighlight || !keywords || !keywords.length) return text;
  let result = text;
  keywords.forEach((kw) => {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(`(${escaped})`, 'gi'), '<mark class="kw-mark">$1</mark>');
  });
  return result;
}

function renderQuestion() {
  const q = sessionQuestions[currentIndex];
  const userAns = answers[q.id];
  const reveal = isReviewing || (selectedMode === 'practice' && Boolean(userAns));

  const isSeriousActive = selectedMode === 'serious' && !isReviewing;
  if (isSeriousActive) {
    showHighlight = seriousHighlightedIds.has(q.id);
  } else if (reveal && selectedMode === 'practice' && userAns) {
    showHighlight = true;
  }

  const progressPct = ((currentIndex + 1) / sessionQuestions.length) * 100;
  $('quizProgressBar').style.width = `${progressPct}%`;

  const batchTag = activeBatchMeta ? ` • B${activeBatchMeta.batchIndex}` : '';
  $('qCounter').textContent = `Soal ${currentIndex + 1} / ${sessionQuestions.length}${batchTag}`;
  $('qStase').textContent = q.stase;
  $('qVignette').innerHTML = highlightText(q.vignette, q.keywords);

  const imgWrap = $('qImageWrap');
  if (imgWrap) {
    if (q.image) {
      imgWrap.innerHTML = `<img src="${q.image}" alt="Gambar penunjang soal" loading="lazy" /><span class="q-image-caption">Ketuk gambar untuk memperbesar</span>`;
      const imgEl = imgWrap.querySelector('img');
      if (imgEl) imgEl.onclick = () => openImageZoom(q.image, 'Gambar Penunjang Soal');
      imgWrap.classList.remove('hidden');
    } else {
      imgWrap.innerHTML = '';
      imgWrap.classList.add('hidden');
    }
  }

  const showCombo = selectedMode === 'practice' && !isReviewing && comboCount >= 2;
  $('comboBadge').classList.toggle('hidden', !showCombo);
  if (showCombo) $('comboBadge').textContent = `🔥 ${comboCount} beruntun`;

  if (isSeriousActive) {
    const maxHl = getSeriousTier().maxHighlight;
    const remainingHl = Math.max(0, maxHl - seriousHighlightedIds.size);
    $('btnHighlight').textContent = `✦ Highlight (${remainingHl}/${maxHl})`;
    $('btnHighlight').disabled = !showHighlight && remainingHl === 0;
  } else {
    $('btnHighlight').textContent = '✦ Highlight';
    $('btnHighlight').disabled = false;
  }
  $('btnPause').classList.toggle('hidden', !isSeriousActive);

  $('btnHighlight').classList.toggle('active', showHighlight);
  $('btnFlag').classList.toggle('warn-active', flagged.has(q.id));
  $('btnBookmark').classList.toggle('warn-active', savedIds.has(q.id));

  const optContainer = $('qOptions');
  optContainer.innerHTML = '';

  q.options.forEach((opt) => {
    const btn = document.createElement('button');
    btn.className = 'option-btn';
    let statusIcon = '';

    if (reveal) {
      if (opt.key === q.answer) {
        btn.classList.add('correct');
        statusIcon = '<span class="option-status" style="color:var(--success)">✓</span>';
      } else if (userAns === opt.key) {
        btn.classList.add('wrong');
        statusIcon = '<span class="option-status" style="color:var(--danger)">✕</span>';
      }
    } else if (userAns === opt.key) {
      btn.classList.add('selected');
    }

    btn.innerHTML = `<span class="option-key">${opt.key}</span><span>${opt.text}</span>${statusIcon}`;
    btn.onclick = () => selectOption(q, opt.key);
    optContainer.appendChild(btn);
  });

  if (reveal) {
    $('expDx').textContent = `Dx / Kunci: ${q.answer} — ${q.diagnosis}`;
    $('expText').textContent = q.explanation;
    $('expNotes').innerHTML = q.options
      .map((o) => `<li><strong>${o.key}.</strong> ${o.note || ''}</li>`)
      .join('');
    $('explanationBox').classList.remove('hidden');
  } else {
    $('explanationBox').classList.add('hidden');
  }

  $('btnPrev').disabled = currentIndex === 0;
  const isLast = currentIndex === sessionQuestions.length - 1;
  $('btnNext').classList.toggle('hidden', isLast);
  $('btnFinish').classList.toggle('hidden', isReviewing || (!isLast && selectedMode === 'practice'));
  updateAutoNextBtn();
  renderSidebarNav();
}

function selectOption(q, key) {
  if (isReviewing) return;
  if (selectedMode === 'practice' && answers[q.id]) return;

  answers[q.id] = key;
  recordStudyActivity();

  if (key === q.answer) {
    wrongIds.delete(q.id);
    delete wrongBank[q.id];
    masteredIds.add(q.id);
    masteredStaseMap[q.id] = q.stase || 'Umum';
    comboCount++;
  } else {
    wrongIds.add(q.id);
    wrongBank[q.id] = q;
    masteredIds.delete(q.id);
    delete masteredStaseMap[q.id];
    comboCount = 0;
  }
  saveLocal();
  renderQuestion();

  if (autoNextEnabled && selectedMode !== 'practice' && !isReviewing && currentIndex < sessionQuestions.length - 1) {
    clearTimeout(autoNextTimer);
    autoNextTimer = setTimeout(() => {
      if (isSessionActive && !isReviewing && currentIndex < sessionQuestions.length - 1) {
        currentIndex++;
        showHighlight = false;
        renderQuestion();
      }
    }, 280);
  }
}

function finishSession(opts = {}) {
  const { abortedByCheat = false } = opts;
  isSessionActive = false;
  clearInterval(timerInterval);

  let correct = 0;
  lastSessionWrongQuestions = [];
  sessionQuestions.forEach((q) => {
    if (answers[q.id] === q.answer) {
      correct++;
      wrongIds.delete(q.id);
      delete wrongBank[q.id];
      masteredIds.add(q.id);
      masteredStaseMap[q.id] = q.stase || 'Umum';
    } else {
      lastSessionWrongQuestions.push(q);
      if (answers[q.id]) {
        wrongIds.add(q.id);
        wrongBank[q.id] = q;
        masteredIds.delete(q.id);
        delete masteredStaseMap[q.id];
      }
    }
  });
  saveLocal();
  recordStudyActivity();
  clearActiveBatchCache();

  const total = sessionQuestions.length;
  const wrong = total - correct;
  const pct = Math.round((correct / total) * 100);

  const answeredCount = Object.keys(answers).length;
  const correctQIds = sessionQuestions.filter((q) => answers[q.id] === q.answer).map((q) => q.id);
  const elapsedSec = sessionStartTimeMs ? Math.max(0, Math.round((Date.now() - sessionStartTimeMs) / 1000)) : 0;
  const xpRes = awardSessionXpAndStats({
    mode: selectedMode,
    tierKey: selectedMode === 'serious' ? getSeriousTier().key : null,
    total,
    answeredCount,
    correctCount: correct,
    abortedByCheat,
    elapsedSec,
    correctQIds
  });
  const luBanner = $('levelUpBanner');
  if (luBanner) {
    if (xpRes.leveledUp) {
      luBanner.classList.remove('hidden');
      $('luTitle').textContent = `⬆️ LEVEL UP! ${xpRes.newRank.icon} ${xpRes.newRank.name} (Lv. ${xpRes.newRank.level})`;
      $('luSub').textContent = `Total XP kamu sekarang ${xpRes.newRank.xp.toLocaleString('id-ID')} XP!`;
      playResultAudio('pass');
    } else {
      luBanner.classList.add('hidden');
    }
  }
  const xpBox = $('resXpBox');
  if (xpBox) {
    xpBox.classList.remove('hidden');
    const parts = [];
    if (xpRes.gainedXp > 0) {
      parts.push(`✨ <strong>+${xpRes.gainedXp} XP</strong> (${xpRes.perQXp} XP soal + ${xpRes.bonusXp} XP bonus)`);
    } else {
      parts.push('✨ <strong>+0 XP</strong>');
    }
    if (xpRes.antiSpamNote) parts.push(`<div class="res-xp-note">${xpRes.antiSpamNote}</div>`);
    xpBox.innerHTML = parts.join('');
  }

  $('resScore').textContent = `${pct}%`;
  $('resCorrect').textContent = correct;
  $('resWrong').textContent = wrong;
  $('resTotal').textContent = total;

  const ring = $('scoreRing');
  ring.style.setProperty('--pct', `${pct}%`);

  const tier = getSeriousTier();
  const srb = $('seriousResultBanner');
  const confetti = $('resultConfetti');
  const btnUpgrade = $('btnUpgradeUknpdpd');
  const btnRetryWrong = $('btnResultRetryWrong');
  const btnOpenMateri = $('btnResultOpenMateri');

  if (confetti) {
    confetti.innerHTML = '';
    confetti.classList.add('hidden');
  }
  if (srb) {
    srb.classList.add('hidden');
    srb.classList.remove('srb-pass', 'srb-fail');
  }
  if (btnUpgrade) btnUpgrade.classList.add('hidden');
  if (btnRetryWrong) btnRetryWrong.classList.add('hidden');
  if (btnOpenMateri) btnOpenMateri.classList.add('hidden');

  if (abortedByCheat) {
    $('sadCheatBanner').classList.remove('hidden');
    if ($('sadCheatTitle')) {
      $('sadCheatTitle').textContent = `Sesi Dibatalkan — Terdeteksi ${tier.maxCheat}× Pindah Tab`;
    }
    ring.style.setProperty('--ring-color', 'var(--danger)');
    $('resBadge').textContent = `Sesi Dibatalkan (${tier.name})`;
    $('resTitle').textContent = 'Yah, Kurang Serius Nih...';
    $('resSummary').textContent = `Pengerjaan dihentikan pada pelanggaran ke-${tier.maxCheat}. Skor sementara kamu: ${correct} benar dari ${total} soal.`;
    playResultAudio('fail');
  } else {
    $('sadCheatBanner').classList.add('hidden');
    $('resSummary').textContent = `Kamu menjawab benar ${correct} dari ${total} soal pada sesi ini.`;
    if (pct >= 60) {
      ring.style.setProperty('--ring-color', 'var(--success)');
      $('resBadge').textContent = selectedMode === 'serious'
        ? `LULUS • Mode Serius ${tier.name}`
        : (pct >= 80 ? 'Kompeten • Siap One Shot' : 'Lulus Passing Grade');
      $('resTitle').textContent = '🎉 Selamat, Kamu Lolos!';
      if (srb) {
        srb.classList.add('srb-pass');
        srb.classList.remove('hidden');
        $('srbEmoji').textContent = pct >= 80 ? '🏆' : '🎉';
        $('srbTitle').textContent = 'Selamat, Kamu Lolos Passing Grade (≥ 60%)!';
        $('srbSub').textContent = selectedMode === 'serious' && tier.key !== 'uknpdpd'
          ? `Keren! Kamu menaklukkan Mode Serius ${tier.name} dengan akurasi ${pct}%. Siap naik level ke simulasi penuh Versi UKNPDPD (150 soal)?`
          : `Mantap! Akurasi ${pct}% sudah menembus batas kelulusan. Pertahankan konsistensinya sampai hari H One Shot!`;
      }
      if (selectedMode === 'serious' && (tier.key === 'lite' || tier.key === 'medium') && btnUpgrade) {
        btnUpgrade.classList.remove('hidden');
      }
      launchConfetti();
      playResultAudio('pass');
    } else {
      ring.style.setProperty('--ring-color', 'var(--danger)');
      $('resBadge').textContent = selectedMode === 'serious'
        ? `Belum Lolos • Mode Serius ${tier.name}`
        : 'Belum Menyentuh Passing Grade';
      $('resTitle').textContent = '💪 Tetap Semangat, Kamu Pasti Bisa!';
      if (srb) {
        srb.classList.add('srb-fail');
        srb.classList.remove('hidden');
        $('srbEmoji').textContent = '💪';
        $('srbTitle').textContent = 'Belum Menyentuh Passing Grade (60%) — Jangan Menyerah!';
        $('srbSub').textContent = `Setiap kesalahan hari ini adalah poin aman saat ujian nanti. Yuk buka Ringkasan Materi atau kerjakan ulang ${lastSessionWrongQuestions.length} soal yang salah di Mode Latihan!`;
      }
      if (btnOpenMateri) btnOpenMateri.classList.remove('hidden');
      if (btnRetryWrong && lastSessionWrongQuestions.length > 0) {
        btnRetryWrong.textContent = `🎯 Kerjakan Ulang ${lastSessionWrongQuestions.length} Soal Salah (Mode Latihan)`;
        btnRetryWrong.classList.remove('hidden');
      }
      playResultAudio('fail');
    }
  }

  // Tampilkan tombol Next Batch jika sedang di Mode Latihan dan masih ada batch berikutnya
  const hasNextBatch =
    selectedMode === 'practice' &&
    activeBatchMeta &&
    activeBatchMeta.batchIndex < activeBatchMeta.totalBatches;
  const btnNextBatch = $('btnNextBatch');
  if (hasNextBatch) {
    btnNextBatch.textContent = `Lanjut Batch ${activeBatchMeta.batchIndex + 1} →`;
    btnNextBatch.classList.remove('hidden');
  } else {
    btnNextBatch.classList.add('hidden');
  }

  showView('viewResult');
}

function openNavModal() {
  const grid = $('navGrid');
  grid.innerHTML = '';
  const showResultColors = selectedMode === 'practice' || isReviewing;
  sessionQuestions.forEach((q, idx) => {
    const userAns = answers[q.id];
    const cell = document.createElement('button');
    cell.className = 'nav-cell';
    if (idx === currentIndex) cell.classList.add('current');
    if (showResultColors && userAns) {
      cell.classList.add(userAns === q.answer ? 'nav-correct' : 'nav-wrong');
    } else if (flagged.has(q.id)) {
      cell.classList.add('flagged');
    } else if (userAns) {
      cell.classList.add('answered');
    }
    cell.textContent = idx + 1;
    cell.onclick = () => {
      currentIndex = idx;
      $('navModal').classList.add('hidden');
      renderQuestion();
    };
    grid.appendChild(cell);
  });
  $('navModal').classList.remove('hidden');
}

function bindEvents() {
  document.querySelectorAll('.mode-card').forEach((card) => {
    card.onclick = () => {
      document.querySelectorAll('.mode-card').forEach((c) => c.classList.remove('active'));
      card.classList.add('active');
      selectedMode = card.dataset.mode;
      renderHome();
    };
  });

  $('btnTheme').onclick = () => {
    const current = document.documentElement.getAttribute('data-theme') || 'dark';
    applyTheme(current === 'dark' ? 'light' : 'dark', { markTouched: true });
  };

  $('btnStart').onclick = () => startSession();
  $('btnHome').onclick = () => showView('viewLanding');
  $('btnBackHome').onclick = renderHome;

  // Landing / Menu Utama & Materi (Full Online)
  if ($('btnLandingSoal')) $('btnLandingSoal').onclick = () => renderHome();
  if ($('btnLandingMateri')) $('btnLandingMateri').onclick = () => openMateriList();
  if ($('btnSoalBackLanding')) $('btnSoalBackLanding').onclick = () => { updateLandingDashboard(); showView('viewLanding'); };
  if ($('btnMateriTop')) $('btnMateriTop').onclick = () => openMateriList();
  if ($('btnMateriBackHome')) $('btnMateriBackHome').onclick = () => { updateLandingDashboard(); showView('viewLanding'); };
  if ($('btnMateriBackList')) $('btnMateriBackList').onclick = () => showView('viewMateriList');
  if ($('btnMateriRetry')) $('btnMateriRetry').onclick = () => openMateriList();
  if ($('btnAuthGuestContinue')) $('btnAuthGuestContinue').onclick = () => {
    if ($('authModal')) $('authModal').classList.add('hidden');
  };

  // Quick Jump buttons on Landing
  if ($('btnQuickWrong')) $('btnQuickWrong').onclick = () => {
    selectedMode = 'practice';
    document.querySelectorAll('.mode-card').forEach((c) => c.classList.toggle('active', c.dataset.mode === 'practice'));
    selectedStase = 'Pernah Salah';
    renderHome();
  };
  if ($('btnQuickSaved')) $('btnQuickSaved').onclick = () => {
    selectedMode = 'practice';
    document.querySelectorAll('.mode-card').forEach((c) => c.classList.toggle('active', c.dataset.mode === 'practice'));
    selectedStase = 'Bookmark';
    renderHome();
  };
  if ($('btnQuickNeuro')) $('btnQuickNeuro').onclick = () => {
    selectedMateriStase = 'Neurologi';
    openMateriList();
  };
  if ($('btnQuickInterna')) $('btnQuickInterna').onclick = () => {
    selectedMateriStase = 'Interna';
    openMateriList();
  };
  if ($('materiSearchInput')) {
    $('materiSearchInput').oninput = () => renderMateriList();
    $('materiSearchInput').onkeydown = (e) => {
      if (e.key !== 'Enter') return;
      const rawQuery = ($('materiSearchInput').value || '').trim();
      if (!rawQuery || !materiIndex) return;
      const q = rawQuery.toLowerCase();
      const matched = [];
      materiIndex.stases.forEach((stase) => {
        stase.topics.forEach((t) => {
          const hay = `${t.title} ${t.subtitle || ''} ${stase.name} ${t.skdi || ''}`.toLowerCase();
          if (hay.includes(q)) matched.push({ ...t, staseName: stase.name });
        });
      });
      if (matched.length > 0) {
        openMateriDetail(matched[0]);
      } else {
        const gUrl = `https://www.google.com/search?q=${encodeURIComponent(rawQuery + ' diagnosis tatalaksana PPK UKMPPD')}`;
        window.open(gUrl, '_blank', 'noopener,noreferrer');
      }
    };
  }

  $('btnNextBatch').onclick = () => {
    if (!activeBatchMeta) return;
    selectedBatchIndex = activeBatchMeta.batchIndex + 1;
    startSession(selectedBatchIndex);
  };

  $('btnPrev').onclick = () => {
    if (currentIndex > 0) {
      currentIndex--;
      showHighlight = isReviewing;
      renderQuestion();
    }
  };

  $('btnNext').onclick = () => {
    if (currentIndex < sessionQuestions.length - 1) {
      currentIndex++;
      showHighlight = isReviewing;
      renderQuestion();
    }
  };

  $('btnFinish').onclick = () => finishSession();


  if ($('btnQuickLeaderboard')) $('btnQuickLeaderboard').onclick = openLeaderboardModal;
  if ($('btnOpenLeaderboardCard')) $('btnOpenLeaderboardCard').onclick = openLeaderboardModal;
  if ($('btnCloseLeaderboard')) $('btnCloseLeaderboard').onclick = () => $('leaderboardModal')?.classList.add('hidden');
  if ($('leaderboardModal')) {
    $('leaderboardModal').onclick = (e) => {
      if (e.target === $('leaderboardModal')) $('leaderboardModal').classList.add('hidden');
    };
  }

  $('btnReviewAll').onclick = () => {
    isReviewing = true;
    showHighlight = true;
    currentIndex = 0;
    showView('viewQuiz');
    renderQuestion();
  };

  document.querySelectorAll('.tier-card').forEach((card) => {
    card.onclick = () => {
      document.querySelectorAll('.tier-card').forEach((c) => c.classList.remove('active'));
      card.classList.add('active');
      selectedSeriousTier = card.dataset.tier || 'lite';
      renderHomeContent();
    };
  });

  if ($('btnUpgradeUknpdpd')) {
    $('btnUpgradeUknpdpd').onclick = () => {
      selectedMode = 'serious';
      selectedSeriousTier = 'uknpdpd';
      document.querySelectorAll('.mode-card').forEach((c) => c.classList.toggle('active', c.dataset.mode === 'serious'));
      document.querySelectorAll('.tier-card').forEach((c) => c.classList.toggle('active', c.dataset.tier === 'uknpdpd'));
      startSession();
    };
  }

  if ($('btnResultOpenMateri')) {
    $('btnResultOpenMateri').onclick = () => {
      openMateriList();
    };
  }

  if ($('btnResultRetryWrong')) {
    $('btnResultRetryWrong').onclick = () => {
      if (!lastSessionWrongQuestions.length) return;
      selectedMode = 'practice';
      activeBatchMeta = null;
      sessionQuestions = [...lastSessionWrongQuestions];
      currentIndex = 0;
      answers = {};
      flagged = new Set();
      isReviewing = false;
      isSessionActive = true;
      showHighlight = false;
      comboCount = 0;
      cheatStrikes = 0;
      isPaused = false;
      $('timerBadge').classList.add('hidden');
      $('cheatBadge').classList.add('hidden');
      $('btnPause').classList.add('hidden');
      showView('viewQuiz');
      renderQuestion();
    };
  }

  $('btnHighlight').onclick = () => {
    const q = sessionQuestions[currentIndex];
    if (!q) return;
    if (selectedMode === 'serious' && !isReviewing) {
      const maxHl = getSeriousTier().maxHighlight;
      if (seriousHighlightedIds.has(q.id)) {
        showHighlight = !showHighlight;
      } else if (seriousHighlightedIds.size < maxHl) {
        seriousHighlightedIds.add(q.id);
        showHighlight = true;
        playResultAudio('highlight');
      } else {
        return;
      }
    } else {
      showHighlight = !showHighlight;
    }
    renderQuestion();
  };

  $('btnPause').onclick = () => {
    if (!isSessionActive || isReviewing || selectedMode !== 'serious') return;
    isPaused = true;
    const m = String(Math.floor(Math.max(0, secondsLeft) / 60)).padStart(2, '0');
    const s = String(Math.max(0, secondsLeft) % 60).padStart(2, '0');
    $('pauseTimerText').textContent = `Sisa waktu: ${m}:${s}`;
    $('viewQuiz').classList.add('quiz-blurred');
    $('pauseModal').classList.remove('hidden');
  };

  $('btnResume').onclick = () => {
    isPaused = false;
    $('viewQuiz').classList.remove('quiz-blurred');
    $('pauseModal').classList.add('hidden');
  };

  $('btnFlag').onclick = () => {
    const id = sessionQuestions[currentIndex].id;
    if (flagged.has(id)) flagged.delete(id);
    else flagged.add(id);
    renderQuestion();
  };

  $('btnBookmark').onclick = () => {
    const q = sessionQuestions[currentIndex];
    if (savedIds.has(q.id)) {
      savedIds.delete(q.id);
      delete savedBank[q.id];
    } else {
      savedIds.add(q.id);
      savedBank[q.id] = q;
    }
    saveLocal();
    renderQuestion();
  };

  $('btnNavGrid').onclick = openNavModal;
  $('btnCloseNav').onclick = () => $('navModal').classList.add('hidden');
  $('navModal').onclick = (e) => {
    if (e.target === $('navModal')) $('navModal').classList.add('hidden');
  };

  $('btnCloseCheat').onclick = () => $('cheatModal').classList.add('hidden');

  // Anti-cheat listeners (Mode Serius)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      handleCheatViolation();
    } else if (!$('cheatModal').classList.contains('hidden')) {
      // Putar ulang animasi shake saat user kembali ke tab
      const modalBox = $('cheatModal').querySelector('.cheat-modal-content');
      if (modalBox) {
        modalBox.style.animation = 'none';
        void modalBox.offsetWidth;
        modalBox.style.animation = '';
      }
    }
  });
  window.addEventListener('blur', () => {
    handleCheatViolation();
  });
  window.addEventListener('pagehide', () => {
    handleCheatViolation();
  });

  // Keyboard shortcuts in quiz view
  document.addEventListener('keydown', (e) => {
    if ($('authModal') && !$('authModal').classList.contains('hidden')) {
      if (e.key === 'Escape') closeAuthModal();
      return;
    }
    if ($('viewQuiz').classList.contains('hidden')) return;
    if (!$('cheatModal').classList.contains('hidden')) return;
    if (!$('pauseModal').classList.contains('hidden')) return;
    if (!$('navModal').classList.contains('hidden')) {
      if (e.key === 'Escape') $('navModal').classList.add('hidden');
      return;
    }
    const key = e.key.toUpperCase();
    if (['A', 'B', 'C', 'D', 'E'].includes(key)) {
      const q = sessionQuestions[currentIndex];
      if (q && q.options.some((o) => o.key === key)) selectOption(q, key);
    } else if (e.key === 'ArrowRight' && !$('btnNext').classList.contains('hidden')) {
      $('btnNext').click();
    } else if (e.key === 'ArrowLeft' && !$('btnPrev').disabled) {
      $('btnPrev').click();
    } else if (key === 'H') {
      $('btnHighlight').click();
    } else if (key === 'F') {
      $('btnFlag').click();
    }
  });
}

// =========================================================
// MATERI HIGH-YIELD (FULL ONLINE, LAZY LOAD, 0 MB CACHE HP)
// =========================================================
let materiIndex = null;
let selectedMateriStase = 'Semua';

async function openMateriList() {
  showView('viewMateriList');
  const grid = $('materiTopicGrid');
  const offlineBox = $('materiOfflineBox');
  const chipsWrap = $('materiStaseChips');

  offlineBox.classList.add('hidden');
  grid.innerHTML = '<div class="materi-offline-box"><p>Memuat daftar materi secara online...</p></div>';

  if (!navigator.onLine) {
    grid.innerHTML = '';
    chipsWrap.innerHTML = '';
    offlineBox.classList.remove('hidden');
    return;
  }

  try {
    const res = await fetch(`./data/materi/index.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('Gagal memuat daftar materi');
    materiIndex = await res.json();
    renderMateriList();
  } catch (_) {
    grid.innerHTML = '';
    chipsWrap.innerHTML = '';
    offlineBox.classList.remove('hidden');
  }
}

function renderMateriList() {
  if (!materiIndex) return;
  const chipsWrap = $('materiStaseChips');
  const grid = $('materiTopicGrid');
  const query = ($('materiSearchInput')?.value || '').trim().toLowerCase();

  const totalAll = materiIndex.stases.reduce((acc, s) => acc + s.topics.length, 0);
  const staseItems = [
    { name: 'Semua', count: totalAll },
    ...materiIndex.stases.map((s) => ({ name: s.name, count: s.topics.length }))
  ];
  if (!staseItems.some((s) => s.name === selectedMateriStase)) selectedMateriStase = 'Semua';

  chipsWrap.innerHTML = '';
  staseItems.forEach((item) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'materi-stase-tab' + (selectedMateriStase === item.name ? ' active' : '');
    btn.innerHTML = `<span>${item.name}</span><span class="materi-tab-count">${item.count}</span>`;
    btn.onclick = () => {
      selectedMateriStase = item.name;
      renderMateriList();
    };
    chipsWrap.appendChild(btn);
  });

  const topics = [];
  materiIndex.stases.forEach((stase) => {
    if (selectedMateriStase === 'Semua' || selectedMateriStase === stase.name) {
      stase.topics.forEach((t) => {
        const hay = `${t.title} ${t.subtitle || ''} ${stase.name} ${t.skdi || ''}`.toLowerCase();
        if (!query || hay.includes(query)) {
          topics.push({ ...t, staseName: stase.name });
        }
      });
    }
  });

  grid.innerHTML = '';
  if (!topics.length) {
    const rawQuery = ($('materiSearchInput')?.value || '').trim();
    const gUrl = `https://www.google.com/search?q=${encodeURIComponent(rawQuery + ' diagnosis tatalaksana PPK UKMPPD')}`;
    grid.innerHTML = `
      <div class="materi-offline-box" style="grid-column: 1 / -1;">
        <div class="materi-offline-icon">🔍</div>
        <h3>"${rawQuery}" belum ada di daftar materi</h3>
        <p>Kamu bisa langsung cari referensi medisnya di Google (diagnosis &amp; tatalaksana PPK/UKMPPD).</p>
        <a class="btn-primary" href="${gUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;text-decoration:none;">
          Cari "${rawQuery}" di Google →
        </a>
      </div>`;
    return;
  }
  topics.forEach((topic) => {
    const card = document.createElement('div');
    card.className = 'materi-topic-card';
    card.innerHTML = `
      <div class="materi-topic-head">
        <span class="materi-topic-icon">${topic.icon || '📘'}</span>
        <span class="materi-topic-skdi">${topic.skdi || 'SKDI'}</span>
      </div>
      <div class="materi-topic-title">${topic.title}</div>
      <div class="materi-topic-sub">${topic.subtitle || ''}</div>
      <div class="materi-topic-meta">
        <span>📂 ${topic.staseName}</span>
        <span>🃏 ${topic.flashcardCount || 0} Flashcard</span>
        <span>⚡ ${topic.quizCount || 0} Quick Q</span>
      </div>
    `;
    card.onclick = () => openMateriDetail(topic);
    grid.appendChild(card);
  });
}

async function openMateriDetail(topicMeta) {
  showView('viewMateriDetail');
  const container = $('materiDetailContent');
  $('materiDetailSkdi').textContent = topicMeta.skdi || 'High-Yield';
  container.innerHTML = '<div class="materi-offline-box"><p>Mengunduh materi dari internet...</p></div>';
  window.scrollTo({ top: 0, behavior: 'smooth' });

  if (!navigator.onLine) {
    container.innerHTML = `
      <div class="materi-offline-box">
        <div class="materi-offline-icon">📡</div>
        <h3>Koneksi Internet Terputus</h3>
        <p>Materi ini bersifat Full Online agar tidak memenuhi penyimpanan HP.</p>
        <button class="btn-primary js-back-materi" type="button">Kembali ke Daftar</button>
      </div>`;
    container.querySelector('.js-back-materi')?.addEventListener('click', () => openMateriList());
    return;
  }

  try {
    const res = await fetch('./' + topicMeta.path.replace(/^\.\//, ''), { cache: 'no-store' });
    if (!res.ok) throw new Error('Gagal mengunduh materi');
    const data = await res.json();
    renderMateriDetail(data);
    recordStudyActivity();
  } catch (_) {
    container.innerHTML = `
      <div class="materi-offline-box">
        <div class="materi-offline-icon">⚠️</div>
        <h3>Gagal Memuat Materi</h3>
        <p>Pastikan koneksi internet aktif lalu coba lagi.</p>
        <button class="btn-primary js-back-materi" type="button">Kembali ke Daftar</button>
      </div>`;
    container.querySelector('.js-back-materi')?.addEventListener('click', () => openMateriList());
  }
}

function renderMateriDetail(data) {
  const container = $('materiDetailContent');
  // Variasi tema warna otomatis berdasarkan ID topik (4 tema berbeda agar tidak monoton)
  const idHash = String(data.id || data.title || '').split('').reduce((a, c) => a + c.charCodeAt(0), 0);
  const themeIdx = idHash % 4;
  container.className = `materi-detail-wrap materi-theme-${themeIdx}`;

  const pearlsHtml = (data.clinical_pearls || [])
    .map((p) => `<div class="materi-pearl-item"><strong>${p.label}</strong>${p.text}</div>`)
    .join('');

  const imagesHtml = (data.images && data.images.length)
    ? `<section class="materi-section-card materi-pane" data-pane="ringkasan">
         <div class="materi-section-label">🖼️ Ilustrasi &amp; Gambar Klinis</div>
         <div class="materi-gallery">
           ${data.images.map((img, i) => `
             <figure class="materi-figure">
               <img src="${img.url}" alt="${img.caption || data.title}" loading="lazy" data-zoom-idx="${i}" />
               ${img.caption ? `<figcaption>${img.caption}</figcaption>` : ''}
             </figure>`).join('')}
         </div>
       </section>`
    : '';

  const diagramHtml = data.diagram_svg
    ? `<section class="materi-diagram-card materi-pane" data-pane="ringkasan">
         <div class="materi-section-label">✨ Skema Alur Cepat</div>
         ${data.diagram_svg}
       </section>`
    : '';

  const sectionsHtml = (data.sections || [])
    .map((sec) => {
      const bullets = (sec.bullets || []).map((b) => `<li>${b}</li>`).join('');
      let tableHtml = '';
      if (sec.table && sec.table.headers && sec.table.rows) {
        const ths = sec.table.headers.map((h) => `<th>${h}</th>`).join('');
        const trs = sec.table.rows
          .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`)
          .join('');
        tableHtml = `<div class="materi-table-wrap"><table class="materi-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`;
      }
      return `
        <section class="materi-section-card">
          <h3>${sec.icon || '📌'} ${sec.title}</h3>
          ${bullets ? `<ul class="materi-bullets">${bullets}</ul>` : ''}
          ${tableHtml}
        </section>`;
    })
    .join('');

  const redFlagsHtml = (data.red_flags && data.red_flags.length)
    ? `<section class="materi-redflag-box">
         <h3>🚨 Red Flags / Kapan Harus Rujuk Cepat</h3>
         <ul class="materi-bullets">${data.red_flags.map((r) => `<li>${r}</li>`).join('')}</ul>
       </section>`
    : '';

  const mnemonicsHtml = (data.mnemonics && data.mnemonics.length)
    ? `<section class="materi-mnemonic-box">
         <h3>🧠 Jembatan Keledai (Cara Cepat Hafal)</h3>
         <ul class="materi-bullets">${data.mnemonics.map((m) => `<li>${m}</li>`).join('')}</ul>
       </section>`
    : '';

  const hasFlashcards = data.flashcards && data.flashcards.length > 0;
  const flashcardHtml = hasFlashcards
    ? `<section class="materi-section-card">
         <div class="materi-section-label">🃏 Flip Flashcard (Tap kartu untuk balik jawaban)</div>
         <div class="flashcard-stage">
           <div class="flashcard-inner" id="fcInner">
             <div class="flashcard-face flashcard-front">
               <span class="flashcard-tag">PERTANYAAN / KATA KUNCI</span>
               <div class="flashcard-text" id="fcFrontText"></div>
               <span class="flashcard-hint">👆 Tap kartu untuk lihat jawaban</span>
             </div>
             <div class="flashcard-face flashcard-back">
               <span class="flashcard-tag">JAWABAN CEPAT</span>
               <div class="flashcard-text" id="fcBackText"></div>
               <span class="flashcard-hint">👆 Tap lagi untuk kembali</span>
             </div>
           </div>
         </div>
         <div class="flashcard-controls">
           <button class="btn-secondary btn-sm" id="fcPrev">← Sebelumnya</button>
           <span class="flashcard-counter" id="fcCounter">1 / ${data.flashcards.length}</span>
           <button class="btn-primary btn-sm" id="fcNext">Berikutnya →</button>
         </div>
       </section>`
    : '';

  const hasQuiz = data.quick_questions && data.quick_questions.length > 0;
  const quizHtml = hasQuiz
    ? `<section class="materi-section-card">
         <div class="materi-section-label">⚡ Quick Question (Tes Hafalan Instan)</div>
         <div id="materiQuickQuizWrap"></div>
       </section>`
    : '';

  container.innerHTML = `
    <section class="materi-header-card">
      <div class="materi-entry-pill">${data.stase || 'Neurologi'} • ${data.skdi || ''}</div>
      <h1>${data.icon || '📘'} ${data.title}</h1>
      <p>${data.summary || ''}</p>
      ${pearlsHtml ? `<div class="materi-pearls-grid">${pearlsHtml}</div>` : ''}
    </section>
    <div class="materi-subtabs" role="tablist">
      <button type="button" class="materi-subtab active" data-mtab-view="all">Semua</button>
      <button type="button" class="materi-subtab" data-mtab-view="ringkasan">📖 Ringkasan</button>
      ${hasFlashcards ? '<button type="button" class="materi-subtab" data-mtab-view="flashcard">🃏 Flashcard</button>' : ''}
      ${hasQuiz ? '<button type="button" class="materi-subtab" data-mtab-view="quiz">⚡ Quick Quiz</button>' : ''}
    </div>
    ${imagesHtml}
    ${diagramHtml}
    <div class="materi-pane" data-pane="ringkasan">${sectionsHtml}${redFlagsHtml}${mnemonicsHtml}</div>
    <div class="materi-pane" data-pane="flashcard">${flashcardHtml}</div>
    <div class="materi-pane" data-pane="quiz">${quizHtml}</div>
  `;

  container.querySelectorAll('.materi-figure img[data-zoom-idx]').forEach((imgEl) => {
    imgEl.onclick = () => {
      const item = data.images?.[Number(imgEl.dataset.zoomIdx)];
      if (item) openImageZoom(item.url, item.caption || data.title);
    };
  });

  container.querySelectorAll('.materi-subtab').forEach((btn) => {
    btn.onclick = () => {
      container.querySelectorAll('.materi-subtab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const view = btn.dataset.mtabView;
      container.querySelectorAll('.materi-pane').forEach((pane) => {
        pane.classList.toggle('hidden', view !== 'all' && pane.dataset.pane !== view);
      });
    };
  });

  if (hasFlashcards) {
    let fcIdx = 0;
    const renderFc = () => {
      const card = data.flashcards[fcIdx];
      $('fcInner').classList.remove('flipped');
      $('fcFrontText').textContent = card.front;
      $('fcBackText').textContent = card.back;
      $('fcCounter').textContent = `${fcIdx + 1} / ${data.flashcards.length}`;
      $('fcPrev').disabled = fcIdx === 0;
      $('fcNext').disabled = fcIdx === data.flashcards.length - 1;
    };
    $('fcInner').onclick = () => $('fcInner').classList.toggle('flipped');
    $('fcPrev').onclick = () => { if (fcIdx > 0) { fcIdx--; renderFc(); } };
    $('fcNext').onclick = () => { if (fcIdx < data.flashcards.length - 1) { fcIdx++; renderFc(); } };
    renderFc();
  }

  if (hasQuiz) {
    const qWrap = $('materiQuickQuizWrap');
    data.quick_questions.forEach((qq, idx) => {
      const item = document.createElement('div');
      item.className = 'mq-item';
      item.innerHTML = `
        <div class="mq-stem">${idx + 1}. ${qq.question}</div>
        <div class="mq-opts"></div>
        <div class="mq-explain hidden"></div>
      `;
      const optsWrap = item.querySelector('.mq-opts');
      const expWrap = item.querySelector('.mq-explain');
      qq.options.forEach((optText, optIdx) => {
        const btn = document.createElement('button');
        btn.className = 'mq-opt-btn';
        btn.textContent = `${String.fromCharCode(65 + optIdx)}. ${optText}`;
        btn.onclick = () => {
          optsWrap.querySelectorAll('button').forEach((b, i) => {
            b.disabled = true;
            if (i === qq.answerIndex) b.classList.add('correct');
            else if (i === optIdx && i !== qq.answerIndex) b.classList.add('wrong');
          });
          expWrap.innerHTML = `<strong>${optIdx === qq.answerIndex ? '✅ Tepat!' : '❌ Kurang tepat.'}</strong> ${qq.explanation}`;
          expWrap.classList.remove('hidden');
        };
        optsWrap.appendChild(btn);
      });
      qWrap.appendChild(item);
    });
  }
}

// =========================================================
// PROTEKSI KONTEN (BLOKIR KLIK KANAN, LONG-PRESS HP & DEVTOOLS)
// =========================================================
(function initContentProtection() {
  const isEditable = (el) => el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);

  document.addEventListener('contextmenu', (e) => {
    if (!isEditable(e.target)) e.preventDefault();
  });

  ['copy', 'cut', 'selectstart', 'dragstart'].forEach((evt) => {
    document.addEventListener(evt, (e) => {
      if (!isEditable(e.target)) e.preventDefault();
    });
  });

  document.addEventListener('keydown', (e) => {
    const key = (e.key || '').toUpperCase();
    const ctrlOrMeta = e.ctrlKey || e.metaKey;
    if (
      e.key === 'F12' ||
      (ctrlOrMeta && e.shiftKey && ['I', 'J', 'C'].includes(key)) ||
      (ctrlOrMeta && ['U', 'S'].includes(key)) ||
      (ctrlOrMeta && key === 'C' && !isEditable(e.target))
    ) {
      e.preventDefault();
      e.stopPropagation();
    }
  });
})();

// =========================================================
// BACKSOUND FOKUS BELAJAR (TOPBAR POPOVER, OFFLINE, 0 IKLAN)
// =========================================================
(function initLofiBgm() {
  const btn = $('musicFab');
  if (!btn) return;

  const STORAGE_MUTE = 'uknpdpd_bgm_muted';
  const bgm = new Audio('./audio/lofi.mp3');
  bgm.loop = true;
  bgm.volume = 0.35;
  bgm.preload = 'auto';

  let isMuted = localStorage.getItem(STORAGE_MUTE) === '1';

  function updateBtn() {
    btn.textContent = isMuted ? '🔇' : '🔊';
    btn.title = isMuted ? 'Nyalakan Backsound' : 'Senyapkan Backsound';
    btn.setAttribute('aria-label', btn.title);
    btn.classList.toggle('playing', !isMuted && !bgm.paused);
  }

  function removeUnlockListeners() {
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('touchstart', unlock);
    window.removeEventListener('click', unlock);
    window.removeEventListener('keydown', unlock);
  }

  function tryPlay() {
    if (isMuted || document.hidden) return;
    bgm.play().then(() => {
      removeUnlockListeners();
      updateBtn();
    }).catch(() => {});
  }

  // Coba putar otomatis segera saat website dibuka; jika diblokir kebijakan autoplay browser,
  // langsung mulai otomatis pada sentuhan/klik pertama di mana saja.
  const unlock = () => {
    tryPlay();
  };
  window.addEventListener('pointerdown', unlock, { passive: true });
  window.addEventListener('touchstart', unlock, { passive: true });
  window.addEventListener('click', unlock, { passive: true });
  window.addEventListener('keydown', unlock, { passive: true });
  tryPlay();

  // Tombol senyapkan / nyalakan saja
  btn.onclick = (e) => {
    e.stopPropagation();
    isMuted = !isMuted;
    localStorage.setItem(STORAGE_MUTE, isMuted ? '1' : '0');
    if (isMuted) {
      bgm.pause();
    } else {
      tryPlay();
    }
    updateBtn();
  };

  // Otomatis berhenti saat keluar tab, pencet tombol Home di HP, atau menutup browser
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      bgm.pause();
      updateBtn();
    } else if (!isMuted) {
      tryPlay();
    }
  });
  window.addEventListener('pagehide', () => {
    bgm.pause();
  });

  bgm.addEventListener('play', updateBtn);
  bgm.addEventListener('pause', updateBtn);
  updateBtn();
})();

// =========================================================
// AUTENTIKASI FIREBASE (OPSIONAL) & SINKRONISASI CLOUD
// =========================================================
function showAuthFeedback(message, type = 'info') {
  const box = $('authFeedback');
  if (!box) return;
  if (!message) {
    box.textContent = '';
    box.className = 'auth-feedback hidden';
    return;
  }
  box.textContent = message;
  box.className = `auth-feedback is-${type}`;
}

function switchAuthTab(tabName) {
  activeAuthTab = tabName;
  document.querySelectorAll('.auth-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.authTab === tabName);
  });
  document.querySelectorAll('[data-auth-panel]').forEach((panel) => {
    panel.classList.toggle('hidden', panel.dataset.authPanel !== tabName);
  });
  showAuthFeedback('');
}

function updateAuthUI() {
  const configured = firebaseClient.isConfigured();
  const topBtn = $('btnAuthTop');
  const unconfiguredBox = $('authUnconfiguredBox');
  const loggedOutPanel = $('authLoggedOutPanel');
  const verifyPanel = $('authVerifyPanel');
  const loggedInPanel = $('authLoggedInPanel');
  const userEmailEl = $('authUserEmail');
  const verifyEmailEl = $('authVerifyEmail');
  const syncBadge = $('authSyncStatus');

  const isUnverified = Boolean(currentUser && currentUser.emailVerified === false);
  const isVerifiedSignedIn = isUserVerified(currentUser);
  const resendLoggedInBtn = $('btnLoggedInResendVerify');
  if (resendLoggedInBtn) resendLoggedInBtn.classList.toggle('hidden', !isUnverified);
  const nameInput = $('authDisplayNameInput');
  if (nameInput && currentUser && !nameInput.value) {
    nameInput.value = currentUser.displayName || '';
  }

  if (unconfiguredBox) {
    unconfiguredBox.classList.toggle('hidden', configured);
  }

  const activeUid = localStorage.getItem(STORAGE_KEYS.ACTIVE_UID);
  if (topBtn) {
    topBtn.classList.remove('signed-in', 'sync-pending');
    if (isVerifiedSignedIn) {
      const label = (currentUser.displayName || '').trim() || (currentUser.email ? currentUser.email.split('@')[0] : 'Akun');
      if (syncStatus === 'error') {
        topBtn.textContent = '⚠️ Gagal Sync';
        topBtn.title = lastSyncErrorMsg || 'Sinkronisasi Cloud gagal — klik untuk lihat detail';
        topBtn.classList.add('sync-pending');
      } else {
        topBtn.textContent = `✓ ${label}`;
        topBtn.title = `Masuk sebagai ${currentUser.email || 'Pengguna'}`;
        topBtn.classList.add('signed-in');
        if (syncStatus === 'offline' || needsInitialReconcile) {
          topBtn.classList.add('sync-pending');
        }
      }
    } else if (isUnverified) {
      topBtn.textContent = '⚠️ Verifikasi';
      topBtn.title = 'Email belum diverifikasi — klik untuk verifikasi';
      topBtn.classList.add('sync-pending');
    } else if (!configured) {
      topBtn.textContent = '👤 Tamu';
      topBtn.title = 'Mode Tamu (Firebase belum dikonfigurasi)';
    } else if (activeUid && (syncStatus === 'offline' || syncStatus === 'error')) {
      topBtn.textContent = syncStatus === 'offline' ? '📡 Offline' : '⚠️ Akun';
      topBtn.title = 'Sesi lokal tersimpan — menunggu koneksi untuk sinkronisasi';
      topBtn.classList.add('signed-in', 'sync-pending');
    } else {
      topBtn.textContent = '👤 Masuk';
      topBtn.title = 'Masuk / Daftar untuk Sinkronisasi Cloud';
    }
  }

  if (loggedOutPanel) loggedOutPanel.classList.toggle('hidden', Boolean(currentUser));
  if (verifyPanel) verifyPanel.classList.toggle('hidden', !isUnverified);
  if (loggedInPanel) loggedInPanel.classList.toggle('hidden', !isVerifiedSignedIn);

  if (isUnverified && verifyEmailEl) {
    verifyEmailEl.textContent = currentUser.email || '-';
  }

  if (isVerifiedSignedIn && userEmailEl) {
    userEmailEl.textContent = currentUser.email || currentUser.uid;
  }

  if (syncBadge) {
    syncBadge.className = 'auth-sync-badge';
    if (syncStatus === 'syncing') {
      syncBadge.textContent = '⏳ Menyinkronkan...';
      syncBadge.classList.add('is-syncing');
    } else if (syncStatus === 'offline') {
      syncBadge.textContent = '📡 Offline (menunggu koneksi untuk sinkron)';
      syncBadge.classList.add('is-offline');
    } else if (syncStatus === 'error') {
      syncBadge.textContent = lastSyncErrorMsg
        ? `⚠️ Gagal sinkron: ${lastSyncErrorMsg}`
        : '⚠️ Gagal sinkron — coba lagi';
      syncBadge.classList.add('is-error');
    } else {
      syncBadge.textContent = '● Tersinkronisasi dengan Cloud';
    }
  }

  ['btnAuthLoginSubmit', 'btnAuthRegisterSubmit', 'btnAuthResetSubmit'].forEach((id) => {
    if ($(id)) $(id).disabled = !configured;
  });
}

function openAuthModal(opts = {}) {
  const modal = $('authModal');
  if (!modal) return;
  isAuthGateMode = Boolean(opts.gate);
  modal.classList.toggle('auth-gate-mode', isAuthGateMode);
  const titleEl = $('authModalTitle');
  if (titleEl) {
    titleEl.textContent = isAuthGateMode ? 'Selamat Datang di UKNPDPD Prep' : 'Akun & Sinkronisasi';
  }
  if (!opts.keepFeedback) {
    showAuthFeedback(syncStatus === 'error' && lastSyncErrorMsg ? lastSyncErrorMsg : '', syncStatus === 'error' ? 'error' : 'info');
  }
  updateAuthUI();
  modal.classList.remove('hidden');
}

function closeAuthModal(opts = {}) {
  const modal = $('authModal');
  if (!modal) return;
  if (isAuthGateMode && !opts.force) return;
  isAuthGateMode = false;
  modal.classList.remove('auth-gate-mode');
  modal.classList.add('hidden');
}

function scheduleCloudSync(delayMs = 800) {
  if (currentUser && currentUser.emailVerified === false) return;
  const hasActiveSession = Boolean(isUserVerified(currentUser) || localStorage.getItem(STORAGE_KEYS.ACTIVE_UID));
  if (!hasActiveSession) return;
  localStorage.setItem(STORAGE_KEYS.DIRTY_SYNC, '1');
  if (!isUserVerified(currentUser) || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    syncStatus = (typeof navigator !== 'undefined' && navigator.onLine === false) ? 'offline' : 'error';
    updateAuthUI();
    return;
  }
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    flushCloudSync();
  }, delayMs);
}

async function flushCloudSync(opts = {}) {
  if (!isUserVerified(currentUser)) return { ok: false, reason: currentUser ? 'unverified' : 'signed-out' };
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    syncStatus = 'offline';
    updateAuthUI();
    if (opts.manual) {
      showAuthFeedback('Kamu sedang offline. Perubahan lokal akan disinkronkan otomatis saat online.', 'info');
    }
    return { ok: false, reason: 'offline' };
  }

  if (needsInitialReconcile || opts.manual) {
    syncStatus = 'syncing';
    updateAuthUI();
    await pullAndMergeCloudSync({ manual: Boolean(opts.manual) });
    if (syncStatus === 'error') {
      return { ok: false, reason: 'sync-failed' };
    }
    return { ok: true };
  }

  syncStatus = 'syncing';
  updateAuthUI();
  try {
    const snapshot = getCurrentUserStateSnapshot();
    await firebaseClient.saveUserProgress(currentUser.uid, currentUser.email || '', snapshot, {
      isNew: !hasCloudDoc,
      forceCreate: !hasCloudDoc
    });
    hasCloudDoc = true;
    lastSyncErrorMsg = '';
    lastCloudPullAt = Date.now();
    localStorage.removeItem(STORAGE_KEYS.DIRTY_SYNC);
    syncStatus = 'synced';
    updateAuthUI();
    return { ok: true };
  } catch (err) {
    lastSyncErrorMsg = formatAuthError(err);
    syncStatus = 'error';
    updateAuthUI();
    return { ok: false, error: err };
  }
}

function pullAndMergeCloudSync({ manual = false } = {}) {
  authQueue = authQueue.then(async () => {
    if (!isUserVerified(currentUser)) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      syncStatus = 'offline';
      updateAuthUI();
      if (manual) {
        showAuthFeedback('Kamu sedang offline. Perubahan lokal akan disinkronkan otomatis saat online.', 'info');
      }
      return;
    }

    if (needsInitialReconcile) {
      try {
        const res = await reconcileSessionOnAuth({
          user: currentUser,
          storage: localStorage,
          client: firebaseClient,
          todayStr: getTodayStr()
        });
        hasCloudDoc = res.hasCloudDoc;
        needsInitialReconcile = false;
        lastSyncErrorMsg = '';
        lastCloudPullAt = Date.now();
        syncStatus = 'synced';
        applyUserStateToUi(res.state);
        updateAuthUI();
        if (manual) {
          showAuthFeedback('Data akun berhasil digabungkan dan disinkronkan dengan Cloud.', 'success');
        }
      } catch (err) {
        lastSyncErrorMsg = formatAuthError(err);
        syncStatus = typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'error';
        updateAuthUI();
        if (manual) showAuthFeedback(lastSyncErrorMsg, 'error');
      }
      return;
    }

    syncStatus = 'syncing';
    updateAuthUI();
    try {
      const uid = currentUser.uid;
      const serverDoc = await firebaseClient.fetchUserProgress(uid);
      if (currentUser?.uid !== uid) return;

      const dirtySync = localStorage.getItem(STORAGE_KEYS.DIRTY_SYNC) === '1';
      const themeTouched = localStorage.getItem(STORAGE_KEYS.THEME_TOUCHED) === '1';
      const localSnapshot = readLocalUserState(localStorage, getTodayStr());
      const { merged } = mergeUserState(localSnapshot, serverDoc, {
        todayStr: getTodayStr(),
        themeTouched
      });

      writeLocalUserState(localStorage, merged);
      applyUserStateToUi(merged);

      const serverJson = serverDoc
        ? JSON.stringify({
            m: serverDoc.masteredIds || [],
            w: serverDoc.wrongIds || [],
            s: serverDoc.savedIds || [],
            c: serverDoc.streak?.count || 0,
            d: serverDoc.streak?.lastDate || '',
            t: serverDoc.theme || 'dark'
          })
        : '';
      const mergedJson = JSON.stringify({
        m: merged.masteredIds,
        w: merged.wrongIds,
        s: merged.savedIds,
        c: merged.streak.count,
        d: merged.streak.lastDate,
        t: merged.theme
      });

      if (!serverDoc || dirtySync || serverJson !== mergedJson) {
        await firebaseClient.saveUserProgress(uid, currentUser.email || '', merged, {
          isNew: !serverDoc,
          forceCreate: !serverDoc
        });
      }

      hasCloudDoc = true;
      lastSyncErrorMsg = '';
      lastCloudPullAt = Date.now();
      localStorage.removeItem(STORAGE_KEYS.DIRTY_SYNC);
      localStorage.removeItem(STORAGE_KEYS.THEME_TOUCHED);
      syncStatus = 'synced';
      updateAuthUI();
      if (manual) {
        showAuthFeedback('Data akun berhasil digabungkan dan disinkronkan dengan Cloud.', 'success');
      }
    } catch (err) {
      lastSyncErrorMsg = formatAuthError(err);
      syncStatus = typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'error';
      updateAuthUI();
      if (manual) {
        showAuthFeedback(lastSyncErrorMsg, 'error');
      }
    }
  });
  return authQueue;
}

function enqueueAuthSync(user, { notifyOnSuccess = false } = {}) {
  authQueue = authQueue.then(async () => {
    if (user && user.emailVerified === false) {
      currentUser = user;
      hasCloudDoc = false;
      needsInitialReconcile = false;
      syncStatus = 'idle';
      updateAuthUI();
      if (notifyOnSuccess) {
        showAuthFeedback('Akun dibuat! Cek inbox/spam email kamu dan klik tautan verifikasi untuk mengaktifkan sinkronisasi Cloud.', 'info');
      }
      return;
    }

    const targetUid = user?.uid || null;
    const prevUidInMemory = currentUser?.uid || null;
    if (targetUid !== prevUidInMemory) {
      hasCloudDoc = false;
      needsInitialReconcile = Boolean(targetUid);
    }

    try {
      const activeUid = localStorage.getItem(STORAGE_KEYS.ACTIVE_UID);
      const isDirty = localStorage.getItem(STORAGE_KEYS.DIRTY_SYNC) === '1';

      if (
        targetUid &&
        currentUser?.uid === targetUid &&
        activeUid === targetUid &&
        !needsInitialReconcile &&
        hasCloudDoc &&
        !isDirty
      ) {
        if (isAuthGateMode) closeAuthModal({ force: true });
        if (notifyOnSuccess) {
          showAuthFeedback('Berhasil masuk! Data lokal dan cloud telah disinkronkan.', 'success');
        }
        return;
      }
      if (!targetUid && !currentUser && !activeUid) {
        needsInitialReconcile = false;
        updateAuthUI();
        return;
      }

      const res = await reconcileSessionOnAuth({
        user,
        storage: localStorage,
        client: firebaseClient,
        todayStr: getTodayStr()
      });
      currentUser = user || null;
      hasCloudDoc = res.hasCloudDoc;
      needsInitialReconcile = false;
      lastSyncErrorMsg = '';
      lastCloudPullAt = Date.now();
      syncStatus = user ? 'synced' : 'idle';
      applyUserStateToUi(res.state);
      updateAuthUI();
      if (user && isAuthGateMode) {
        closeAuthModal({ force: true });
      }
      if (notifyOnSuccess && user) {
        showAuthFeedback('Berhasil masuk! Data lokal dan cloud telah disinkronkan.', 'success');
      }
    } catch (err) {
      currentUser = user || null;
      if (user) {
        needsInitialReconcile = true;
      }
      lastSyncErrorMsg = formatAuthError(err);
      syncStatus = typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'error';
      updateAuthUI();
      showAuthFeedback(lastSyncErrorMsg, 'error');
    }
  });
  return authQueue;
}

function setFormBusy(form, busy, busyText) {
  if (!form) return;
  const submitBtn = form.querySelector('button[type="submit"]');
  if (!submitBtn) return;
  if (busy) {
    submitBtn.dataset.prevText = submitBtn.textContent;
    submitBtn.textContent = busyText;
    submitBtn.disabled = true;
  } else {
    submitBtn.textContent = submitBtn.dataset.prevText || submitBtn.textContent;
    submitBtn.disabled = !firebaseClient.isConfigured();
  }
}

function initAuthAndSync() {
  if ($('btnAuthTop')) $('btnAuthTop').onclick = () => openAuthModal({ gate: false });
  if ($('btnCloseAuth')) $('btnCloseAuth').onclick = () => closeAuthModal();
  if ($('authModal')) {
    $('authModal').onclick = (e) => {
      if (e.target === $('authModal') && !isAuthGateMode) closeAuthModal();
    };
  }

  if ($('btnAuthGuestContinue')) {
    $('btnAuthGuestContinue').onclick = () => {
      markGuestChosenInSession();
      closeAuthModal({ force: true });
    };
  }

  if ($('btnAuthCheckVerify')) {
    $('btnAuthCheckVerify').onclick = async () => {
      const btn = $('btnAuthCheckVerify');
      btn.disabled = true;
      showAuthFeedback('');
      try {
        const refreshed = await firebaseClient.reloadUser();
        if (refreshed && refreshed.emailVerified) {
          await enqueueAuthSync(refreshed, { notifyOnSuccess: true });
        } else {
          showAuthFeedback('Email masih belum terverifikasi. Pastikan kamu sudah mengklik tautan di inbox/spam lalu coba lagi.', 'error');
        }
      } catch (err) {
        showAuthFeedback(formatAuthError(err), 'error');
      } finally {
        btn.disabled = false;
      }
    };
  }

  if ($('btnAuthResendVerify')) {
    $('btnAuthResendVerify').onclick = async () => {
      const btn = $('btnAuthResendVerify');
      btn.disabled = true;
      showAuthFeedback('');
      try {
        await firebaseClient.resendVerification();
        showAuthFeedback('Email verifikasi baru telah dikirim! Periksa inbox atau folder spam kamu.', 'success');
      } catch (err) {
        showAuthFeedback(formatAuthError(err), 'error');
      } finally {
        btn.disabled = false;
      }
    };
  }

  if ($('btnAuthVerifyGuest')) {
    $('btnAuthVerifyGuest').onclick = () => {
      markGuestChosenInSession();
      closeAuthModal({ force: true });
    };
  }

  if ($('btnAuthVerifyLogout')) {
    $('btnAuthVerifyLogout').onclick = async () => {
      const btn = $('btnAuthVerifyLogout');
      btn.disabled = true;
      try {
        await firebaseClient.logout();
        await enqueueAuthSync(null);
        switchAuthTab('register');
        showAuthFeedback('Kamu keluar dari akun yang belum diverifikasi. Silakan daftar dengan email yang aktif.', 'info');
      } catch (err) {
        showAuthFeedback(formatAuthError(err), 'error');
      } finally {
        btn.disabled = false;
      }
    };
  }

  document.querySelectorAll('.auth-tab').forEach((tab) => {
    tab.onclick = () => switchAuthTab(tab.dataset.authTab);
  });

  if ($('authLoginForm')) {
    $('authLoginForm').onsubmit = async (e) => {
      e.preventDefault();
      showAuthFeedback('');
      const email = ($('authLoginEmail')?.value || '').trim();
      const password = $('authLoginPassword')?.value || '';
      setFormBusy($('authLoginForm'), true, 'Memproses...');
      try {
        const user = await firebaseClient.login(email, password);
        await enqueueAuthSync(user, { notifyOnSuccess: true });
        $('authLoginPassword').value = '';
      } catch (err) {
        showAuthFeedback(formatAuthError(err), 'error');
      } finally {
        setFormBusy($('authLoginForm'), false);
      }
    };
  }

  if ($('authRegisterForm')) {
    $('authRegisterForm').onsubmit = async (e) => {
      e.preventDefault();
      showAuthFeedback('');
      const email = ($('authRegisterEmail')?.value || '').trim();
      const password = $('authRegisterPassword')?.value || '';
      const confirm = $('authRegisterConfirm')?.value || '';
      if (password.length < 6) {
        showAuthFeedback('Kata sandi minimal 6 karakter.', 'error');
        return;
      }
      if (password !== confirm) {
        showAuthFeedback('Konfirmasi kata sandi tidak cocok.', 'error');
        return;
      }
      setFormBusy($('authRegisterForm'), true, 'Mendaftarkan...');
      try {
        const user = await firebaseClient.register(email, password);
        await enqueueAuthSync(user, { notifyOnSuccess: true });
        $('authRegisterPassword').value = '';
        $('authRegisterConfirm').value = '';
      } catch (err) {
        showAuthFeedback(formatAuthError(err), 'error');
      } finally {
        setFormBusy($('authRegisterForm'), false);
      }
    };
  }

  if ($('authResetForm')) {
    $('authResetForm').onsubmit = async (e) => {
      e.preventDefault();
      showAuthFeedback('');
      const email = ($('authResetEmail')?.value || '').trim();
      setFormBusy($('authResetForm'), true, 'Mengirim...');
      try {
        await firebaseClient.resetPassword(email);
        showAuthFeedback(`Link reset kata sandi telah dikirim ke ${email}. Periksa inbox atau folder spam.`, 'success');
      } catch (err) {
        showAuthFeedback(formatAuthError(err), 'error');
      } finally {
        setFormBusy($('authResetForm'), false);
      }
    };
  }

  if ($('btnSyncNow')) {
    $('btnSyncNow').onclick = () => flushCloudSync({ manual: true });
  }

  if ($('btnAuthLogout')) {
    const btnSaveName = $('btnSaveDisplayName');
  if (btnSaveName) {
    btnSaveName.onclick = async () => {
      if (!firebaseClient || !currentUser) return;
      const input = $('authDisplayNameInput');
      const newName = (input?.value || '').trim();
      if (!newName) {
        showAuthFeedback('Masukkan nama profil terlebih dahulu.', 'error');
        return;
      }
      btnSaveName.disabled = true;
      try {
        const saved = await firebaseClient.updateDisplayName(newName);
        currentUser.displayName = saved;
        if ($('authUserEmail')) $('authUserEmail').textContent = `${saved} (${currentUser.email || ''})`;
        updateAuthUI();
        showAuthFeedback(`Nama profil diubah menjadi "${saved}" ✅`, 'success');
        if (typeof syncDailyLeaderboard === 'function') syncDailyLeaderboard().catch(() => {});
      } catch (err) {
        showAuthFeedback(err?.userMessage || formatAuthError(err), 'error');
      } finally {
        btnSaveName.disabled = false;
      }
    };
  }

  const btnChangePwd = $('btnChangePassword');
  if (btnChangePwd) {
    btnChangePwd.onclick = async () => {
      if (!firebaseClient || !currentUser) return;
      const input = $('authNewPasswordInput');
      const newPwd = input?.value || '';
      if (newPwd.length < 6) {
        showAuthFeedback('Password baru minimal 6 karakter.', 'error');
        return;
      }
      btnChangePwd.disabled = true;
      try {
        await firebaseClient.changePassword(newPwd);
        if (input) input.value = '';
        showAuthFeedback('Password berhasil diperbarui ✅', 'success');
      } catch (err) {
        const code = String(err?.code || '');
        if (code.includes('requires-recent-login')) {
          showAuthFeedback('Demi keamanan, silakan Keluar lalu Masuk kembali terlebih dahulu sebelum mengganti password.', 'error');
        } else {
          showAuthFeedback(err?.userMessage || formatAuthError(err), 'error');
        }
      } finally {
        btnChangePwd.disabled = false;
      }
    };
  }

  const btnResendLoggedIn = $('btnLoggedInResendVerify');
  if (btnResendLoggedIn) {
    btnResendLoggedIn.onclick = async () => {
      if (!firebaseClient || !currentUser) return;
      if (currentUser.emailVerified) {
        showAuthFeedback('Email kamu sudah terverifikasi ✅', 'success');
        return;
      }
      btnResendLoggedIn.disabled = true;
      try {
        await firebaseClient.resendVerification();
        showAuthFeedback('Email verifikasi berhasil dikirim ulang! Cek inbox atau folder spam.', 'success');
      } catch (err) {
        showAuthFeedback(err?.userMessage || formatAuthError(err), 'error');
      } finally {
        btnResendLoggedIn.disabled = false;
      }
    };
  }

  $('btnAuthLogout').onclick = async () => {
      const btn = $('btnAuthLogout');
      btn.disabled = true;
      try {
        if (currentUser && localStorage.getItem(STORAGE_KEYS.DIRTY_SYNC) === '1' && navigator.onLine !== false) {
          await flushCloudSync();
        }
        await firebaseClient.logout();
        await enqueueAuthSync(null);
        switchAuthTab('login');
        showAuthFeedback('Kamu telah keluar. Mode Tamu aktif kembali.', 'info');
      } catch (err) {
        showAuthFeedback(formatAuthError(err), 'error');
      } finally {
        btn.disabled = false;
      }
    };
  }

  function handleAuthInitError() {
    authListenerAttached = false;
    authAttachInFlight = false;
    const activeUid = localStorage.getItem(STORAGE_KEYS.ACTIVE_UID);
    if (activeUid) {
      needsInitialReconcile = true;
      syncStatus = typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'error';
    } else {
      syncStatus = 'idle';
    }
    updateAuthUI();
    if (pendingAuthRetryOnOnline) {
      pendingAuthRetryOnOnline = false;
      return attachAuthListener();
    }
    return Promise.resolve();
  }

  async function attachAuthListener() {
    if (authListenerAttached || authAttachInFlight) return;
    authAttachInFlight = true;
    authListenerAttached = true;
    let retryPromise = null;
    try {
      await firebaseClient.onAuthChange(
        (user) => {
          enqueueAuthSync(user);
        },
        (errRes) => {
          retryPromise = handleAuthInitError(errRes);
        }
      );
    } catch (err) {
      retryPromise = handleAuthInitError(err);
    } finally {
      if (!retryPromise) {
        authAttachInFlight = false;
        pendingAuthRetryOnOnline = false;
      }
    }
    if (retryPromise) {
      await retryPromise;
    }
  }

  window.addEventListener('online', async () => {
    if (firebaseClient.isConfigured()) {
      if (authAttachInFlight) {
        pendingAuthRetryOnOnline = true;
      } else if (!authListenerAttached) {
        await attachAuthListener();
      }
    }
    if (currentUser && (needsInitialReconcile || localStorage.getItem(STORAGE_KEYS.DIRTY_SYNC) === '1')) {
      flushCloudSync();
    } else if (currentUser) {
      syncStatus = 'synced';
      updateAuthUI();
    }
  });

  window.addEventListener('offline', () => {
    if (currentUser || localStorage.getItem(STORAGE_KEYS.ACTIVE_UID)) {
      syncStatus = 'offline';
      updateAuthUI();
    }
  });

  // Flush pending progress saat pindah tab / tutup browser, dan tarik update Cloud saat kembali ke tab
  document.addEventListener('visibilitychange', () => {
    if (!isUserVerified(currentUser)) return;
    if (document.hidden) {
      if (syncTimer || localStorage.getItem(STORAGE_KEYS.DIRTY_SYNC) === '1') {
        flushCloudSync();
      }
    } else if (!isSessionActive && navigator.onLine !== false && Date.now() - lastCloudPullAt > 15000) {
      pullAndMergeCloudSync();
    }
  });

  window.addEventListener('pagehide', () => {
    if (isUserVerified(currentUser) && (syncTimer || localStorage.getItem(STORAGE_KEYS.DIRTY_SYNC) === '1')) {
      flushCloudSync();
    }
  });

  updateAuthUI();
  if (
    firebaseClient.isConfigured() &&
    !currentUser &&
    !localStorage.getItem(STORAGE_KEYS.ACTIVE_UID) &&
    !hasChosenGuestInSession()
  ) {
    openAuthModal({ gate: true });
  }
  attachAuthListener();
}

function openImageZoom(url, caption = '') {
  const modal = $('imageZoomModal');
  const img = $('imageZoomImg');
  const cap = $('imageZoomCaption');
  if (!modal || !img) return;
  img.src = url;
  if (cap) {
    cap.textContent = caption;
    cap.classList.toggle('hidden', !caption);
  }
  modal.classList.remove('hidden');
}

function closeImageZoom() {
  const modal = $('imageZoomModal');
  if (modal) modal.classList.add('hidden');
}

if ($('btnCloseImageZoom')) $('btnCloseImageZoom').onclick = closeImageZoom;
if ($('imageZoomModal')) {
  $('imageZoomModal').onclick = (e) => {
    if (e.target === $('imageZoomModal')) closeImageZoom();
  };
}

init();
