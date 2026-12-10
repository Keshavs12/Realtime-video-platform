/**
 * Deployment guardrails, run once at startup.
 *
 * Several production steps happen outside the codebase (database migration, hosting env vars,
 * key rotation). These checks make a missed step loud and visible instead of silently breaking
 * login or calls for users.
 */
import { prisma } from "./prisma";
import { logger } from "../utils/logger";

export interface SchemaStatus {
    ok: boolean;
    missingTables: string[];
}

// Tables the current code cannot work without. "Session" is new in this release.
const REQUIRED_TABLES = ["User", "Room", "RoomParticipant", "ChatMessage", "EmailOtp", "ScheduledMeeting", "Session"];

let schemaStatus: SchemaStatus = { ok: true, missingTables: [] };

/** Last result of the schema check (used by /health). */
export const getSchemaStatus = (): SchemaStatus => schemaStatus;

/**
 * Verifies the database has every table this version needs. If the deploy skipped the
 * migration, /health reports 503 so the platform's health check rejects the release
 * (the previous version keeps serving) instead of every login failing with a 500.
 */
export const checkDatabaseSchema = async (): Promise<SchemaStatus> => {
    try {
        const rows = await prisma.$queryRaw<{ table_name: string }[]>`
            SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`;
        const present = new Set(rows.map((r) => r.table_name));
        const missingTables = REQUIRED_TABLES.filter((t) => !present.has(t));
        schemaStatus = { ok: missingTables.length === 0, missingTables };
        if (!schemaStatus.ok) {
            logger.error(
                `[Startup] Database schema is out of date. Missing table(s): ${missingTables.join(", ")}. ` +
                    `Run "npx prisma migrate deploy" (or "npx prisma db push") against this database (the health check recovers automatically once it has run).`
            );
        }
    } catch (err) {
        // Can't reach the DB right now; /health's own DB probe will report that separately.
        logger.warn({ err }, "[Startup] Could not verify database schema");
    }
    return schemaStatus;
};

/** Warns about production settings that would quietly degrade security or call quality. */
export const checkProductionConfig = (): string[] => {
    if (process.env.NODE_ENV !== "production") return [];
    const warnings: string[] = [];
    const env = process.env;

    if (!env.METERED_API_KEY && !env.TURN_URL) {
        warnings.push(
            "No TURN relay configured (METERED_DOMAIN/METERED_API_KEY or TURN_URL). Calls will use STUN only " +
                "and fail for users behind strict NATs/firewalls."
        );
    }
    const corsEntries = (env.CORS_ORIGIN || "").split(",").map((o) => o.trim());
    if (corsEntries.includes("*")) {
        warnings.push(
            'CORS_ORIGIN contains "*". Any website can call this API with credentials. Set it to your web app URL(s).'
        );
    }
    if (!env.FRONTEND_URL && !env.APP_URL) {
        warnings.push("FRONTEND_URL is not set. Invite emails fall back to a guessed join link.");
    }
    for (const name of ["JWT_SECRET", "JWT_REFRESH_SECRET"] as const) {
        const value = env[name] || "";
        if (value.length < 32 || /replace-me|change-me|secret-key/i.test(value)) {
            warnings.push(`${name} looks like a placeholder or is shorter than 32 characters. Use a long random value.`);
        }
    }
    if (!env.TRUST_PROXY_HOPS) {
        warnings.push(
            "TRUST_PROXY_HOPS is not set (defaulting to 1). If the web app proxies /api through Next.js/Vercel, " +
                "set it to 2 so rate limiting sees real client IPs."
        );
    }

    for (const w of warnings) logger.warn(`[Config] ${w}`);
    return warnings;
};
