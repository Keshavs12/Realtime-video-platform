import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";

// Production backend API URL
export const DEFAULT_API_URL = "https://realtime-video-platform.onrender.com/api/v1";
export const DEFAULT_SOCKET_URL = "https://realtime-video-platform.onrender.com";

const STORAGE_KEYS = {
  ACCESS_TOKEN: "@supercall_access_token",
  REFRESH_TOKEN: "@supercall_refresh_token",
  USER_DATA: "@supercall_user_data",
  SERVER_URL: "@supercall_server_url",
};

// ─── Secure token storage ──────────────────────────────────────────────────────
// Access/refresh tokens live in the OS keystore (Android Keystore / iOS Keychain) via
// expo-secure-store instead of plain AsyncStorage, which is readable on rooted devices
// and included in backups. SecureStore keys may only contain [A-Za-z0-9._-], so the
// legacy "@supercall_*" AsyncStorage keys are migrated on first read.
const SECURE_KEYS: Record<string, string> = {
  [STORAGE_KEYS.ACCESS_TOKEN]: "supercall_access_token",
  [STORAGE_KEYS.REFRESH_TOKEN]: "supercall_refresh_token",
};

let secureStoreAvailable: Promise<boolean> | null = null;
const isSecureStoreAvailable = (): Promise<boolean> => {
  if (!secureStoreAvailable) {
    secureStoreAvailable = SecureStore.isAvailableAsync().catch(() => false);
  }
  return secureStoreAvailable;
};

const secureTokenStorage = {
  getItem: async (legacyKey: string): Promise<string | null> => {
    const secureKey = SECURE_KEYS[legacyKey];
    if (!(await isSecureStoreAvailable())) return safeStorage.getItem(legacyKey);
    try {
      const value = await SecureStore.getItemAsync(secureKey);
      if (value !== null) return value;
      // One-time migration from the old AsyncStorage location.
      const legacy = await safeStorage.getItem(legacyKey);
      if (legacy !== null) {
        await SecureStore.setItemAsync(secureKey, legacy);
        await safeStorage.removeItem(legacyKey);
      }
      return legacy;
    } catch {
      return safeStorage.getItem(legacyKey);
    }
  },
  setItem: async (legacyKey: string, value: string): Promise<void> => {
    if (!(await isSecureStoreAvailable())) return safeStorage.setItem(legacyKey, value);
    try {
      await SecureStore.setItemAsync(SECURE_KEYS[legacyKey], value);
      await safeStorage.removeItem(legacyKey); // never leave a plaintext copy behind
    } catch {
      await safeStorage.setItem(legacyKey, value);
    }
  },
  removeItem: async (legacyKey: string): Promise<void> => {
    await safeStorage.removeItem(legacyKey);
    if (!(await isSecureStoreAvailable())) return;
    try {
      await SecureStore.deleteItemAsync(SECURE_KEYS[legacyKey]);
    } catch {
      // ignore
    }
  },
};

// Resilient storage: in-memory cache fallback to prevent crashes if native AsyncStorage is unavailable
const memoryStorage: Record<string, string> = {};

export const safeStorage = {
  getItem: async (key: string): Promise<string | null> => {
    try {
      if (AsyncStorage && typeof AsyncStorage.getItem === "function") {
        const val = await AsyncStorage.getItem(key);
        if (val !== null) return val;
      }
    } catch {
      // Ignore native module error and fallback to memory
    }
    return memoryStorage[key] ?? null;
  },
  setItem: async (key: string, value: string): Promise<void> => {
    memoryStorage[key] = value;
    try {
      if (AsyncStorage && typeof AsyncStorage.setItem === "function") {
        await AsyncStorage.setItem(key, value);
      }
    } catch {
      // Ignore native module error and keep in memory
    }
  },
  removeItem: async (key: string): Promise<void> => {
    delete memoryStorage[key];
    try {
      if (AsyncStorage && typeof AsyncStorage.removeItem === "function") {
        await AsyncStorage.removeItem(key);
      }
    } catch {
      // Ignore native module error
    }
  },
};

export const getStoredServerUrl = async (): Promise<string> => {
  try {
    const url = await safeStorage.getItem(STORAGE_KEYS.SERVER_URL);
    // Only the retired deployment is ignored. LAN/local servers chosen in Settings are honoured
    // (they used to be silently replaced with the cloud URL).
    if (!url || url.includes("401y.onrender.com")) {
      return DEFAULT_API_URL;
    }
    return url;
  } catch {
    return DEFAULT_API_URL;
  }
};

export const setStoredServerUrl = async (url: string): Promise<void> => {
  const sanitized = url.trim().replace(/\/+$/, "");
  await safeStorage.setItem(STORAGE_KEYS.SERVER_URL, sanitized);
};

export const getSocketBaseUrl = async (): Promise<string> => {
  const apiUrl = await getStoredServerUrl();
  // Strip /api/v1 to get socket root
  return apiUrl.replace(/\/api\/v1\/?$/, "");
};

export const getStoredToken = async (): Promise<string | null> => {
  try {
    return await secureTokenStorage.getItem(STORAGE_KEYS.ACCESS_TOKEN);
  } catch {
    return null;
  }
};

export const getStoredRefreshToken = async (): Promise<string | null> => {
  try {
    return await secureTokenStorage.getItem(STORAGE_KEYS.REFRESH_TOKEN);
  } catch {
    return null;
  }
};

export const saveAuthTokens = async (accessToken: string, refreshToken: string): Promise<void> => {
  await secureTokenStorage.setItem(STORAGE_KEYS.ACCESS_TOKEN, accessToken);
  await secureTokenStorage.setItem(STORAGE_KEYS.REFRESH_TOKEN, refreshToken);
};

export const clearAuthTokens = async (): Promise<void> => {
  await secureTokenStorage.removeItem(STORAGE_KEYS.ACCESS_TOKEN);
  await secureTokenStorage.removeItem(STORAGE_KEYS.REFRESH_TOKEN);
  await safeStorage.removeItem(STORAGE_KEYS.USER_DATA);
};

// Typed lightweight Fetch wrapper supporting auto-token injection and baseURL
export const apiClient = async <T = any>(
  endpoint: string,
  options: RequestInit = {}
): Promise<{ success: boolean; data: T; message?: string }> => {
  const baseUrl = await getStoredServerUrl();
  const token = await getStoredToken();

  const url = endpoint.startsWith("http") ? endpoint : `${baseUrl}${endpoint.startsWith("/") ? "" : "/"}${endpoint}`;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-Requested-With": "XMLHttpRequest",
    ...(options.headers as Record<string, string>),
  };

  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  const response = await fetch(url, {
    ...options,
    headers,
  });

  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { message: text };
  }

  if (!response.ok) {
    // If 401 Unauthorized, attempt refresh
    if (response.status === 401) {
      const refreshed = await attemptTokenRefresh();
      if (refreshed) {
        // Retry request with new token
        const newToken = await getStoredToken();
        headers["Authorization"] = `Bearer ${newToken}`;
        const retryRes = await fetch(url, { ...options, headers });
        const retryText = await retryRes.text();
        let retryJson: any = {};
        try {
          retryJson = retryText ? JSON.parse(retryText) : {};
        } catch {
          retryJson = { message: retryText };
        }
        if (!retryRes.ok) {
          const retryErr = new Error(retryJson?.message || `Request failed with status ${retryRes.status}`) as any;
          retryErr.status = retryRes.status;
          retryErr.data = retryJson;
          throw retryErr;
        }
        return retryJson;
      }
    }
    const errorMsg = json?.message || `Request failed with status ${response.status}`;
    const err = new Error(errorMsg) as any;
    err.status = response.status;
    err.data = json;
    throw err;
  }

  return json;
};

// Single-flight: concurrent 401s share ONE refresh. The server rotates the refresh token on
// every use, so parallel refreshes with the same token would make all but one fail.
let refreshInFlight: Promise<boolean> | null = null;

const attemptTokenRefresh = (): Promise<boolean> => {
  if (!refreshInFlight) {
    refreshInFlight = doTokenRefresh().finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
};

/**
 * Makes sure the stored access token is usable (refreshing it if expired) before code that
 * reads it directly, such as the Socket.IO handshake. Errors are swallowed on purpose.
 */
export const ensureFreshAccessToken = async (): Promise<string | null> => {
  try {
    await apiClient("/auth/me");
  } catch {
    // Offline or logged out: fall through with whatever token is stored.
  }
  return getStoredToken();
};

const doTokenRefresh = async (): Promise<boolean> => {
  try {
    const refreshToken = await getStoredRefreshToken();
    if (!refreshToken) return false;

    const baseUrl = await getStoredServerUrl();
    const res = await fetch(`${baseUrl}/auth/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ refreshToken }),
    });

    if (res.ok) {
      const data = await res.json();
      const newAccessToken = data?.data?.accessToken;
      const newRefreshToken = data?.data?.refreshToken;
      if (newAccessToken) {
        await secureTokenStorage.setItem(STORAGE_KEYS.ACCESS_TOKEN, newAccessToken);
        if (newRefreshToken) {
          await secureTokenStorage.setItem(STORAGE_KEYS.REFRESH_TOKEN, newRefreshToken);
        }
        return true;
      }
    }
    // Only a definitive rejection ends the session; a 5xx/cold start must not log the user out.
    if (res.status === 401 || res.status === 403) {
      await clearAuthTokens();
    }
    return false;
  } catch {
    // Network error: keep tokens so a later retry can succeed.
    return false;
  }
};
