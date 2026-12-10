/**
 * IndexedDB Local Storage Manager for SuperCall Meeting Recordings.
 * Stores recorded WebM video blobs locally in the user's browser,
 * allowing instant playback, offline storage, and downloads without paid cloud storage.
 */

export interface SavedRecording {
  id: string;
  roomCode: string;
  title: string;
  blob: Blob;
  durationSeconds: number;
  recordedAt: string; // ISO String
  sizeBytes: number;
  /** Id of the user who recorded it (absent on recordings saved by older versions). */
  ownerId?: string;
}

const DB_NAME = "SuperCallRecordingsDB";
const STORE_NAME = "recordings";
const DB_VERSION = 1;

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === "undefined" || !window.indexedDB) {
      return reject(new Error("IndexedDB is not supported in this browser"));
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
        store.createIndex("recordedAt", "recordedAt", { unique: false });
        store.createIndex("roomCode", "roomCode", { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Failed to open IndexedDB"));
  });
}

/**
 * Runs one IndexedDB transaction and settles only when it COMMITS (tx.oncomplete), so an
 * aborted write (e.g. storage quota exceeded) is reported as a failure instead of a success.
 * The connection is always closed afterwards.
 */
async function runTransaction<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest | void,
  pick: (request: IDBRequest | void) => T
): Promise<T> {
  const db = await openDB();
  return new Promise<T>((resolve, reject) => {
    let request: IDBRequest | void;
    try {
      const tx = db.transaction(STORE_NAME, mode);
      request = work(tx.objectStore(STORE_NAME));
      tx.oncomplete = () => {
        db.close();
        resolve(pick(request));
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error || new Error("IndexedDB transaction failed"));
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error || new Error("IndexedDB transaction was aborted (storage may be full)"));
      };
    } catch (err) {
      db.close();
      reject(err);
    }
  });
}

/**
 * Saves a new meeting recording blob into IndexedDB.
 * `ownerId` ties it to the signed-in user so another account on the same browser can't see it.
 */
export async function saveRecording(
  data: Omit<SavedRecording, "id">
): Promise<SavedRecording> {
  const suffix = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().slice(0, 8)
    : Date.now().toString(36);
  const item: SavedRecording = {
    ...data,
    id: `rec_${Date.now()}_${suffix}`,
  };
  return runTransaction("readwrite", (store) => store.add(item), () => item);
}

/**
 * Retrieves this user's saved recordings, newest first. Recordings saved before ownership
 * was tracked (no ownerId) are still shown so existing data isn't lost.
 */
export async function getAllRecordings(ownerId?: string): Promise<SavedRecording[]> {
  const items = await runTransaction(
    "readonly",
    (store) => store.getAll(),
    (request) => ((request as IDBRequest<SavedRecording[]>)?.result || []) as SavedRecording[]
  );
  return items
    .filter((item) => !item.ownerId || item.ownerId === ownerId)
    .sort((a, b) => new Date(b.recordedAt).getTime() - new Date(a.recordedAt).getTime());
}

/**
 * Retrieves a single recording by its ID.
 */
export async function getRecordingById(id: string): Promise<SavedRecording | null> {
  return runTransaction(
    "readonly",
    (store) => store.get(id),
    (request) => ((request as IDBRequest<SavedRecording | undefined>)?.result ?? null) as SavedRecording | null
  );
}

/**
 * Deletes a recorded meeting from IndexedDB.
 */
export async function deleteRecording(id: string): Promise<void> {
  await runTransaction("readwrite", (store) => store.delete(id), () => undefined);
}

/**
 * Helper to format file size in B, KB, MB, GB.
 */
export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${Number.parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

/**
 * Helper to format seconds into MM:SS or HH:MM:SS.
 */
export function formatDuration(seconds: number): string {
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, "0")}:${secs
      .toString()
      .padStart(2, "0")}`;
  }
  return `${mins.toString().padStart(2, "0")}:${secs
    .toString()
    .padStart(2, "0")}`;
}
