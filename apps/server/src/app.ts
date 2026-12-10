import express from "express";
import cors from "cors";
import helmet from "helmet";
import pinoHttp from "pino-http";
import routes from "./routes";
import { logger } from "./utils/logger";
import cookieParser from "cookie-parser";
import { prisma } from "./config/prisma";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler";
import { corsOriginDelegate } from "./config/cors";
import { emailService } from "./services/email.service";

import crypto from "node:crypto";
import { checkDatabaseSchema, getSchemaStatus } from "./config/startupChecks";

const app = express();

// Trust reverse proxy headers (Render, Vercel, Nginx, Cloudflare, AWS ALB)
// Number of reverse proxies in front of the API (Render = 1). If the web app proxies /api
// through Next.js/Vercel as well, set TRUST_PROXY_HOPS=2 so req.ip is still the real client
// (used by the rate limiters).
app.set("trust proxy", Math.max(0, Number(process.env.TRUST_PROXY_HOPS ?? 1) || 0));

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  })
);

app.use(
  cors({
    origin: corsOriginDelegate,
    credentials: true,
  })
);

// Distributed Request Tracing: Assign or pass-through correlation ID for logs and client tracing
app.use((req, res, next) => {
  const incomingId = req.headers["x-request-id"];
  // Only reuse well-formed upstream IDs; anything else (huge, multi-line, injected) gets a fresh UUID.
  const requestId =
    typeof incomingId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(incomingId)
      ? incomingId
      : crypto.randomUUID();
  (req as any).id = requestId;
  res.setHeader("X-Request-Id", requestId);
  next();
});

app.use(
  pinoHttp({
    logger,
    genReqId: (req) => (req as any).id || crypto.randomUUID(),
  })
);

app.use(express.json()); 
app.use(cookieParser());

// Deep Health Check Endpoints (for Load Balancers, Docker, and K8s)
const healthHandler = async (_req: express.Request, res: express.Response) => {
  const start = Date.now();
  try {
    await prisma.$queryRaw`SELECT 1`;
    const dbLatencyMs = Date.now() - start;
    const memory = process.memoryUsage();

    // New code on an old database (migration not run) must fail the health check, so the
    // hosting platform keeps the previous release instead of shipping broken logins.
    // Re-checked while out of date, so it recovers as soon as the migration has been run.
    const schema = getSchemaStatus().ok ? getSchemaStatus() : await checkDatabaseSchema();
    if (!schema.ok) {
      res.status(503).json({
        status: "unhealthy",
        checks: { database: "connected", schema: "out_of_date", missingTables: schema.missingTables },
      });
      return;
    }

    res.status(200).json({
      status: "healthy",
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      environment: process.env.NODE_ENV || "development",
      checks: {
        database: "connected",
        dbLatencyMs,
        emailService: emailService.isConfigured() ? "configured" : "not_configured",
        memory: {
          rssMb: Math.round(memory.rss / 1024 / 1024),
          heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
        },
      },
    });
  } catch (err: any) {
    logger.error({ err }, "Health check probe failed");
    res.status(503).json({
      status: "unhealthy",
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      checks: {
        database: "disconnected",
        // Raw DB errors can reveal hostnames/credentials; only show them outside production.
        error: process.env.NODE_ENV === "production" ? "Database connection error" : err?.message || "Database connection error",
      },
    });
  }
};

app.get("/health", healthHandler);
app.get("/api/v1/health", healthHandler);

app.use("/api/v1", routes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;