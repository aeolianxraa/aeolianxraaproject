if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

const STORAGE_WRONG = 'ukmppd_wrong_ids';
const STORAGE_SAVED = 'ukmppd_saved_ids';
const STORAGE_MASTERED = 'ukmppd_mastered_ids';
const STORAGE_STREAK = 'ukmppd_streak_data';
const STORAGE_THEME = 'ukmppd_theme';

let allQuestions = [];
let sessionQuestions = [];
let currentIndex = 0;
let selectedStase = 'Semua';
let selectedMode = 'practice'; // 'practice' | 'cbt'
let isReviewing = false;
let showHighlight = false;
let comboCount = 0;

let answers = {}; // { qId: 'A' }
let flagged = new Set();
let wrongIds = new Set(JSON.parse(localStorage.getItem(STORAGE_WRONG) || '[]'));
let savedIds = new Set(JSON.parse(localStorage.getItem(STORAGE_SAVED) || '[]'));
let masteredIds = new Set(JSON.parse(localStorage.getItem(STORAGE_MASTERED) || '[]'));

let timerInterval = null;
let secondsLeft = 0;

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

async function init() {
  initTheme();
  $('streakCount').textContent = loadStreak().count;

  try {
    const res = await fetch('./questions.json');
    allQuestions = await res.json();
  } catch (e) {
    alert('Gagal memuat questions.json. Jalankan lewat local server atau GitHub Pages.');
    return;
  }

  renderHome();
  bindEvents();
}

function saveLocal() {
  localStorage.setItem(STORAGE_WRONG, JSON.stringify([...wrongIds]));
  localStorage.setItem(STORAGE_SAVED, JSON.stringify([...savedIds]));
  localStorage.setItem(STORAGE_MASTERED, JSON.stringify([...masteredIds]));
}

function getFilteredQuestions(stase) {
  if (stase === 'Semua') return [...allQuestions];
  if (stase === 'Pernah Salah') return allQuestions.filter((q) => wrongIds.has(q.id));
  if (stase === 'Bookmark') return allQuestions.filter((q) => savedIds.has(q.id));
  return allQuestions.filter((q) => q.stase === stase);
}

function showView(viewId) {
  ['viewHome', 'viewQuiz', 'viewResult'].forEach((id) => {
    const el = $(id);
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
  if (!inQuiz) {
    clearInterval(timerInterval);
    $('timerBadge').classList.add('hidden');
  }
}

function renderHome() {
  $('statTotal').textContent = allQuestions.length;
  $('statWrong').textContent = wrongIds.size;
  $('statSaved').textContent = savedIds.size;
  $('streakCount').textContent = loadStreak().count;

  // Mastery progress
  const total = allQuestions.length || 1;
  const masteredCount = allQuestions.filter((q) => masteredIds.has(q.id)).length;
  const pct = Math.round((masteredCount / total) * 100);
  $('masterySub').textContent = `${masteredCount} dari ${allQuestions.length} soal dikuasai`;
  $('masteryPct').textContent = `${pct}%`;
  $('masteryBar').style.width = `${pct}%`;

  const staseList = ['Semua', ...new Set(allQuestions.map((q) => q.stase)), 'Pernah Salah', 'Bookmark'];
  const container = $('staseChips');
  container.innerHTML = '';

  staseList.forEach((stase) => {
    const count = getFilteredQuestions(stase).length;
    const btn = document.createElement('button');
    btn.className = 'btn-chip' + (selectedStase === stase ? ' active' : '');
    btn.innerHTML = `${stase} <span class="chip-count">${count}</span>`;
    btn.onclick = () => {
      selectedStase = stase;
      renderHome();
    };
    container.appendChild(btn);
  });

  const selectedCount = getFilteredQuestions(selectedStase).length;
  const modeLabel = selectedMode === 'cbt' ? 'Tryout CBT' : 'Latihan';
  $('btnStart').textContent = selectedCount > 0
    ? `Mulai ${modeLabel} (${selectedCount} Soal) →`
    : `Belum Ada Soal di Filter Ini`;
  $('btnStart').disabled = selectedCount === 0;

  showView('viewHome');
}

function startSession() {
  sessionQuestions = getFilteredQuestions(selectedStase);

  if (sessionQuestions.length === 0) {
    alert('Belum ada soal di filter ini.');
    return;
  }

  currentIndex = 0;
  answers = {};
  flagged = new Set();
  isReviewing = false;
  showHighlight = false;
  comboCount = 0;

  if (selectedMode === 'cbt') {
    secondsLeft = sessionQuestions.length * 60; // 1 menit per soal
    updateTimerDisplay();
    $('timerBadge').classList.remove('hidden');
    clearInterval(timerInterval);
    timerInterval = setInterval(() => {
      secondsLeft--;
      updateTimerDisplay();
      if (secondsLeft <= 0) {
        finishSession();
      }
    }, 1000);
  }

  showView('viewQuiz');
  renderQuestion();
}

function updateTimerDisplay() {
  const m = String(Math.floor(Math.max(0, secondsLeft) / 60)).padStart(2, '0');
  const s = String(Math.max(0, secondsLeft) % 60).padStart(2, '0');
  $('timerBadge').textContent = `⏱ ${m}:${s}`;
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

  if (reveal && selectedMode === 'practice' && userAns) {
    showHighlight = true;
  }

  const progressPct = ((currentIndex + 1) / sessionQuestions.length) * 100;
  $('quizProgressBar').style.width = `${progressPct}%`;

  $('qCounter').textContent = `Soal ${currentIndex + 1} / ${sessionQuestions.length}`;
  $('qStase').textContent = q.stase;
  $('qVignette').innerHTML = highlightText(q.vignette, q.keywords);

  const showCombo = selectedMode === 'practice' && !isReviewing && comboCount >= 2;
  $('comboBadge').classList.toggle('hidden', !showCombo);
  if (showCombo) $('comboBadge').textContent = `🔥 ${comboCount} beruntun`;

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
    masteredIds.add(q.id);
    comboCount++;
  } else {
    wrongIds.add(q.id);
    masteredIds.delete(q.id);
    comboCount = 0;
  }
  saveLocal();
  renderQuestion();
}

function finishSession() {
  clearInterval(timerInterval);
  let correct = 0;
  sessionQuestions.forEach((q) => {
    if (answers[q.id] === q.answer) {
      correct++;
      wrongIds.delete(q.id);
      masteredIds.add(q.id);
    } else {
      wrongIds.add(q.id);
      masteredIds.delete(q.id);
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
  $('resSummary').textContent = `Kamu menjawab benar ${correct} dari ${total} soal pada sesi ini.`;

  const ring = $('scoreRing');
  ring.style.setProperty('--pct', `${pct}%`);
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

  $('btnStart').onclick = startSession;
  $('btnHome').onclick = renderHome;
  $('btnBackHome').onclick = renderHome;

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

  $('btnFinish').onclick = finishSession;

  $('btnReviewAll').onclick = () => {
    isReviewing = true;
    showHighlight = true;
    currentIndex = 0;
    showView('viewQuiz');
    renderQuestion();
  };

  $('btnHighlight').onclick = () => {
    showHighlight = !showHighlight;
    renderQuestion();
  };

  $('btnFlag').onclick = () => {
    const id = sessionQuestions[currentIndex].id;
    if (flagged.has(id)) flagged.delete(id);
    else flagged.add(id);
    renderQuestion();
  };

  $('btnBookmark').onclick = () => {
    const id = sessionQuestions[currentIndex].id;
    if (savedIds.has(id)) savedIds.delete(id);
    else savedIds.add(id);
    saveLocal();
    renderQuestion();
  };

  $('btnNavGrid').onclick = openNavModal;
  $('btnCloseNav').onclick = () => $('navModal').classList.add('hidden');
  $('navModal').onclick = (e) => {
    if (e.target === $('navModal')) $('navModal').classList.add('hidden');
  };

  // Keyboard shortcuts in quiz view
  document.addEventListener('keydown', (e) => {
    if ($('viewQuiz').classList.contains('hidden')) return;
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

init();
