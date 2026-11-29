import { firebaseConfig, isFirebaseConfigured } from './firebase-config.js?v=24';
import { sanitizeUserState } from './sync-logic.js';

const FIREBASE_SDK_VERSION = '11.6.0';
const FIREBASE_CDN_BASE = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}`;

async function defaultSdkLoader() {
  const [appMod, authMod, fsMod] = await Promise.all([
    import(`${FIREBASE_CDN_BASE}/firebase-app.js`),
    import(`${FIREBASE_CDN_BASE}/firebase-auth.js`),
    import(`${FIREBASE_CDN_BASE}/firebase-firestore.js`)
  ]);
  return { appMod, authMod, fsMod };
}

function defaultIsOnline() {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

function isFileProtocol() {
  return typeof window !== 'undefined' && window.location?.protocol === 'file:';
}

export function formatAuthError(err) {
  const code = String(err?.code || err?.message || '').toLowerCase();

  if (code.includes('auth/invalid-credential') || code.includes('auth/wrong-password') || code.includes('auth/user-not-found')) {
    return 'Email atau kata sandi salah. Periksa kembali lalu coba lagi.';
  }
  if (code.includes('auth/email-already-in-use')) {
    return 'Email ini sudah terdaftar. Silakan masuk atau gunakan menu Reset Sandi.';
  }
  if (code.includes('auth/weak-password')) {
    return 'Kata sandi terlalu lemah. Gunakan minimal 6 karakter.';
  }
  if (code.includes('auth/invalid-email')) {
    return 'Format alamat email tidak valid.';
  }
  if (code.includes('auth/missing-password')) {
    return 'Kata sandi wajib diisi.';
  }
  if (code.includes('auth/too-many-requests')) {
    return 'Terlalu banyak percobaan. Tunggu beberapa saat sebelum mencoba lagi.';
  }
  if (code.includes('auth/network-request-failed')) {
    return 'Koneksi internet bermasalah. Pastikan kamu sedang online.';
  }
  if (code.includes('auth/unauthorized-domain')) {
    return 'Domain aplikasi belum terdaftar di Firebase Authorized Domains. Cek FIREBASE_SETUP.md.';
  }
  if (code.includes('auth/operation-not-allowed')) {
    return 'Login Email/Password belum diaktifkan di Firebase Authentication Console.';
  }
  if (code.includes('auth/user-disabled')) {
    return 'Akun ini sedang dinonaktifkan oleh administrator.';
  }
  if (code.includes('auth/requires-recent-login')) {
    return 'Demi keamanan, silakan keluar dan masuk kembali terlebih dahulu.';
  }
  if (code.includes('auth/email-not-verified')) {
    return 'Email belum diverifikasi. Klik tautan verifikasi di inbox atau folder spam email kamu.';
  }
  if (code.includes('auth/cooldown')) {
    return err?.userMessage || 'Tunggu beberapa detik sebelum mencoba lagi.';
  }
  if (code.includes('permission-denied')) {
    return 'Sinkronisasi cloud sementara belum bisa diakses. Pastikan email sudah diverifikasi atau coba keluar lalu masuk kembali. Progres belajarmu tetap aman tersimpan di perangkat ini.';
  }
  return err?.userMessage || 'Terjadi gangguan autentikasi. Silakan coba lagi.';
}

export function createFirebaseClient(options = {}) {
  const config = options.config ?? firebaseConfig;
  const sdkLoader = options.sdkLoader ?? defaultSdkLoader;
  const isOnline = options.isOnline ?? defaultIsOnline;

  let sdk = null;
  let app = null;
  let auth = null;
  let db = null;
  let initPromise = null;

  function isConfigured() {
    if (isFileProtocol()) return false;
    return isFirebaseConfigured(config);
  }

  function isReady() {
    return Boolean(sdk && app && auth && db);
  }

  async function init() {
    if (!isConfigured()) {
      return { ok: false, reason: 'unconfigured' };
    }
    if (isReady()) {
      return { ok: true, auth, db };
    }
    if (initPromise) {
      return initPromise;
    }

    initPromise = (async () => {
      try {
        sdk = await sdkLoader();
        const { appMod, authMod, fsMod } = sdk;
        const existingApps = typeof appMod.getApps === 'function' ? appMod.getApps() : [];
        app = existingApps.length > 0 && typeof appMod.getApp === 'function'
          ? appMod.getApp()
          : appMod.initializeApp(config);
        auth = authMod.getAuth(app);
        db = fsMod.getFirestore(app);
        return { ok: true, auth, db };
      } catch (error) {
        sdk = null;
        app = null;
        auth = null;
        db = null;
        return { ok: false, reason: 'init-failed', error };
      } finally {
        if (!isReady()) {
          initPromise = null;
        }
      }
    })();

    return initPromise;
  }

  async function requireReady() {
    if (!isConfigured()) {
      const err = new Error('Firebase belum dikonfigurasi.');
      err.userMessage = 'Layanan akun belum dikonfigurasi. Aplikasi tetap bisa dipakai dalam Mode Tamu.';
      throw err;
    }
    const res = await init();
    if (!res.ok) {
      const err = res.error || new Error('Gagal menghubungkan ke layanan Firebase.');
      if (!err.userMessage) {
        err.userMessage = isOnline()
          ? 'Gagal memuat layanan Firebase. Periksa koneksi atau konfigurasi.'
          : 'Kamu sedang offline. Hubungkan internet untuk masuk atau mendaftar.';
      }
      throw err;
    }
    return sdk;
  }

  async function onAuthChange(callback, onInitError) {
    if (typeof callback !== 'function') return () => {};
    if (!isConfigured()) {
      callback(null);
      return () => {};
    }
    const res = await init();
    if (!res.ok) {
      if (typeof onInitError === 'function') {
        onInitError(res);
      }
      return () => {};
    }
    return sdk.authMod.onAuthStateChanged(auth, callback);
  }

  const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  let lastVerificationSentAt = 0;

  async function register(email, password) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !EMAIL_REGEX.test(cleanEmail)) {
      const err = new Error('Format email tidak valid.');
      err.code = 'auth/invalid-email';
      throw err;
    }
    if (!password || String(password).length < 6) {
      const err = new Error('Kata sandi minimal 6 karakter.');
      err.code = 'auth/weak-password';
      throw err;
    }
    const { authMod } = await requireReady();
    const cred = await authMod.createUserWithEmailAndPassword(auth, cleanEmail, password);
    if (cred?.user && typeof authMod.sendEmailVerification === 'function') {
      try {
        await authMod.sendEmailVerification(cred.user);
        lastVerificationSentAt = Date.now();
      } catch (_) {
        // Tetap lanjutkan; user bisa klik Kirim Ulang Verifikasi di UI
      }
    }
    return cred.user;
  }

  async function resendVerification() {
    const { authMod } = await requireReady();
    const user = auth?.currentUser;
    if (!user) {
      const err = new Error('Tidak ada sesi akun aktif.');
      err.code = 'auth/user-not-found';
      throw err;
    }
    const now = Date.now();
    const waitSec = Math.ceil((45000 - (now - lastVerificationSentAt)) / 1000);
    if (lastVerificationSentAt > 0 && waitSec > 0) {
      const err = new Error('Tunggu sebentar sebelum kirim ulang.');
      err.code = 'auth/cooldown';
      err.userMessage = `Tunggu ${waitSec} detik lagi sebelum mengirim ulang email verifikasi.`;
      throw err;
    }
    if (typeof authMod.sendEmailVerification === 'function') {
      await authMod.sendEmailVerification(user);
      lastVerificationSentAt = Date.now();
    }
    return true;
  }

  async function reloadUser() {
    const { authMod } = await requireReady();
    const user = auth?.currentUser;
    if (!user) return null;
    if (typeof authMod.reload === 'function') {
      await authMod.reload(user);
    } else if (typeof user.reload === 'function') {
      await user.reload();
    }
    return auth.currentUser;
  }

  async function login(email, password) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) {
      const err = new Error('Email wajib diisi.');
      err.code = 'auth/invalid-email';
      throw err;
    }
    if (!password) {
      const err = new Error('Kata sandi wajib diisi.');
      err.code = 'auth/missing-password';
      throw err;
    }
    const { authMod } = await requireReady();
    const cred = await authMod.signInWithEmailAndPassword(auth, cleanEmail, password);
    return cred.user;
  }

  async function logout() {
    if (!auth || !sdk) return;
    await sdk.authMod.signOut(auth);
  }

  async function resetPassword(email) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) {
      const err = new Error('Email wajib diisi.');
      err.code = 'auth/invalid-email';
      throw err;
    }
    const { authMod } = await requireReady();
    await authMod.sendPasswordResetEmail(auth, cleanEmail);
  }

  async function fetchUserProgress(uid) {
    if (!uid) return null;
    const { fsMod } = await requireReady();
    const ref = fsMod.doc(db, 'users', uid);
    const snap = await fsMod.getDoc(ref);
    if (!snap.exists()) return null;
    return snap.data();
  }

  async function saveUserProgress(uid, email, state, saveOpts = {}) {
    if (!uid) throw new Error('UID pengguna tidak ditemukan.');
    const { fsMod } = await requireReady();
    const clean = sanitizeUserState(state, 'dark');
    const ref = fsMod.doc(db, 'users', uid);
    const nowTs = fsMod.serverTimestamp();
    const forceCreate = Boolean(saveOpts.forceCreate);

    const basePayload = {
      email: String(email || '').trim().slice(0, 254),
      masteredIds: clean.masteredIds,
      masteredStaseMap: clean.masteredStaseMap,
      wrongIds: clean.wrongIds,
      savedIds: clean.savedIds,
      streak: {
        count: clean.streak.count,
        lastDate: clean.streak.lastDate
      },
      xp: Math.max(0, Math.floor(Number(state?.xp) || 0)),
      dailyStats: {
        date: String(state?.dailyStats?.date || ''),
        answered: Math.max(0, Math.floor(Number(state?.dailyStats?.answered) || 0)),
        correct: Math.max(0, Math.floor(Number(state?.dailyStats?.correct) || 0))
      },
      theme: clean.theme,
      updatedAt: nowTs
    };

    if (forceCreate || typeof fsMod.updateDoc !== 'function') {
      await fsMod.setDoc(ref, {
        uid,
        ...basePayload,
        createdAt: saveOpts.existingCreatedAt || nowTs
      });
      return true;
    }

    try {
      await fsMod.updateDoc(ref, basePayload);
      return true;
    } catch (err) {
      if (String(err?.code || '').includes('not-found')) {
        await fsMod.setDoc(ref, {
          uid,
          ...basePayload,
          createdAt: saveOpts.existingCreatedAt || nowTs
        });
        return true;
      }
      throw err;
    }
  }

  async function saveDailyLeaderboardEntry(uid, entry) {
    if (!uid || !entry?.date) return false;
    const { fsMod } = await requireReady();
    const docId = `${entry.date}__${uid}`;
    const ref = fsMod.doc(db, 'leaderboard_daily', docId);
    const answered = Math.max(0, Math.floor(Number(entry.answered) || 0));
    const correct = Math.min(answered, Math.max(0, Math.floor(Number(entry.correct) || 0)));
    const accuracy = answered > 0 ? Math.round((correct / answered) * 100) : 0;
    await fsMod.setDoc(ref, {
      uid,
      date: String(entry.date).slice(0, 10),
      displayName: String(entry.displayName || 'Dokter Muda').trim().slice(0, 40),
      answered,
      correct,
      accuracy,
      xp: Math.max(0, Math.floor(Number(entry.xp) || 0)),
      level: Math.max(1, Math.floor(Number(entry.level) || 1)),
      rankName: String(entry.rankName || 'Koas Baru').slice(0, 32),
      rankIcon: String(entry.rankIcon || '🩺').slice(0, 8),
      updatedAt: fsMod.serverTimestamp()
    }, { merge: true });
    return true;
  }

  async function fetchDailyLeaderboard(dateStr, maxCount = 20) {
    const { fsMod } = await requireReady();
    const colRef = fsMod.collection(db, 'leaderboard_daily');
    const q = fsMod.query(colRef, fsMod.where('date', '==', String(dateStr).slice(0, 10)));
    const snap = await fsMod.getDocs(q);
    const rows = [];
    snap.forEach((docSnap) => {
      const d = docSnap.data() || {};
      if ((Number(d.answered) || 0) > 0) {
        rows.push({
          uid: d.uid || '',
          displayName: d.displayName || 'Dokter Muda',
          answered: Number(d.answered) || 0,
          correct: Number(d.correct) || 0,
          accuracy: Number(d.accuracy) || 0,
          xp: Number(d.xp) || 0,
          level: Number(d.level) || 1,
          rankName: d.rankName || 'Koas Baru',
          rankIcon: d.rankIcon || '🩺'
        });
      }
    });
    rows.sort((a, b) => (b.answered - a.answered) || (b.accuracy - a.accuracy) || (b.xp - a.xp));
    return rows.slice(0, maxCount);
  }

  async function updateDisplayName(newName) {
    const clean = String(newName || '').trim().slice(0, 40);
    if (!clean) {
      const err = new Error('Nama profil tidak boleh kosong.');
      err.userMessage = 'Nama profil tidak boleh kosong.';
      throw err;
    }
    const { authMod } = await requireReady();
    const user = auth?.currentUser;
    if (!user) throw new Error('Tidak ada akun yang sedang login.');
    if (typeof authMod.updateProfile === 'function') {
      await authMod.updateProfile(user, { displayName: clean });
    }
    return clean;
  }

  async function changePassword(newPassword) {
    const pwd = String(newPassword || '');
    if (pwd.length < 6) {
      const err = new Error('Password minimal 6 karakter.');
      err.userMessage = 'Password baru minimal 6 karakter.';
      throw err;
    }
    const { authMod } = await requireReady();
    const user = auth?.currentUser;
    if (!user) throw new Error('Tidak ada akun yang sedang login.');
    if (typeof authMod.updatePassword === 'function') {
      await authMod.updatePassword(user, pwd);
    }
  }

  return {
    isConfigured,
    isReady,
    init,
    onAuthChange,
    register,
    login,
    logout,
    resetPassword,
    resendVerification,
    reloadUser,
    updateDisplayName,
    changePassword,
    fetchUserProgress,
    saveUserProgress,
    saveDailyLeaderboardEntry,
    fetchDailyLeaderboard
  };
}
