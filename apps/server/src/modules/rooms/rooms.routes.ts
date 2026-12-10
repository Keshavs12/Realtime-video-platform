/**
 * --------------------------------------------------------------------------
 * Rooms Routes
 * --------------------------------------------------------------------------
 *
 * Maps HTTP routes to room controller methods.
 *
 * Routes:
 * - POST /api/v1/rooms              Create a new room, returns its code
 * - GET  /api/v1/rooms/history      Call history for the current user
 * - GET  /api/v1/rooms/stats        Dashboard stats for the current user
 * - GET  /api/v1/rooms/:code/exists Check whether a room code exists
 * --------------------------------------------------------------------------
 */
import { Router } from "express";
import { createRoom, checkRoomExists, getRoomHistory, getDashboardStats, summarizeMeeting } from "./rooms.controller";
import { authenticate } from "../auth/auth.middleware";
import { validate } from "../../middleware/validate";
import { summarizeMeetingSchema } from "./rooms.validator";
import { costlyActionRateLimiter, iceServersRateLimiter } from "../../middleware/rateLimit";
import { getIceServers } from "../../services/turn.service";
import { asyncHandler } from "../../utils/asyncHandler";

const roomsRouter = Router();

// Public endpoints (allows guests or authenticated users to check room and summarize)
// ICE servers (STUN/TURN) for WebRTC. Public so guests can connect; the TURN API key stays server-side.
roomsRouter.get(
    "/ice-servers",
    iceServersRateLimiter,
    asyncHandler(async (_req, res) => {
        res.status(200).json({ success: true, data: { iceServers: await getIceServers() } });
    })
);
roomsRouter.get("/:code/exists", checkRoomExists);
// Stays public so guests get a recap, but rate-limited and size-capped since it calls a paid API.
roomsRouter.post("/summarize", costlyActionRateLimiter, validate(summarizeMeetingSchema), summarizeMeeting);

roomsRouter.use(authenticate);

roomsRouter.post("/", createRoom);
roomsRouter.get("/history", getRoomHistory);
roomsRouter.get("/stats", getDashboardStats);

export default roomsRouter;
