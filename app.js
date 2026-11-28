if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

const ACTIVE_BATCH_CACHE = 'uknpdpd-active-batch';
const VIRTUAL_SESSION_URL = './data/chunks/_active-session.json';

const STORAGE_WRONG = 'ukmppd_wrong_ids';
const STORAGE_SAVED = 'ukmppd_saved_ids';
const STORAGE_MASTERED = 'ukmppd_mastered_ids';
const STORAGE_MASTERED_STASE = 'ukmppd_mastered_stase';
const STORAGE_WRONG_BANK = 'ukmppd_wrong_bank';
const STORAGE_SAVED_BANK = 'ukmppd_saved_bank';
const STORAGE_STREAK = 'ukmppd_streak_data';
const STORAGE_THEME = 'ukmppd_theme';
const STORAGE_CACHED_LABEL = 'ukmppd_cached_label';

const TRYOUT_TARGET = 100;
const SERIOUS_TARGET = 120;
const SERIOUS_DURATION_SECONDS = 120 * 60; // 120 menit
const SERIOUS_MAX_HIGHLIGHT = 5;
const MAX_CHEAT_STRIKES = 3;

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
let wrongIds = new Set(JSON.parse(localStorage.getItem(STORAGE_WRONG) || '[]'));
let savedIds = new Set(JSON.parse(localStorage.getItem(STORAGE_SAVED) || '[]'));
let masteredIds = new Set(JSON.parse(localStorage.getItem(STORAGE_MASTERED) || '[]'));
let masteredStaseMap = JSON.parse(localStorage.getItem(STORAGE_MASTERED_STASE) || '{}');
let wrongBank = JSON.parse(localStorage.getItem(STORAGE_WRONG_BANK) || '{}');
let savedBank = JSON.parse(localStorage.getItem(STORAGE_SAVED_BANK) || '{}');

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
  applyTheme(saved);
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem(STORAGE_THEME, theme);
  $('btnTheme').textContent = theme === 'dark' ? '☀' : '☾';
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', theme === 'dark' ? '#080d1a' : '#f1f5f9');
}

function getTodayStr() {
  return new Date().toISOString().slice(0, 10);
}

function loadStreak() {
  const data = JSON.parse(localStorage.getItem(STORAGE_STREAK) || '{"count":0,"lastDate":""}');
  const today = getTodayStr();
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  if (data.lastDate && data.lastDate !== today && data.lastDate !== yesterday) {
    data.count = 0;
  }
  return data;
}

function recordStudyActivity() {
  const data = loadStreak();
  const today = getTodayStr();
  if (data.lastDate !== today) {
    data.count = (data.count || 0) + 1;
    data.lastDate = today;
    localStorage.setItem(STORAGE_STREAK, JSON.stringify(data));
  }
  $('streakCount').textContent = data.count;
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function saveLocal() {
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

async function fetchBatchWithOfflineCache(batchPath, label) {
  const url = './' + batchPath.replace(/^\.\//, '');

  // Cek apakah batch ini sudah ada di cache aktif
  if ('caches' in window) {
    const cache = await caches.open(ACTIVE_BATCH_CACHE);
    const cached = await cache.match(url);
    if (cached) {
      return await cached.json();
    }
  }

  // Ambil secara online -> jika sukses baru hapus batch lama & simpan batch baru
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  await replaceActiveCache(url, data, label);
  return data;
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
    const res = await fetch('./data/manifest.json');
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

  renderHome();
  showView('viewLanding');
  bindEvents();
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

function renderHome() {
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
    Object.values(masteredStaseMap).forEach((staseName) => {
      countByStase[staseName] = (countByStase[staseName] || 0) + 1;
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
      { name: 'Pernah Salah', count: Object.keys(wrongBank).length || wrongIds.size },
      { name: 'Bookmark', count: Object.keys(savedBank).length || savedIds.size }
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
        ? Object.keys(wrongBank).length
        : Object.keys(savedBank).length;
      $('btnStart').textContent = count > 0
        ? `Mulai Latihan ${selectedStase} (${count} Soal) →`
        : `Belum Ada Soal di ${selectedStase}`;
      $('btnStart').disabled = count === 0;
    }
  } else {
    $('batchSection').classList.add('hidden');
    const target = selectedMode === 'serious' ? SERIOUS_TARGET : TRYOUT_TARGET;
    const actualCount = Math.min(target, totalQ);
    const modeLabel = selectedMode === 'serious' ? 'Mode Serius (Anti-Cheat)' : 'Tryout CBT';
    $('tryoutInfoText').textContent = selectedMode === 'serious'
      ? `🛡️ Mengambil ${actualCount} soal acak lintas stase (batas waktu 120 menit). Dilarang berpindah tab/keluar layar — 3x pelanggaran langsung membatalkan sesi.`
      : `⏱️ Mengambil ${actualCount} soal acak lintas stase (${actualCount} menit). Soal diunduh sekali untuk sesi ini lalu bisa dikerjakan offline.`;
    $('btnStart').textContent = actualCount > 0
      ? `Mulai ${modeLabel} (${actualCount} Soal) →`
      : 'Bank Soal Masih Kosong';
    $('btnStart').disabled = actualCount === 0;
  }

  showView('viewHome');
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
        sessionQuestions = Object.values(wrongBank);
      } else if (selectedStase === 'Bookmark') {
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
      const target = selectedMode === 'serious' ? SERIOUS_TARGET : TRYOUT_TARGET;
      const label = selectedMode === 'serious' ? `Serius (${target})` : `Tryout (${target})`;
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
  showHighlight = false;
  comboCount = 0;
  cheatStrikes = 0;
  lastCheatTime = 0;
  isPaused = false;
  seriousHighlightedIds = new Set();

  if (selectedMode === 'cbt' || selectedMode === 'serious') {
    secondsLeft = selectedMode === 'serious'
      ? SERIOUS_DURATION_SECONDS
      : sessionQuestions.length * 60;
    updateTimerDisplay();
    $('timerBadge').classList.remove('hidden');
    clearInterval(timerInterval);
    timerInterval = setInterval(() => {
      if (isPaused) return;
      secondsLeft--;
      updateTimerDisplay();
      if (secondsLeft <= 0) {
        finishSession();
      }
    }, 1000);
  }

  if (selectedMode === 'serious') {
    $('cheatBadge').textContent = `🛡️ 0/${MAX_CHEAT_STRIKES}`;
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

  cheatStrikes++;
  $('cheatBadge').textContent = `🛡️ ${cheatStrikes}/${MAX_CHEAT_STRIKES}`;

  if (cheatStrikes >= MAX_CHEAT_STRIKES) {
    $('cheatModal').classList.add('hidden');
    finishSession({ abortedByCheat: true });
    return;
  }

  const remaining = MAX_CHEAT_STRIKES - cheatStrikes;
  $('cheatCountPill').textContent = `PERINGATAN ${cheatStrikes} / ${MAX_CHEAT_STRIKES}`;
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

  const showCombo = selectedMode === 'practice' && !isReviewing && comboCount >= 2;
  $('comboBadge').classList.toggle('hidden', !showCombo);
  if (showCombo) $('comboBadge').textContent = `🔥 ${comboCount} beruntun`;

  if (isSeriousActive) {
    const remainingHl = Math.max(0, SERIOUS_MAX_HIGHLIGHT - seriousHighlightedIds.size);
    $('btnHighlight').textContent = `✦ Highlight (${remainingHl}/${SERIOUS_MAX_HIGHLIGHT})`;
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
  $('btnFinish').classList.toggle('hidden', !isLast && selectedMode === 'practice');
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
}

function finishSession(opts = {}) {
  const { abortedByCheat = false } = opts;
  isSessionActive = false;
  clearInterval(timerInterval);

  let correct = 0;
  sessionQuestions.forEach((q) => {
    if (answers[q.id] === q.answer) {
      correct++;
      wrongIds.delete(q.id);
      delete wrongBank[q.id];
      masteredIds.add(q.id);
      masteredStaseMap[q.id] = q.stase || 'Umum';
    } else if (answers[q.id]) {
      wrongIds.add(q.id);
      wrongBank[q.id] = q;
      masteredIds.delete(q.id);
      delete masteredStaseMap[q.id];
    }
  });
  saveLocal();
  recordStudyActivity();

  const total = sessionQuestions.length;
  const wrong = total - correct;
  const pct = Math.round((correct / total) * 100);

  $('resScore').textContent = `${pct}%`;
  $('resCorrect').textContent = correct;
  $('resWrong').textContent = wrong;
  $('resTotal').textContent = total;

  const ring = $('scoreRing');
  ring.style.setProperty('--pct', `${pct}%`);

  if (abortedByCheat) {
    $('sadCheatBanner').classList.remove('hidden');
    ring.style.setProperty('--ring-color', 'var(--danger)');
    $('resBadge').textContent = 'Sesi Dibatalkan (Anti-Cheat)';
    $('resTitle').textContent = 'Yah, Kurang Serius Nih...';
    $('resSummary').textContent = `Pengerjaan dihentikan pada pelanggaran ke-3. Skor sementara kamu: ${correct} benar dari ${total} soal.`;
  } else {
    $('sadCheatBanner').classList.add('hidden');
    $('resSummary').textContent = `Kamu menjawab benar ${correct} dari ${total} soal pada sesi ini.`;
    if (pct >= 80) {
      ring.style.setProperty('--ring-color', 'var(--success)');
      $('resBadge').textContent = 'Kompeten • Siap One Shot';
      $('resTitle').textContent = 'Mantap, Pertahankan!';
    } else if (pct >= 60) {
      ring.style.setProperty('--ring-color', 'var(--warn)');
      $('resBadge').textContent = 'Cukup Baik';
      $('resTitle').textContent = 'Sedikit Lagi Tembus Target!';
    } else {
      ring.style.setProperty('--ring-color', 'var(--danger)');
      $('resBadge').textContent = 'Perlu Review';
      $('resTitle').textContent = 'Yuk Bedah Pembahasannya';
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
  sessionQuestions.forEach((q, idx) => {
    const cell = document.createElement('button');
    cell.className = 'nav-cell';
    if (idx === currentIndex) cell.classList.add('current');
    if (flagged.has(q.id)) cell.classList.add('flagged');
    else if (answers[q.id]) cell.classList.add('answered');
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
    applyTheme(current === 'dark' ? 'light' : 'dark');
  };

  $('btnStart').onclick = () => startSession();
  $('btnHome').onclick = () => showView('viewLanding');
  $('btnBackHome').onclick = renderHome;

  // Landing / Menu Utama & Materi (Full Online)
  if ($('btnLandingSoal')) $('btnLandingSoal').onclick = () => renderHome();
  if ($('btnLandingMateri')) $('btnLandingMateri').onclick = () => openMateriList();
  if ($('btnSoalBackLanding')) $('btnSoalBackLanding').onclick = () => showView('viewLanding');
  if ($('btnMateriTop')) $('btnMateriTop').onclick = () => openMateriList();
  if ($('btnMateriBackHome')) $('btnMateriBackHome').onclick = () => showView('viewLanding');
  if ($('btnMateriBackList')) $('btnMateriBackList').onclick = () => showView('viewMateriList');
  if ($('btnMateriRetry')) $('btnMateriRetry').onclick = () => openMateriList();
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

  $('btnReviewAll').onclick = () => {
    isReviewing = true;
    showHighlight = true;
    currentIndex = 0;
    showView('viewQuiz');
    renderQuestion();
  };

  $('btnHighlight').onclick = () => {
    const q = sessionQuestions[currentIndex];
    if (!q) return;
    if (selectedMode === 'serious' && !isReviewing) {
      if (seriousHighlightedIds.has(q.id)) {
        showHighlight = !showHighlight;
      } else if (seriousHighlightedIds.size < SERIOUS_MAX_HIGHLIGHT) {
        seriousHighlightedIds.add(q.id);
        showHighlight = true;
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
    const res = await fetch('./data/materi/index.json', { cache: 'no-store' });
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
        <button class="btn-primary" onclick="openMateriList()">Kembali ke Daftar</button>
      </div>`;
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
        <button class="btn-primary" onclick="openMateriList()">Kembali ke Daftar</button>
      </div>`;
  }
}

function renderMateriDetail(data) {
  const container = $('materiDetailContent');
  const pearlsHtml = (data.clinical_pearls || [])
    .map((p) => `<div class="materi-pearl-item"><strong>${p.label}</strong>${p.text}</div>`)
    .join('');

  const diagramHtml = data.diagram_svg
    ? `<section class="materi-diagram-card">
         <div class="materi-section-label">✨ Visual Alur &amp; Skema Cepat</div>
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
    ${diagramHtml}
    ${sectionsHtml}
    ${redFlagsHtml}
    ${mnemonicsHtml}
    ${flashcardHtml}
    ${quizHtml}
  `;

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
(function initMusicPlayer() {
  const fab = $('musicFab');
  const panel = $('musicPanel');
  if (!fab || !panel) return;

  fab.onclick = (e) => {
    e.stopPropagation();
    panel.classList.toggle('hidden');
  };
  $('btnCloseMusic').onclick = () => panel.classList.add('hidden');
  document.addEventListener('click', (e) => {
    if (!panel.classList.contains('hidden') && !panel.contains(e.target) && e.target !== fab) {
      panel.classList.add('hidden');
    }
  });

  // Tab switch: Playlist Cozy (Full) vs Backsound (Offline)
  document.querySelectorAll('.music-tab').forEach((tab) => {
    tab.onclick = () => {
      document.querySelectorAll('.music-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      const target = tab.dataset.mtab;
      $('musicTabPlaylist').classList.toggle('hidden', target !== 'playlist');
      $('musicTabFocus').classList.toggle('hidden', target !== 'focus');
    };
  });

  // Curated Full-Length Cozy Study Playlist (Audius, 0 Iklan, Auto-Next)
  const COZY_PLAYLIST = [
    { id: '724a9By', title: 'Cozy Soft Piano & Strings', artist: 'tobyjaguar', dur: '3:00' },
    { id: 'xQKyY1X', title: 'Deep & Sweet Piano', artist: 'Marc Corominas', dur: '2:18' },
    { id: '4zKq9', title: 'Mind Sound (Acoustic Relax)', artist: 'Mind Sounds', dur: '3:52' },
    { id: '7A9O9', title: 'Study Lofi Chill', artist: 'StudyChill', dur: '2:44' },
    { id: 'v73XR', title: 'Coffee & Jazz Cafe', artist: 'lofi universe', dur: '2:44' }
  ];

  const cozyListEl = $('cozyTrackList');
  const cozyAudio = $('cozyAudio');
  const cozyNpBox = $('cozyNowPlaying');
  let currentCozyIdx = -1;

  function updateFabState() {
    const playing = (cozyAudio && !cozyAudio.paused && !cozyAudio.ended) || Boolean(activeFocusType);
    fab.classList.toggle('playing', playing);
  }

  function playCozyTrack(idx) {
    if (idx < 0 || idx >= COZY_PLAYLIST.length) return;
    stopFocusSound();
    currentCozyIdx = idx;
    const tr = COZY_PLAYLIST[idx];
    cozyListEl.querySelectorAll('.music-track-item').forEach((b, i) => {
      b.classList.toggle('active', i === idx);
    });
    $('cozyNpTitle').textContent = tr.title;
    $('cozyNpArtist').textContent = `${tr.artist} • Full (${tr.dur})`;
    cozyNpBox.classList.remove('hidden');
    cozyAudio.src = `https://api.audius.co/v1/tracks/${tr.id}/stream?app_name=uknpdpd_prep`;
    cozyAudio.play().catch(() => {});
    updateFabState();
  }

  if (cozyListEl && cozyAudio) {
    COZY_PLAYLIST.forEach((tr, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'music-track-item';
      btn.innerHTML = `
        <div class="music-track-meta">
          <strong>${tr.title}</strong>
          <span>${tr.artist} • ${tr.dur}</span>
        </div>
        <span>▶</span>
      `;
      btn.onclick = () => playCozyTrack(idx);
      cozyListEl.appendChild(btn);
    });
    cozyAudio.addEventListener('play', updateFabState);
    cozyAudio.addEventListener('pause', updateFabState);
    cozyAudio.addEventListener('ended', () => {
      playCozyTrack((currentCozyIdx + 1) % COZY_PLAYLIST.length);
    });
  }

  let focusCtx = null;
  let focusGain = null;
  let focusNodes = [];
  let focusTimer = null;
  let activeFocusType = null;

  function stopFocusSound() {
    if (focusTimer) {
      clearInterval(focusTimer);
      focusTimer = null;
    }
    focusNodes.forEach((n) => {
      try { if (n.stop) n.stop(); } catch (_) {}
      try { n.disconnect(); } catch (_) {}
    });
    focusNodes = [];
    activeFocusType = null;
    document.querySelectorAll('.focus-btn').forEach((b) => b.classList.remove('active'));
    fab.classList.remove('playing');
  }

  function playMelodicNote(freq, startTime, duration, style) {
    if (!focusCtx || !focusGain) return;
    const osc = focusCtx.createOscillator();
    const osc2 = focusCtx.createOscillator();
    const filter = focusCtx.createBiquadFilter();
    const env = focusCtx.createGain();

    if (style === 'piano') {
      osc.type = 'triangle';
      osc2.type = 'sine';
      osc.frequency.setValueAtTime(freq, startTime);
      osc2.frequency.setValueAtTime(freq * 2, startTime);
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(1600, startTime);
      filter.frequency.exponentialRampToValueAtTime(420, startTime + duration);

      env.gain.setValueAtTime(0.0001, startTime);
      env.gain.linearRampToValueAtTime(0.28, startTime + 0.025);
      env.gain.exponentialRampToValueAtTime(0.0008, startTime + duration);
    } else {
      // Warm acoustic guitar fingerstyle pluck
      osc.type = 'sawtooth';
      osc2.type = 'triangle';
      osc.frequency.setValueAtTime(freq, startTime);
      osc2.frequency.setValueAtTime(freq, startTime);
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(2200, startTime);
      filter.frequency.exponentialRampToValueAtTime(340, startTime + duration * 0.75);

      env.gain.setValueAtTime(0.0001, startTime);
      env.gain.linearRampToValueAtTime(0.22, startTime + 0.012);
      env.gain.exponentialRampToValueAtTime(0.0008, startTime + duration);
    }

    const subGain = focusCtx.createGain();
    subGain.gain.value = style === 'piano' ? 0.25 : 0.5;

    osc.connect(filter);
    osc2.connect(subGain);
    subGain.connect(filter);
    filter.connect(env);
    env.connect(focusGain);

    osc.start(startTime);
    osc2.start(startTime);
    osc.stop(startTime + duration + 0.05);
    osc2.stop(startTime + duration + 0.05);
  }

  function startFocusSound(type) {
    if (activeFocusType === type) {
      stopFocusSound();
      return;
    }
    if (cozyAudio && !cozyAudio.paused) cozyAudio.pause();
    stopFocusSound();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!focusCtx) focusCtx = new AudioCtx();
    if (focusCtx.state === 'suspended') focusCtx.resume();

    focusGain = focusCtx.createGain();
    const vol = (Number($('focusVolume').value) || 45) / 100;
    focusGain.gain.value = vol * 0.45;
    focusGain.connect(focusCtx.destination);

    if (type === 'rain' || type === 'brown') {
      const bufferSize = focusCtx.sampleRate * 3;
      const buffer = focusCtx.createBuffer(1, bufferSize, focusCtx.sampleRate);
      const data = buffer.getChannelData(0);
      let lastOut = 0;
      for (let i = 0; i < bufferSize; i++) {
        const white = Math.random() * 2 - 1;
        if (type === 'brown') {
          data[i] = (lastOut + 0.02 * white) / 1.02;
          lastOut = data[i];
          data[i] *= 3.2;
        } else {
          data[i] = white * 0.45;
        }
      }
      const noise = focusCtx.createBufferSource();
      noise.buffer = buffer;
      noise.loop = true;

      const filter = focusCtx.createBiquadFilter();
      filter.type = type === 'rain' ? 'bandpass' : 'lowpass';
      filter.frequency.value = type === 'rain' ? 1100 : 320;
      filter.Q.value = type === 'rain' ? 0.6 : 1.0;

      noise.connect(filter);
      filter.connect(focusGain);
      noise.start();
      focusNodes.push(noise, filter, focusGain);
    } else if (type === 'piano' || type === 'guitar') {
      // Progresi akor santai: Cmaj7 -> Am7 -> Fmaj7 -> G6
      const chords = type === 'piano'
        ? [
            [261.63, 329.63, 392.00, 493.88, 523.25], // Cmaj7
            [220.00, 261.63, 329.63, 392.00, 440.00], // Am7
            [174.61, 220.00, 261.63, 329.63, 349.23], // Fmaj7
            [196.00, 246.94, 293.66, 329.63, 392.00]  // G6
          ]
        : [
            [130.81, 196.00, 246.94, 329.63, 392.00, 329.63], // Cmaj7 fingerstyle
            [110.00, 164.81, 220.00, 261.63, 329.63, 261.63], // Am7
            [174.61, 220.00, 261.63, 329.63, 261.63, 220.00], // Fmaj7
            [196.00, 246.94, 293.66, 392.00, 293.66, 246.94]  // G6
          ];
      let chordIdx = 0;
      const stepSec = type === 'piano' ? 0.55 : 0.38;
      const barMs = Math.round(chords[0].length * stepSec * 1000) + (type === 'piano' ? 400 : 120);

      const scheduleBar = () => {
        if (!focusCtx || activeFocusType !== type) return;
        const now = focusCtx.currentTime + 0.05;
        const notes = chords[chordIdx % chords.length];
        notes.forEach((f, idx) => {
          playMelodicNote(f, now + idx * stepSec, type === 'piano' ? 2.4 : 1.7, type);
        });
        chordIdx++;
      };
      scheduleBar();
      focusTimer = setInterval(scheduleBar, barMs);
      focusNodes.push(focusGain);
    }

    activeFocusType = type;
    document.querySelectorAll('.focus-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.sound === type);
    });
    fab.classList.add('playing');
  }

  document.querySelectorAll('.focus-btn').forEach((btn) => {
    btn.onclick = () => startFocusSound(btn.dataset.sound);
  });
  $('btnStopFocus').onclick = stopFocusSound;
  $('focusVolume').oninput = () => {
    if (focusGain) {
      focusGain.gain.value = ((Number($('focusVolume').value) || 0) / 100) * 0.35;
    }
  };
})();

init();
