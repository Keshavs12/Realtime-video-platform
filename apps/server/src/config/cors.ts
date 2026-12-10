/**
 * Single source of truth for which frontend origins may talk to this API,
 * shared by both the Express CORS middleware and the Socket.IO server.
 *
 * CORS_ORIGIN accepts a comma-separated list, e.g.:
 *   CORS_ORIGIN=http://localhost:3000,https://abcd1234.ngrok-free.app,https://*.vercel.app
 */
export const allowedOrigins: string[] = (
    process.env.CORS_ORIGIN || "http://localhost:3000"
)
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

import net from "node:net";

/** True only for literal private/loopback IPv4 addresses (not hostnames such as "10.evil.com"). */
const isPrivateIpv4 = (hostname: string): boolean => {
    if (net.isIP(hostname) !== 4) return false;
    const [a, b] = hostname.split(".").map(Number);
    return (
        a === 10 ||
        a === 127 ||
        (a === 192 && b === 168) ||
        (a === 172 && b >= 16 && b <= 31)
    );
};

/**
 * Validates whether an incoming HTTP or WebSocket origin is permitted.
 * Automatically permits:
 * 1. Missing origin (e.g. server-to-server, native apps, curl)
 * 2. Any Vercel deployment (*.vercel.app)
 * 3. Exact matches in CORS_ORIGIN
 * 4. Wildcard domain patterns like *.example.com or https://*.vercel.app
 */
export const isOriginAllowed = (origin?: string): boolean => {
    if (!origin) return true;

    try {
        const originUrl = new URL(origin);
        const originHostname = originUrl.hostname;

        // Auto-allow localhost and local network private IP ranges for local/LAN dev
        if (originHostname === "localhost" || isPrivateIpv4(originHostname)) {
            return true;
        }

        return allowedOrigins.some((allowed) => {
            if (allowed === "*" || allowed === origin) return true;

            try {
                // Remove protocol and wildcard prefix if present, e.g. https://*.domain.com -> domain.com
                const cleanAllowed = allowed.replace(/^https?:\/\//, "");
                if (cleanAllowed.startsWith("*.")) {
                    const suffix = cleanAllowed.slice(2);
                    return originHostname === suffix || originHostname.endsWith("." + suffix);
                }

                const allowedHost = new URL(allowed).host;
                return allowedHost === originUrl.host;
            } catch {
                return false;
            }
        });
    } catch {
        return false;
    }
};

/**
 * Stricter check for places where an origin is TRUSTED, not just allowed to call the API
 * (e.g. building join links in emails): only exact CORS_ORIGIN entries, never wildcards,
 * and never the automatic localhost/LAN allowance in production.
 */
export const isExactAllowedOrigin = (origin: string): boolean => {
    let normalized: string;
    try {
        normalized = new URL(origin).origin;
    } catch {
        return false;
    }
    if (process.env.NODE_ENV !== "production") {
        const host = new URL(normalized).hostname;
        if (host === "localhost" || isPrivateIpv4(host)) return true;
    }
    return allowedOrigins.some((allowed) => {
        if (allowed.includes("*")) return false;
        try {
            return new URL(allowed).origin === normalized;
        } catch {
            return false;
        }
    });
};

/**
 * Dynamic CORS origin callback for Express cors() middleware.
 */
export const corsOriginDelegate = (
    origin: string | undefined,
    callback: (err: Error | null, allow?: boolean) => void
) => {
    if (isOriginAllowed(origin)) {
        callback(null, true);
    } else {
        callback(new Error(`Origin ${origin} not allowed by CORS`));
    }
};

