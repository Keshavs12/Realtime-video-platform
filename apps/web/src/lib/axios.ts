import axios from "axios";
import { refreshAccessToken } from "@/services/token.service";

const api = axios.create({
  baseURL:
    process.env.NEXT_PUBLIC_API_URL ||
    "http://localhost:5000/api/v1",
  withCredentials: true,
  headers: {
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest",
    // Refresh token only as an httpOnly cookie: the server leaves it out of JSON bodies.
    "X-Auth-Mode": "cookie",
    // Bypasses ngrok's free-tier HTML "visit this site" interstitial so API
    // responses come back as JSON instead of an HTML page. Harmless when not
    // running behind ngrok.
    "ngrok-skip-browser-warning": "true",
  },
});

api.interceptors.request.use(
  (config) => {
    if (typeof window !== "undefined" && config.baseURL) {
      const hostname = window.location.hostname;
      const isSecure = window.location.protocol === "https:";
      if (hostname !== "localhost" && hostname !== "127.0.0.1") {
        if (config.baseURL.includes("localhost") || config.baseURL.includes("127.0.0.1")) {
          if (isSecure) {
            config.baseURL = `${window.location.origin}/api/v1`;
          } else if (/^[\d.]+$/.test(hostname)) {
            config.baseURL = config.baseURL
              .replace("localhost", hostname)
              .replace("127.0.0.1", hostname);
          }
        }
      }
    }

    const token = localStorage.getItem("accessToken");

    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }

    return config;
  },
  (error) => {
    throw error;
  }
);


let isRefreshing = false;
let failedQueue: Array<{
  resolve: (value?: unknown) => void;
  reject: (reason?: unknown) => void;
}> = [];

const processQueue = (error: unknown, token: string | null = null) => {
  failedQueue.forEach((prom) => {
    if (error) {
      prom.reject(error);
    } else {
      prom.resolve(token);
    }
  });
  failedQueue = [];
};

api.interceptors.response.use(
  (response) => response,

  async (error) => {
    const originalRequest = error.config;
    const url = originalRequest?.url || "";

    // Do NOT intercept auth endpoints (login, signup, refresh, send-otp, verify-otp)
    const isAuthEndpoint =
      url.includes("/auth/login") ||
      url.includes("/auth/signup") ||
      url.includes("/auth/refresh") ||
      url.includes("/auth/send-otp") ||
      url.includes("/auth/verify-otp");

    if (
      error.response?.status === 401 &&
      !originalRequest._retry &&
      !isAuthEndpoint
    ) {
      if (isRefreshing) {
        return new Promise((resolve, reject) => {
          failedQueue.push({ resolve, reject });
        })
          .then((token) => {
            originalRequest.headers.Authorization = `Bearer ${token}`;
            return api(originalRequest);
          })
          .catch((err) => {
            throw err;
          });
      }

      originalRequest._retry = true;
      isRefreshing = true;

      try {
        const data = await refreshAccessToken();

        const newAccessToken = data?.data?.accessToken;
        if (!newAccessToken) {
          throw new Error("Refresh response did not include an access token");
        }
        localStorage.setItem("accessToken", newAccessToken);

        processQueue(null, newAccessToken);

        originalRequest.headers.Authorization = `Bearer ${newAccessToken}`;
        return api(originalRequest);
      } catch (refreshError) {
        processQueue(refreshError, null);
        localStorage.removeItem("accessToken");
        localStorage.removeItem("refreshToken");

        // Never redirect away from video rooms - guests can join freely without account
        const isRoomPath = typeof window !== "undefined" && window.location.pathname.includes("/room/");
        if (typeof window !== "undefined" && window.location.pathname !== "/login" && !isRoomPath) {
          const currentPath = window.location.pathname + window.location.search;
          window.location.href = `/login?redirect=${encodeURIComponent(currentPath)}`;
        }

        throw refreshError;
      } finally {
        isRefreshing = false;
      }
    }

    throw error;
  }
);

export default api;