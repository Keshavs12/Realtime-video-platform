import axios from 'axios';

const getBaseUrl = () => {
    let url = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000/api/v1';
    if (typeof window !== "undefined") {
        const hostname = window.location.hostname;
        const isSecure = window.location.protocol === "https:";
        if (hostname !== "localhost" && hostname !== "127.0.0.1") {
            if (url.includes("localhost") || url.includes("127.0.0.1")) {
                if (isSecure) {
                    url = `${window.location.origin}/api/v1`;
                } else if (/^[\d.]+$/.test(hostname)) {
                    url = url.replace("localhost", hostname).replace("127.0.0.1", hostname);
                }
            }
        }
    }
    return url;
};

/**
 * Gets a new access token. The refresh token travels ONLY as the httpOnly cookie.
 *
 * Migration: older versions kept the refresh token in localStorage. If one is still there it
 * is sent once in the body (which also makes the server set the cookie) and then deleted.
 */
export const refreshAccessToken = async () => {
    let legacyRefreshToken: string | null = null;
    if (typeof window !== "undefined") {
        legacyRefreshToken = localStorage.getItem("refreshToken");
        localStorage.removeItem("refreshToken");
    }

    const response = await axios.post(
        `${getBaseUrl()}/auth/refresh`,
        legacyRefreshToken ? { refreshToken: legacyRefreshToken } : {},
        {
            withCredentials: true,
            headers: {
                "ngrok-skip-browser-warning": "true",
                "X-Requested-With": "XMLHttpRequest",
                "X-Auth-Mode": "cookie",
            },
        }
    );
    return response.data;
};