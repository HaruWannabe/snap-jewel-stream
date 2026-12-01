/**
 * "Send to shop PC" add-on.
 *
 * Purely additive: it never changes, moves or deletes saved photos. It reads the
 * existing `photos` / `blobs` stores and keeps its own bookkeeping in the existing
 * `settings` store under keys starting with `shoppc:`, so no database upgrade is needed.
 *
 * A photo is (re)sent whenever its filename or timestamp differs from what was last
 * delivered, so retakes and renames reach the PC automatically.
 */
import { getAllPhotos, getDB, getPhotoBlob, type PhotoMetadata } from './storage';

export const PAIRING_PREFIX = 'SJPC1';
const CONNECTION_KEY = 'shoppc:connection';
const SENT_PREFIX = 'shoppc:sent:';
const SENT_RANGE_END = 'shoppc:sent:\uffff';

class HttpError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
class PermanentSendError extends HttpError {}

/**
 * The PC is told which recent photos still exist on this phone, so a photo deleted
 * here (wrong category, bad shot) is moved out of the PC inbox too. Only photos taken
 * in this window are listed; the PC never touches older files.
 */
export const MANIFEST_WINDOW_MS = 72 * 3600 * 1000;
const MANIFEST_REFRESH_MS = 10 * 60 * 1000;

export interface ShopPcConnection {
  baseUrl: string;
  deviceKey: string;
  pcName: string;
  phoneName: string;
  /** Photos saved before this moment are only sent when the user asks for it. */
  sendFrom: number;
  paused: boolean;
}

export interface SentRecord {
  filename: string;
  timestamp: number;
  sentAt: number;
  savedAs?: string;
}

export interface ShopPcStatus {
  connected: boolean;
  paused: boolean;
  online: boolean;
  sending: boolean;
  waiting: number;
  sentToday: number;
  lastError: string | null;
  lastSentAt: number | null;
  /** Photos saved before pairing that are not sent yet (only sent after "Send older photos"). */
  olderNotSent: number;
  /** Photos the PC refused or that can't be read on this phone, with the reason. */
  skippedPhotos: { filename: string; reason: string }[];
}

export interface PairingInfo {
  baseUrl: string;
  deviceKey: string;
  pcName: string;
}

/** Pairing code format: SJPC1|<https base url>|<device key>|<pc name> */
export function parsePairingCode(raw: string): PairingInfo {
  const parts = raw.trim().split('|');
  if (parts.length < 3 || parts[0] !== PAIRING_PREFIX) {
    throw new Error('This is not a shop PC pairing code.');
  }
  const [, url, key, ...nameParts] = parts;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('The pairing code has an invalid PC address.');
  }
  if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost') {
    throw new Error('The PC address must start with https:// (set up Tailscale on the PC).');
  }
  if (!/^[A-Za-z0-9_-]{16,}$/.test(key)) throw new Error('The pairing code has an invalid key.');
  return {
    baseUrl: parsed.toString().replace(/\/$/, ''),
    deviceKey: key,
    pcName: nameParts.join('|').trim() || 'Shop PC',
  };
}

/** True when this saved photo still needs to reach the PC. */
export function needsSending(photo: Pick<PhotoMetadata, 'filename' | 'timestamp'>, sent: SentRecord | undefined, sendFrom: number): boolean {
  if (sent) return sent.filename !== photo.filename || sent.timestamp !== photo.timestamp;
  if (sendFrom <= 0) return true;
  return typeof photo.timestamp === 'number' && photo.timestamp >= sendFrom;
}

export async function getShopPcConnection(): Promise<ShopPcConnection | null> {
  const db = await getDB();
  const value = (await db.get('settings', CONNECTION_KEY)) as ShopPcConnection | undefined;
  if (!value || typeof value !== 'object' || !value.baseUrl || !value.deviceKey) return null;
  return value;
}

async function saveConnection(value: ShopPcConnection | null) {
  const db = await getDB();
  if (value) await db.put('settings', value, CONNECTION_KEY);
  else await db.delete('settings', CONNECTION_KEY);
  wake();
}

async function getSentRecords(): Promise<Map<string, SentRecord>> {
  const db = await getDB();
  const range = IDBKeyRange.bound(SENT_PREFIX, SENT_RANGE_END);
  const [keys, values] = await Promise.all([
    db.getAllKeys('settings', range),
    db.getAll('settings', range),
  ]);
  const map = new Map<string, SentRecord>();
  keys.forEach((key, i) => map.set(String(key).slice(SENT_PREFIX.length), values[i] as SentRecord));
  return map;
}

async function request(conn: Pick<ShopPcConnection, 'baseUrl' | 'deviceKey'>, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('x-api-key', conn.deviceKey);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);
  try {
    const res = await fetch(`${conn.baseUrl}${path}`, { ...init, headers, signal: controller.signal });
    const payload = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = payload && typeof payload.error === 'string' ? payload.error : `PC replied ${res.status}`;
      // 400/413/422: this one photo was rejected; 401/403/5xx: affects everything, keep retrying.
      if (res.status === 400 || res.status === 413 || res.status === 422) throw new PermanentSendError(msg, res.status);
      throw new HttpError(msg, res.status);
    }
    return payload;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('The shop PC did not answer in time.');
    if (error instanceof TypeError) throw new Error('Cannot reach the shop PC. Check Wi-Fi/Tailscale and that the receiver is running.');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

/** Pairs this phone with the PC: checks the code works, then saves it. */
export async function pairWithShopPc(code: string, phoneName: string, sendExisting: boolean): Promise<ShopPcConnection> {
  const info = parsePairingCode(code);
  const name = phoneName.trim() || 'Phone';
  const reply = await request(info, '/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phoneName: name }),
  });
  const conn: ShopPcConnection = {
    ...info,
    pcName: typeof reply?.pcName === 'string' ? reply.pcName : info.pcName,
    phoneName: name,
    sendFrom: sendExisting ? 0 : Date.now(),
    paused: false,
  };
  await saveConnection(conn);
  return conn;
}

export async function disconnectShopPc(): Promise<void> {
  await saveConnection(null);
}

export async function setShopPcPaused(paused: boolean): Promise<void> {
  const conn = await getShopPcConnection();
  if (conn) await saveConnection({ ...conn, paused });
}

/** Queues every photo already on the phone that the PC hasn't received yet. */
export async function sendExistingPhotos(): Promise<void> {
  const conn = await getShopPcConnection();
  if (conn) await saveConnection({ ...conn, sendFrom: 0 });
}

/**
 * Sends the given photos to the PC again, even if they were sent before or were
 * taken before pairing. Returns how many were queued.
 */
export async function resendToShopPc(photoIds: string[]): Promise<number> {
  const conn = await getShopPcConnection();
  if (!conn) throw new Error('This phone is not connected to a shop PC. Pair it in Settings first.');
  const db = await getDB();
  const tx = db.transaction('settings', 'readwrite');
  // A record that can never match a real photo forces exactly one more send.
  const forced: SentRecord = { filename: '', timestamp: -1, sentAt: 0 };
  for (const id of photoIds) {
    skipped.delete(id);
    void tx.store.put(forced, SENT_PREFIX + id);
  }
  await tx.done;
  setStatus({ skippedPhotos: skippedList(), lastError: null });
  wake();
  return photoIds.length;
}

export async function testShopPc(): Promise<string> {
  const conn = await getShopPcConnection();
  if (!conn) throw new Error('Not paired with a shop PC.');
  const reply = await request(conn, '/api/ping');
  return typeof reply?.pcName === 'string' ? reply.pcName : conn.pcName;
}

// ---------- background sender ----------

let status: ShopPcStatus = {
  connected: false, paused: false, online: true, sending: false,
  waiting: 0, sentToday: 0, lastError: null, lastSentAt: null,
  olderNotSent: 0, skippedPhotos: [],
};
const listeners = new Set<(s: ShopPcStatus) => void>();
let running = false;
let rerun = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let failures = 0;
/** Photos that can't be sent this session (missing image, rejected name). They don't block the rest. */
const skipped = new Map<string, { key: string; filename: string; reason: string }>();

function skippedList() {
  return [...skipped.values()].map(({ filename, reason }) => ({ filename, reason }));
}

/** Gives skipped photos another try (e.g. after fixing the name on the phone or updating the PC receiver). */
export function retrySkippedPhotos() {
  skipped.clear();
  setStatus({ skippedPhotos: [], lastError: null });
  wake();
}


function setStatus(patch: Partial<ShopPcStatus>) {
  status = { ...status, ...patch };
  listeners.forEach((fn) => fn(status));
}

export function getShopPcStatus(): ShopPcStatus {
  return status;
}

export function subscribeShopPcStatus(fn: (s: ShopPcStatus) => void): () => void {
  listeners.add(fn);
  fn(status);
  return () => listeners.delete(fn);
}

export async function getSentPhotoIds(): Promise<Map<string, SentRecord>> {
  return getSentRecords();
}

function schedule(ms: number) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void cycle(), ms);
}

function wake() {
  failures = 0;
  schedule(300);
}

/** Which recent photos are still on this phone (see MANIFEST_WINDOW_MS). */
export function manifestFor(photos: Pick<PhotoMetadata, 'id' | 'timestamp'>[], now: number): { since: number; ids: string[] } {
  const since = now - MANIFEST_WINDOW_MS;
  const ids = photos.filter((p) => typeof p.timestamp === 'number' && p.timestamp >= since).map((p) => p.id).sort();
  return { since, ids };
}

let lastManifest = '';
let lastManifestAt = 0;
let manifestUnsupported = false;

/** Sent before uploads, so a delete-then-retake under the same name replaces cleanly on the PC. */
async function syncManifest(conn: ShopPcConnection, photos: PhotoMetadata[]): Promise<void> {
  if (manifestUnsupported) return;
  const manifest = manifestFor(photos, Date.now());
  const key = `${conn.deviceKey}|${manifest.ids.join(',')}`;
  if (key === lastManifest && Date.now() - lastManifestAt < MANIFEST_REFRESH_MS) return;
  try {
    await request(conn, '/api/manifest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(manifest),
    });
    lastManifest = key;
    lastManifestAt = Date.now();
  } catch (error) {
    // an older receiver has no /api/manifest: photos still send, deletes just aren't mirrored
    if (error instanceof HttpError && (error.status === 404 || error instanceof PermanentSendError)) manifestUnsupported = true;
    else throw error;
  }
}

async function sha256Hex(blob: Blob): Promise<string | null> {
  try {
    if (!globalThis.crypto?.subtle) return null;
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

async function sendOne(conn: ShopPcConnection, photo: PhotoMetadata): Promise<SentRecord> {
  const blob = await getPhotoBlob(photo.id);
  if (!blob) throw new PermanentSendError(`Image for ${photo.filename} is missing on this phone.`, 0);
  // Size + checksum let the PC refuse a copy that arrived cut off (the half-grey photo)
  // instead of saving it; it answers 409 and this photo is simply sent again.
  const headers: Record<string, string> = {
    'Content-Type': 'image/jpeg',
    'x-photo-id': photo.id,
    'x-filename': encodeURIComponent(photo.filename),
    'x-taken-at': String(photo.timestamp),
    'x-phone-name': encodeURIComponent(conn.phoneName),
    'x-size': String(blob.size),
  };
  const sha = await sha256Hex(blob);
  if (sha) headers['x-sha256'] = sha;
  const reply = await request(conn, '/api/upload', { method: 'POST', headers, body: blob });
  return {
    filename: photo.filename,
    timestamp: photo.timestamp,
    sentAt: Date.now(),
    savedAs: typeof reply?.savedAs === 'string' ? reply.savedAs : undefined,
  };
}

async function cycle(): Promise<void> {
  if (running) { rerun = true; return; }
  running = true;
  let nextDelay = 5000;
  try {
    const conn = await getShopPcConnection();
    const online = typeof navigator === 'undefined' ? true : navigator.onLine;
    if (!conn) {
      setStatus({ connected: false, paused: false, waiting: 0, sending: false, online });
      nextDelay = 15000;
      return;
    }
    const [photos, sent] = await Promise.all([getAllPhotos(), getSentRecords()]);
    const pending = photos
      .filter((p) => needsSending(p, sent.get(p.id), conn.sendFrom))
      .filter((p) => skipped.get(p.id)?.key !== `${p.filename}@${p.timestamp}`)
      .sort((a, b) => a.timestamp - b.timestamp);
    const today = new Date().toDateString();
    const sentToday = [...sent.values()].filter((r) => new Date(r.sentAt).toDateString() === today).length;
    const olderNotSent = conn.sendFrom > 0
      ? photos.filter((p) => !sent.has(p.id) && !(p.timestamp >= conn.sendFrom)).length
      : 0;
    setStatus({ connected: true, paused: conn.paused, online, waiting: pending.length, sentToday, olderNotSent, skippedPhotos: skippedList() });
    if (conn.paused || !online) {
      nextDelay = 5000;
      return;
    }
    await syncManifest(conn, photos);
    if (pending.length === 0) {
      nextDelay = 4000;
      return;
    }

    setStatus({ sending: true });
    const db = await getDB();
    let delivered = 0;
    // Send a few per cycle, two at a time, then re-scan (picks up new captures quickly).
    const batch = pending.slice(0, 6);
    for (let i = 0; i < batch.length; i += 2) {
      const pair = batch.slice(i, i + 2);
      const results = await Promise.allSettled(pair.map((p) => sendOne(conn, p)));
      for (let j = 0; j < results.length; j++) {
        const r = results[j];
        if (r.status === 'fulfilled') {
          await db.put('settings', r.value, SENT_PREFIX + pair[j].id);
          delivered++;
        } else if (r.reason instanceof PermanentSendError) {
          skipped.set(pair[j].id, { key: `${pair[j].filename}@${pair[j].timestamp}`, filename: pair[j].filename, reason: r.reason.message });
          setStatus({ skippedPhotos: skippedList() });
        } else {
          throw r.reason;
        }
      }
      setStatus({ waiting: pending.length - Math.min(batch.length, i + pair.length), sentToday: sentToday + delivered, ...(delivered ? { lastSentAt: Date.now() } : {}) });
    }
    failures = 0;
    if (delivered === batch.length) setStatus({ lastError: null });
    window.dispatchEvent(new Event('shoppc:sent'));
    nextDelay = 200;
  } catch (error) {
    failures++;
    setStatus({ lastError: error instanceof Error ? error.message : 'Sending failed' });
    nextDelay = Math.min(2000 * 2 ** Math.min(failures - 1, 5), 60000);
  } finally {
    setStatus({ sending: false });
    running = false;
    if (rerun) { rerun = false; nextDelay = 200; }
    schedule(nextDelay);
  }
}

export function startShopPcSync(): () => void {
  const onWake = () => wake();
  window.addEventListener('online', onWake);
  window.addEventListener('taggingline:capture', onWake);
  window.addEventListener('shoppc:wake', onWake);
  document.addEventListener('visibilitychange', onWake);
  schedule(500);
  return () => {
    if (timer) clearTimeout(timer);
    window.removeEventListener('online', onWake);
    window.removeEventListener('taggingline:capture', onWake);
    window.removeEventListener('shoppc:wake', onWake);
    document.removeEventListener('visibilitychange', onWake);
  };
}

/** Call after saving a photo in manual mode so it is sent right away instead of on the next scan. */
export function nudgeShopPcSync() {
  window.dispatchEvent(new Event('shoppc:wake'));
}
