import "dotenv/config";
import http from "node:http";
import dns from "node:dns";
import app from "./app";
import { initSocketServer, closeRedisClients } from "./socket";
import { logger } from "./utils/logger";
import { prisma } from "./config/prisma";
import { checkDatabaseSchema, checkProductionConfig } from "./config/startupChecks";

// Prefer IPv4 for DNS resolution to avoid ENETUNREACH on cloud platforms (e.g. Render) without IPv6 routes
if (dns.setDefaultResultOrder) {
    dns.setDefaultResultOrder("ipv4first");
}

const PORT = process.env.PORT || 5000;

const server = http.createServer(app);

// Initialize Socket.IO server
const io = initSocketServer(server);

server.listen(PORT, async () => {
    logger.info(`Server running on http://localhost:${PORT}`);

    // Deployment guardrails: loud warnings for missed production steps
    checkProductionConfig();
    await checkDatabaseSchema();

    // Reconcile any open RoomParticipant records from prior crash/restart (BUG-007)
    try {
        // Single instance: every open row is an orphan of the previous run.
        // Multi-instance (Redis): other instances own live rows, so only close clearly stale ones.
        const staleBefore = new Date(Date.now() - 12 * 60 * 60 * 1000);
        const closedCount = await prisma.roomParticipant.updateMany({
            where: process.env.REDIS_URL ? { leftAt: null, joinedAt: { lt: staleBefore } } : { leftAt: null },
            data: { leftAt: new Date() },
        });
        if (closedCount.count > 0) {
            logger.info(`[Startup] Reconciled ${closedCount.count} orphaned room participant records.`);
        }
    } catch (err) {
        logger.warn({ err }, "[Startup] Warning: Could not reconcile orphaned participations.");
    }
});

// Graceful Shutdown Handlers for Zero-Downtime Deployments
const gracefulShutdown = async (signal: string) => {
    logger.info(`[Shutdown] Received ${signal}. Starting graceful shutdown...`);

    // 10-second safety fallback timeout to avoid hanging indefinitely
    const forceExitTimeout = setTimeout(() => {
        logger.error("[Shutdown] Timed out waiting for connections to close. Forcing exit.");
        process.exit(1);
    }, 10000);
    forceExitTimeout.unref();

    try {
        // 1. Close Socket.IO connections cleanly
        await new Promise<void>((resolve) => {
            void io.close(() => {
                logger.info("[Shutdown] Socket.IO server closed.");
                resolve();
            });
        });

        // 2. Stop accepting new HTTP requests (io.close() may already have closed it; ignore that error)
        //    and drop idle keep-alive sockets so they don't hold the process open until the force-exit.
        server.closeIdleConnections();
        await new Promise<void>((resolve) => {
            server.close(() => {
                logger.info("[Shutdown] HTTP server closed.");
                resolve();
            });
        });

        // 3. Drain and disconnect database connection pool
        await prisma.$disconnect();
        logger.info("[Shutdown] Prisma database connection pool closed.");

        // 4. Disconnect Redis pub/sub clients if active
        await closeRedisClients();
        logger.info("[Shutdown] Redis connections closed.");

        logger.info("[Shutdown] Graceful shutdown completed cleanly. Exiting.");
        process.exit(0);
    } catch (err) {
        logger.error({ err }, "[Shutdown] Error occurred during graceful shutdown");
        process.exit(1);
    }
};

process.on("SIGTERM", () => {
    void gracefulShutdown("SIGTERM").catch((err) => {
        logger.error({ err }, "[Shutdown] Error in SIGTERM handler");
        process.exit(1);
    });
});
process.on("SIGINT", () => {
    void gracefulShutdown("SIGINT").catch((err) => {
        logger.error({ err }, "[Shutdown] Error in SIGINT handler");
        process.exit(1);
    });
});
// Log async errors that escape a handler instead of letting Node crash the whole call server.
process.on("unhandledRejection", (reason) => {
    logger.error({ err: reason }, "[Process] Unhandled promise rejection");
});
