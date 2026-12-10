import { logger } from "../utils/logger";

/**
 * Builds the ICE server list (STUN + TURN) for WebRTC clients.
 *
 * TURN credentials used to be fetched by the web and mobile apps directly from Metered.ca
 * with an API key shipped in the client bundle, so anyone could extract it and spend the
 * account's relay quota. The key now lives only on the server (METERED_API_KEY).
 */
export interface IceServer {
    urls: string | string[];
    username?: string;
    credential?: string;
}

const STUN_SERVERS: IceServer[] = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" },
];

const CACHE_TTL_MS = 10 * 60 * 1000;
let cached: { servers: IceServer[]; expiresAt: number } | null = null;

const staticTurnServers = (): IceServer[] => {
    const url = process.env.TURN_URL;
    if (!url) return [];
    return [
        {
            urls: url.includes(",") ? url.split(",").map((u) => u.trim()) : url,
            username: process.env.TURN_USERNAME || undefined,
            credential: process.env.TURN_CREDENTIAL || undefined,
        },
    ];
};

export const getIceServers = async (): Promise<IceServer[]> => {
    if (cached && cached.expiresAt > Date.now()) return cached.servers;

    const servers: IceServer[] = [...STUN_SERVERS, ...staticTurnServers()];
    const domain = process.env.METERED_DOMAIN?.trim();
    const apiKey = process.env.METERED_API_KEY?.trim();

    if (domain && apiKey) {
        try {
            const res = await fetch(
                `https://${domain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(apiKey)}`,
                { signal: AbortSignal.timeout(3000) }
            );
            if (res.ok) {
                const turn = (await res.json()) as unknown;
                if (Array.isArray(turn)) servers.push(...(turn as IceServer[]));
            } else {
                logger.warn(`[TURN] Metered credentials request failed with status ${res.status}`);
            }
        } catch (err: any) {
            logger.warn(`[TURN] Could not fetch Metered credentials: ${err?.message || err}`);
        }
    }

    cached = { servers, expiresAt: Date.now() + CACHE_TTL_MS };
    return servers;
};
