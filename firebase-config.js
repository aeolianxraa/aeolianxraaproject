/**
 * Konfigurasi klien Firebase untuk UKNPDPD Prep.
 *
 * Cara mengisi:
 * 1. Ikuti panduan di FIREBASE_SETUP.md.
 * 2. Ganti seluruh nilai placeholder di bawah dengan konfigurasi Web App dari Firebase Console.
 *
 * Selama nilai di bawah masih berupa placeholder, aplikasi tetap berjalan normal dalam Mode Tamu
 * tanpa memuat SDK Firebase dan tanpa error di browser.
 */
export const firebaseConfig = {
  apiKey: 'YOUR_API_KEY',
  authDomain: 'YOUR_PROJECT_ID.firebaseapp.com',
  projectId: 'YOUR_PROJECT_ID',
  storageBucket: 'YOUR_PROJECT_ID.firebasestorage.app',
  messagingSenderId: 'YOUR_MESSAGING_SENDER_ID',
  appId: 'YOUR_APP_ID'
};

const PLACEHOLDER_RE = /^(YOUR_|REPLACE_|PASTE_|TODO|<|xxx)/i;
const PLACEHOLDER_SUBSTR_RE = /(your[_-]?project|placeholder|example\.com)/i;

function isRealConfigValue(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (PLACEHOLDER_RE.test(trimmed)) return false;
  if (PLACEHOLDER_SUBSTR_RE.test(trimmed)) return false;
  return true;
}

/**
 * Mengembalikan true hanya jika konfigurasi Firebase wajib sudah terisi dengan nilai asli.
 * @param {Record<string, unknown>} [config]
 * @returns {boolean}
 */
export function isFirebaseConfigured(config = firebaseConfig) {
  if (!config || typeof config !== 'object') return false;
  const requiredKeys = ['apiKey', 'authDomain', 'projectId', 'appId'];
  for (const key of requiredKeys) {
    if (!isRealConfigValue(config[key])) return false;
  }
  if (!String(config.authDomain).includes('.')) return false;
  return true;
}
