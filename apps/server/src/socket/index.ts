import { Server as HttpServer } from "node:http";
import crypto from "node:crypto";
import { Server } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import Redis from "ioredis";
import { isOriginAllowed } from "../config/cors";
import { prisma } from "../config/prisma";
import { verifyAccessToken } from "../utils/jwt";
import {
    InMemoryRoomStateStore,
    RedisRoomStateStore,
    type PollItem,
    type RoomStateStore,
    type WaitingGuest,
    type WhiteboardElement,
} from "./roomState";

let redisPubClient: Redis | null = null;
let redisSubClient: Redis | null = null;

/**
 * Cleanly closes active Redis pub/sub connections during graceful shutdown.
 */
export const closeRedisClients = async () => {
    if (redisPubClient) {
        await redisPubClient.quit();
        redisPubClient = null;
    }
    if (redisSubClient) {
        await redisSubClient.quit();
        redisSubClient = null;
    }
};

interface JoinRoomPayload {
    roomId: string;
    userId?: string;
    name?: string;
    isVideoMuted?: boolean;
    isAudioMuted?: boolean;
}

export type { WhiteboardPoint, WhiteboardElement, PollOption, PollItem, WaitingGuest } from "./roomState";

// Payload limits for room-scoped events
const MAX_NAME_LENGTH = 50;
const MAX_REACTION_LENGTH = 16;
const MAX_NOTES_LENGTH = 50_000;
const MAX_POLL_QUESTION_LENGTH = 300;
const MAX_POLL_OPTION_LENGTH = 200;
const MAX_POLL_OPTIONS = 10;
const MAX_WHITEBOARD_ELEMENT_BYTES = 64 * 1024;
const WHITEBOARD_ELEMENT_TYPES = new Set(["path", "line", "rect", "circle"]);

const sanitizeName = (value: unknown): string =>
    String(value ?? "").trim().slice(0, MAX_NAME_LENGTH);

/** Client address; behind one reverse proxy the real IP is the LAST X-Forwarded-For entry. */
const getClientAddress = (socket: { handshake: { address: string; headers: Record<string, any> } }): string => {
    const forwarded = socket.handshake.headers["x-forwarded-for"];
    if (typeof forwarded === "string" && forwarded.trim()) {
        const parts = forwarded.split(",").map((p) => p.trim()).filter(Boolean);
        if (parts.length > 0) return parts[parts.length - 1];
    }
    return socket.handshake.address;
};


/**
 * Initializes and configures the Socket.IO server.
 * Handles room management (join, leave, presence) and WebRTC signaling.
 *
 * @param server - The HTTP Server instance.
 * @returns The initialized Socket.IO Server instance.
 */
export const initSocketServer = (server: HttpServer): Server => {
    const io = new Server(server, {
        cors: {
            origin: (origin, callback) => {
                if (isOriginAllowed(origin)) {
                    callback(null, true);
                } else {
                    callback(new Error(`Origin ${origin} not allowed by CORS`));
                }
            },
            methods: ["GET", "POST"],
            credentials: true,
        },
        maxHttpBufferSize: 256 * 1024, // 256 KB max payload to prevent buffer overflow attacks
    });

    // Horizontal Scaling: Attach Redis Pub/Sub adapter if REDIS_URL is provided in environment.
    // Falls back gracefully to default in-memory adapter for local dev without errors.
    const redisUrl = process.env.REDIS_URL;
    let redisAdapterActive = false;
    // Room state (locks, waiting rooms, polls, notes, whiteboard, kicks). Starts in memory and
    // switches to Redis once connected, so every instance shares the same room state.
    let roomStore: RoomStateStore = new InMemoryRoomStateStore();
    if (redisUrl) {
        try {
            redisPubClient = new Redis(redisUrl, {
                maxRetriesPerRequest: null,
                enableReadyCheck: false,
                lazyConnect: true,
            });
            redisSubClient = redisPubClient.duplicate();

            Promise.all([redisPubClient.connect(), redisSubClient.connect()])
                .then(() => {
                    io.adapter(createAdapter(redisPubClient!, redisSubClient!));
                    redisAdapterActive = true;
                    roomStore = new RedisRoomStateStore(redisPubClient!);
                    console.log("📡 Socket.IO Redis adapter connected for multi-instance horizontal scaling");
                })
                .catch((err) => {
                    console.warn(
                        `⚠️ Failed to connect to Redis for Socket.IO scaling, running on default in-memory adapter: ${err.message}`
                    );
                });
        } catch (err: any) {
            console.warn(`⚠️ Could not initialize Redis adapter, running in-memory: ${err.message}`);
        }
    } else {
        console.log("ℹ️ No REDIS_URL provided — running Socket.IO with default in-memory adapter");
    }

    // Enforce JWT authentication on registered users, or support Guest users (Google Meet style)
    io.use(async (socket, next) => {
        try {
            const token =
                socket.handshake.auth?.token ||
                socket.handshake.headers?.authorization?.replace("Bearer ", "");

            if (!token) {
                socket.data.userId = `guest-${crypto.randomUUID().slice(0, 8)}`;
                socket.data.name = sanitizeName(socket.handshake.auth?.guestName) || "Guest";
                socket.data.email = "";
                socket.data.isGuest = true;
                return next();
            }

            const payload = verifyAccessToken(token);
            socket.data.userId = payload.userId;
            socket.data.name = payload.name;
            socket.data.email = payload.email;
            socket.data.isGuest = false;

            // If name is missing from JWT payload (e.g. existing active session token), fetch from DB
            if (!socket.data.name && socket.data.userId) {
                try {
                    const user = await prisma.user.findUnique({
                        where: { id: socket.data.userId },
                        select: { name: true },
                    });
                    if (user?.name) {
                        socket.data.name = user.name;
                    }
                } catch (dbErr) {
                    console.error("Failed to load user name for socket:", dbErr);
                }
            }

            next();
        } catch (err) {
            console.warn("Token verification failed or expired; falling back gracefully to guest session:", err);
            socket.data.userId = `guest-${crypto.randomUUID().slice(0, 8)}`;
            socket.data.name = sanitizeName(socket.handshake.auth?.guestName) || "Guest";
            socket.data.email = "";
            socket.data.isGuest = true;
            next();
        }
    });

    // Closes out the caller's currently-open RoomParticipant row (if any) for
    // a given room code, so history/stats reflect that they actually left.
    const closeOpenParticipation = async (roomCode: string, userId: string) => {
        if (!userId || userId.startsWith("guest-")) return;
        const room = await prisma.room.findUnique({ where: { code: roomCode } });
        if (!room) return;

        const openParticipation = await prisma.roomParticipant.findFirst({
            where: { roomId: room.id, userId, leftAt: null },
            orderBy: { joinedAt: "desc" },
        });

        if (openParticipation) {
            await prisma.roomParticipant.update({
                where: { id: openParticipation.id },
                data: { leftAt: new Date() },
            });
        }
    };

    // Closes the exact RoomParticipant row this socket created on join. Falls back to
    // the newest open row for that user when the id is unknown (e.g. older sockets).
    const closeSocketParticipation = async (s: { data: any }, roomCode: string) => {
        const participantId = s.data.participantId as string | undefined;
        s.data.participantId = undefined;
        if (participantId) {
            await prisma.roomParticipant.updateMany({
                where: { id: participantId, leftAt: null },
                data: { leftAt: new Date() },
            });
            return;
        }
        if (s.data.userId) {
            await closeOpenParticipation(roomCode, s.data.userId);
        }
    };

    // ── Cross-instance eviction ────────────────────────────────────────────────
    // A socket's `data` can only be changed on the server instance that owns it (RemoteSocket
    // objects from fetchSockets are read-only copies). Evictions therefore run locally on the
    // owning instance; other instances are reached via serverSideEmit.
    const evictLocalSocket = async (socketId: string, roomId: string) => {
        const target = io.sockets.sockets.get(socketId);
        if (!target || target.data.roomId !== roomId) return;
        target.data.roomId = undefined;
        target.data.roomDbId = undefined;
        target.data.isHost = false;
        await target.leave(roomId);
        await closeSocketParticipation(target, roomId);
    };

    const evictSocket = async (socketId: string, roomId: string) => {
        if (io.sockets.sockets.has(socketId)) {
            await evictLocalSocket(socketId, roomId);
        } else if (redisAdapterActive) {
            io.serverSideEmit("supercall:evict-socket", { socketId, roomId });
        }
    };

    const evictLocalRoom = async (roomId: string) => {
        const localIds = Array.from(io.of("/").adapter.rooms.get(roomId) || []);
        for (const id of localIds) {
            try {
                await evictLocalSocket(id, roomId);
            } catch (err) {
                console.error("Failed to evict socket from ended room:", err);
            }
        }
    };

    io.on("supercall:evict-socket", (payload: { socketId: string; roomId: string }) => {
        void evictLocalSocket(payload.socketId, payload.roomId).catch((err) =>
            console.error("Remote evict-socket failed:", err)
        );
    });
    io.on("supercall:evict-room", (payload: { roomId: string }) => {
        void evictLocalRoom(payload.roomId).catch((err) => console.error("Remote evict-room failed:", err));
    });

    // Drops every piece of stored state for a room.
    const clearRoomState = (roomId: string) => roomStore.clearRoom(roomId);

    // True when `socketId` has actually joined `roomId` (not merely waiting).
    const isSocketInRoom = async (roomId: string, socketId: string): Promise<boolean> => {
        if (io.of("/").adapter.rooms.get(roomId)?.has(socketId)) return true;
        if (!redisAdapterActive) return false;
        const sockets = await io.in(roomId).fetchSockets();
        return sockets.some((s) => s.id === socketId);
    };

    const notifyHostsOfQueue = async (roomId: string, extra?: (hostSocket: any) => void) => {
        const [queue, isWaitingRoomEnabled, socketsInRoom] = await Promise.all([
            roomStore.getWaitingQueue(roomId),
            roomStore.isWaitingRoomEnabled(roomId),
            io.in(roomId).fetchSockets(),
        ]);
        socketsInRoom
            .filter((s) => s.data.isHost)
            .forEach((hostSocket) => {
                hostSocket.emit("waiting-queue-update", { queue, isWaitingRoomEnabled });
                extra?.(hostSocket);
            });
    };

    const removeFromWaitingQueue = (roomId: string, socketId: string): Promise<WaitingGuest | undefined> =>
        roomStore.removeWaitingGuest(roomId, socketId);

    const resolveJoinUserName = async (
        socket: any,
        userId: string,
        payloadName?: string
    ): Promise<string | undefined> => {
        if (!socket.data.name && payloadName) {
            socket.data.name = payloadName;
        }
        let name = socket.data.name as string | undefined;
        if (!name && userId) {
            try {
                const dbUser = await prisma.user.findUnique({
                    where: { id: userId },
                    select: { name: true },
                });
                if (dbUser?.name) {
                    name = dbUser.name;
                    socket.data.name = dbUser.name;
                }
            } catch (dbErr) {
                console.error("Failed to load user name on join-room:", dbErr);
            }
        }
        return name;
    };

    const evictStaleSockets = async (
        _targetIo: Server,
        _currentSocket: any,
        _roomId: string,
        _userId: string
    ) => {
        // Multi-device calling support: allows the same user account to connect from multiple devices (e.g. two testing phones or phone + web)
        // Socket teardowns and leaves are handled naturally by the "disconnect" and "leave-room" listeners.
    };

    const getRoomPeerUsers = async (
        targetIo: Server,
        roomId: string,
        currentSocketId: string,
        _currentUserId: string
    ) => {
        const sockets = await targetIo.in(roomId).fetchSockets();
        const usersInRoom: {
            socketId: string;
            userId: string;
            name?: string;
            isHost?: boolean;
            isVideoMuted?: boolean;
            isAudioMuted?: boolean;
        }[] = [];

        for (const s of sockets) {
            // Every other socket connected to this room is a peer (even from the same user across multiple testing devices)
            if (s.id !== currentSocketId) {
                const peerUserId = (s.data.userId as string) || s.id;
                usersInRoom.push({
                    socketId: s.id,
                    userId: peerUserId,
                    name: (s.data.name as string | undefined) || "Participant",
                    isHost: s.data.isHost as boolean | undefined,
                    isVideoMuted: Boolean(s.data.isVideoMuted),
                    isAudioMuted: Boolean(s.data.isAudioMuted),
                });
            }
        }
        return usersInRoom;
    };

    const replayChatHistory = async (targetSocket: any, roomDbId: string) => {
        try {
            const history = await prisma.chatMessage.findMany({
                where: { roomId: roomDbId },
                orderBy: { createdAt: "asc" },
                take: 200,
                include: { user: { select: { name: true } } },
            });

            targetSocket.emit("chat-history", {
                messages: history.map((m) => ({
                    userId: m.userId,
                    name: m.user.name,
                    message: m.message,
                    at: m.createdAt.getTime(),
                })),
            });
        } catch (err) {
            console.error("Failed to load chat history:", err);
        }
    };

    // Register event handlers
    io.on("connection", (socket) => {
        console.log(`🔌 Client connected: ${socket.id}`);

        // 1. Join Room
        socket.on("join-room", (payload: JoinRoomPayload) => {
            void handleJoinRoom(payload).catch((err) => {
                console.error("Error handling join-room:", err);
                socket.emit("error", { message: "Could not join the room. Please try again." });
            });
        });

        const handleJoinRoom = async (payload: JoinRoomPayload) => {
            const rawRoomId = payload?.roomId;
            const raw = String(rawRoomId || "").trim();
            const clean = raw
                .replace(/^https?:\/\/[^\/]+\/room\//i, "")
                .replace(/^https?:\/\/[^\/]+\//i, "")
                .replace(/[^a-zA-Z0-9_-]/g, "")
                .trim()
                .toLowerCase();
            const stripped = clean.replace(/^room[:\s\/-]*/i, "");

            const userId = (socket.data.userId as string) || payload?.userId || (socket.handshake.auth?.userId as string) || `guest-${socket.id.slice(0, 8)}`;
            socket.data.userId = userId;

            const name = await resolveJoinUserName(socket, userId, payload?.name);

            let room = await prisma.room.findFirst({
                where: {
                    OR: [
                        { code: raw },
                        { code: clean },
                        { code: stripped },
                        { code: `room-${stripped}` },
                        { code: { equals: raw, mode: "insensitive" } },
                        { code: { equals: clean, mode: "insensitive" } },
                        { code: { equals: stripped, mode: "insensitive" } },
                        { code: { equals: `room-${stripped}`, mode: "insensitive" } },
                        { code: clean.replace(/-/g, "") },
                        { code: { equals: clean.replace(/-/g, ""), mode: "insensitive" } },
                    ],
                },
            });

            if (!room) {
                // Fallback: check if roomCode exists in ScheduledMeeting table
                const scheduled = await prisma.scheduledMeeting.findFirst({
                    where: {
                        OR: [
                            { roomCode: raw },
                            { roomCode: clean },
                            { roomCode: stripped },
                            { roomCode: `room-${stripped}` },
                            { roomCode: { equals: raw, mode: "insensitive" } },
                            { roomCode: { equals: clean, mode: "insensitive" } },
                            { roomCode: { equals: stripped, mode: "insensitive" } },
                            { roomCode: { equals: `room-${stripped}`, mode: "insensitive" } },
                        ],
                    },
                });

                if (scheduled) {
                    try {
                        room = await prisma.room.create({
                            data: {
                                code: scheduled.roomCode,
                                hostId: scheduled.hostId,
                            },
                        });
                    } catch {
                        room = await prisma.room.findFirst({
                            where: {
                                OR: [
                                    { code: scheduled.roomCode },
                                    { code: { equals: scheduled.roomCode, mode: "insensitive" } },
                                ],
                            },
                        });
                    }
                }
            }

            if (!room) {
                console.warn(`⚠️ Rejected join-room for unknown room code: ${clean} (raw: ${rawRoomId})`);
                socket.emit("room-not-found", { roomId: clean });
                return;
            }

            const canonicalRoomCode = room.code.toLowerCase().trim();

            // Already joined this exact room on this socket: just re-sync state, don't duplicate rows/broadcasts.
            if (socket.data.roomId === canonicalRoomCode && socket.rooms.has(canonicalRoomCode)) {
                socket.emit("room-info", {
                    roomId: canonicalRoomCode,
                    isHost: Boolean(socket.data.isHost),
                    isLocked: await roomStore.isLocked(canonicalRoomCode),
                    hostId: room.hostId,
                });
                socket.emit("room-users", {
                    roomId: canonicalRoomCode,
                    users: await getRoomPeerUsers(io, canonicalRoomCode, socket.id, userId),
                });
                return;
            }

            // Joining a different room: leave the previous one (or its waiting queue) first.
            if (socket.data.roomId || socket.data.waitingRoomId) {
                await handleLeaveRoom();
            }

            // Host status is always re-derived from the DB for the room being joined.
            socket.data.isHost = false;
            const isHost = room.hostId === userId;

            if (!isHost && (await roomStore.isKickedUser(canonicalRoomCode, userId))) {
                socket.emit("kicked-by-host", {
                    roomId: canonicalRoomCode,
                    message: "You were removed from this meeting by the host.",
                });
                return;
            }

            if (!isHost && (await roomStore.isLocked(canonicalRoomCode))) {
                console.warn(`🔒 Rejected join-room: room ${canonicalRoomCode} is locked by host`);
                socket.emit("room-locked", {
                    roomId: canonicalRoomCode,
                    message: "This room is currently locked by the host. Please ask the host to unlock.",
                });
                return;
            }

            // Waiting Room check (Google Meet / Zoom Knock-to-Join)
            const needsAdmission =
                !isHost &&
                ((await roomStore.isWaitingRoomEnabled(canonicalRoomCode)) ||
                    (Boolean(socket.data.isGuest) &&
                        (await roomStore.isKickedGuestAddress(canonicalRoomCode, getClientAddress(socket)))));

            if (needsAdmission && !(await roomStore.isAdmitted(canonicalRoomCode, socket.id))) {
                const guestEntry: WaitingGuest = {
                    socketId: socket.id,
                    userId,
                    name: name || "Guest",
                    requestedAt: Date.now(),
                };
                await roomStore.upsertWaitingGuest(canonicalRoomCode, guestEntry);

                // Waiting sockets are NOT in the room: roomId stays unset so no in-room event is accepted.
                socket.data.waitingRoomId = canonicalRoomCode;

                const hostPresent = (await io.in(canonicalRoomCode).fetchSockets()).some((s) => s.data.isHost);
                socket.emit("waiting-room-pending", {
                    roomId: canonicalRoomCode,
                    hostPresent,
                    message: hostPresent
                        ? "Waiting for the host to admit you to the meeting..."
                        : "The host isn't in the meeting yet. You'll be let in when the host joins and admits you.",
                });

                await notifyHostsOfQueue(canonicalRoomCode, (hostSocket) =>
                    hostSocket.emit("waiting-guest-knock", guestEntry)
                );
                return;
            }

            await evictStaleSockets(io, socket, canonicalRoomCode, userId);

            const MAX_ROOM_CAPACITY = 8;
            const activeSockets = await io.in(canonicalRoomCode).fetchSockets();
            const activeUsers = new Set(activeSockets.map((s) => s.data.userId).filter(Boolean));
            if (!activeUsers.has(userId) && activeUsers.size >= MAX_ROOM_CAPACITY) {
                console.warn(`⚠️ Rejected join-room: room ${canonicalRoomCode} is full (${activeUsers.size}/${MAX_ROOM_CAPACITY})`);
                socket.emit("room-full", {
                    roomId: canonicalRoomCode,
                    maxCapacity: MAX_ROOM_CAPACITY,
                    message: "Room is full. Maximum participant limit reached.",
                });
                return;
            }

            // The client may have disconnected while we were awaiting the DB.
            if (!socket.connected) return;

            socket.data.waitingRoomId = undefined;
            await roomStore.clearAdmitted(canonicalRoomCode, socket.id);
            socket.data.roomId = canonicalRoomCode;
            socket.data.roomDbId = room.id;
            socket.data.isHost = isHost;
            socket.data.isVideoMuted = Boolean(payload?.isVideoMuted);
            socket.data.isAudioMuted = Boolean(payload?.isAudioMuted);

            await socket.join(canonicalRoomCode);
            if (!socket.data.isGuest) {
                try {
                    const participant = await prisma.roomParticipant.create({
                        data: { roomId: room.id, userId },
                    });
                    socket.data.participantId = participant.id;
                    if (!socket.connected) {
                        // Disconnected during the insert; the leave handler already ran without this id.
                        await closeSocketParticipation(socket, canonicalRoomCode);
                        return;
                    }
                } catch (dbErr) {
                    console.error("Failed to record room participant in DB:", dbErr);
                }
            }
            console.log(`🚪 User ${userId} (${name || "Guest"})${isHost ? " [HOST]" : ""} joined room: ${canonicalRoomCode}`);

            socket.emit("room-info", {
                roomId: canonicalRoomCode,
                isHost,
                isLocked: await roomStore.isLocked(canonicalRoomCode),
                hostId: room.hostId,
            });

            socket.to(canonicalRoomCode).emit("user-joined", {
                socketId: socket.id,
                userId,
                name,
                isHost,
                isVideoMuted: Boolean(socket.data.isVideoMuted),
                isAudioMuted: Boolean(socket.data.isAudioMuted),
            });

            const usersInRoom = await getRoomPeerUsers(io, canonicalRoomCode, socket.id, userId);
            socket.emit("room-users", {
                roomId: canonicalRoomCode,
                users: usersInRoom,
            });

            await replayChatHistory(socket, room.id);

            // Replay polls history
            socket.emit("room-polls-history", {
                polls: await roomStore.getPolls(canonicalRoomCode),
            });

            // Replay shared meeting notes
            socket.emit("notes-history", {
                notes: await roomStore.getNotes(canonicalRoomCode),
            });

            // If host, send current waiting room queue
            if (isHost) {
                socket.emit("waiting-queue-update", {
                    queue: await roomStore.getWaitingQueue(canonicalRoomCode),
                    isWaitingRoomEnabled: await roomStore.isWaitingRoomEnabled(canonicalRoomCode),
                });
            }
        };

        // 1b. Update participant display name (e.g. guest sets name in Green Room lobby)
        socket.on("update-name", (payload: { name: string }) => {
            if (isRateLimited("update-name", 5, 10000)) return;
            void handleUpdateName(payload).catch((err) => console.error("Error handling update-name:", err));
        });

        const handleUpdateName = async (payload: { name: string }) => {
            let cleanName = sanitizeName(payload?.name);
            const currentRoom = socket.data.roomId as string | undefined;
            if (cleanName && currentRoom && !socket.data.isHost) {
                // Non-hosts may not take the host's display name (impersonation). fetchSockets
                // covers hosts connected to other server instances too.
                const hostNames = new Set(
                    (await io.in(currentRoom).fetchSockets())
                        .filter((s) => s.data.isHost)
                        .map((s) => String(s.data.name || "").trim().toLowerCase())
                );
                if (hostNames.has(cleanName.toLowerCase())) {
                    cleanName = `${cleanName.slice(0, MAX_NAME_LENGTH - 8)} (guest)`;
                }
            }
            if (cleanName) {
                socket.data.name = cleanName;
                const roomId = socket.data.roomId;
                if (roomId) {
                    console.log(`👤 User ${socket.data.userId} updated name to: ${cleanName} in room ${roomId}`);
                    io.in(roomId).emit("user-name-updated", {
                        socketId: socket.id,
                        userId: socket.data.userId,
                        name: cleanName,
                    });
                }
            }
        };

        // 2. Leave Room
        async function handleLeaveRoom() {
            const { roomId, userId, waitingRoomId } = socket.data;
            const wasHost = Boolean(socket.data.isHost);

            // A socket still waiting for admission: drop it from the queue only.
            if (waitingRoomId) {
                socket.data.waitingRoomId = undefined;
                if (await removeFromWaitingQueue(waitingRoomId, socket.id)) {
                    await notifyHostsOfQueue(waitingRoomId);
                }
            }

            if (roomId && userId) {
                console.log(`🚪 User ${userId} leaving room: ${roomId}`);
                // Clear room info first so concurrent handlers stop accepting events for this socket
                socket.data.roomId = undefined;
                socket.data.roomDbId = undefined;
                socket.data.isHost = false;

                await socket.leave(roomId);

                // Broadcast user-left to others in the room
                socket.to(roomId).emit("user-left", {
                    socketId: socket.id,
                    userId,
                });

                await closeSocketParticipation(socket, roomId);

                // Last host gone: waiting guests would otherwise wait forever without knowing why.
                if (wasHost) {
                    const queue = await roomStore.getWaitingQueue(roomId);
                    if (queue.length > 0) {
                        const hostStillHere = (await io.in(roomId).fetchSockets()).some((s) => s.data.isHost);
                        if (!hostStillHere) {
                            for (const guest of queue) {
                                io.to(guest.socketId).emit("waiting-room-pending", {
                                    roomId,
                                    hostPresent: false,
                                    message: "The host has left the meeting. You'll be let in if the host returns and admits you.",
                                });
                            }
                        }
                    }
                }

                // Clean up all in-memory room state if the room stays empty for 5 minutes
                const remainingSockets = await io.in(roomId).fetchSockets();
                if (remainingSockets.length === 0) {
                    setTimeout(() => {
                        io.in(roomId)
                            .fetchSockets()
                            .then((check) => {
                                if (check.length === 0) return clearRoomState(roomId);
                            })
                            .catch((err) => console.error("Room cleanup check failed:", err));
                    }, 5 * 60 * 1000).unref();
                }
            }
        }

        socket.on("leave-room", () => {
            void handleLeaveRoom().catch((err) => console.error("Error handling leave-room:", err));
        });

        // Rate limiting helper using sliding window per socket
        const isRateLimited = (action: string, limit: number, windowMs: number): boolean => {
            if (!socket.data.rateLimits) {
                socket.data.rateLimits = new Map<string, number[]>();
            }

            const now = Date.now();
            const map = socket.data.rateLimits as Map<string, number[]>;
            const timestamps = (map.get(action) || []).filter((t) => now - t < windowMs);

            if (timestamps.length >= limit) {
                map.set(action, timestamps);
                return true;
            }

            timestamps.push(now);
            map.set(action, timestamps);
            return false;
        };

        // 3. WebRTC Signaling Relays — only between sockets that have joined the SAME room.
        const relaySignal = (event: "offer" | "answer" | "ice-candidate", to: unknown, data: Record<string, unknown>) => {
            const roomId = socket.data.roomId as string | undefined;
            if (!roomId || typeof to !== "string" || !to || to === socket.id) return;
            if (isRateLimited("signaling", 60, 3000)) {
                socket.emit("rate-limit", { action: event, message: "Signaling rate limit exceeded. Please wait." });
                return;
            }
            // Fast path keeps relay order intact for local peers.
            if (io.of("/").adapter.rooms.get(roomId)?.has(to)) {
                io.to(to).emit(event, data);
                return;
            }
            if (!redisAdapterActive) return;
            void isSocketInRoom(roomId, to)
                .then((ok) => {
                    if (ok) io.to(to).emit(event, data);
                })
                .catch((err) => console.error(`Failed to relay ${event}:`, err));
        };

        socket.on("offer", (payload: { to: string; offer: any }) => {
            if (!payload?.offer) return;
            relaySignal("offer", payload.to, {
                from: socket.id,
                offer: payload.offer,
                userId: socket.data.userId,
                name: socket.data.name,
            });
        });

        socket.on("answer", (payload: { to: string; answer: any }) => {
            if (!payload?.answer) return;
            relaySignal("answer", payload.to, {
                from: socket.id,
                answer: payload.answer,
                userId: socket.data.userId,
                name: socket.data.name,
            });
        });

        socket.on("ice-candidate", (payload: { to: string; candidate: any }) => {
            if (!payload?.candidate) return;
            relaySignal("ice-candidate", payload.to, {
                from: socket.id,
                candidate: payload.candidate,
            });
        });

        // 3b. In-call text chat — persisted with rate limiting and payload length limits.
        socket.on("chat-message", (payload: { message: string }) => {
            if (isRateLimited("chat", 5, 3000)) {
                socket.emit("rate-limit", {
                    action: "chat-message",
                    message: "You are sending messages too fast. Please slow down.",
                });
                return;
            }

            const { roomId, roomDbId, userId, name } = socket.data;
            let message = String(payload?.message || "").trim();
            if (!roomId || !message) return;

            // Enforce maximum length of 1000 characters to prevent memory/bandwidth exhaustion
            if (message.length > 1000) {
                message = message.substring(0, 1000);
            }

            const at = Date.now();

            socket.to(roomId).emit("chat-message", {
                from: socket.id,
                userId,
                name,
                message,
                at,
            });

            if (roomDbId && !socket.data.isGuest && userId && !userId.startsWith("guest-")) {
                prisma.chatMessage
                    .create({ data: { roomId: roomDbId, userId, message } })
                    .catch((err) => console.error("Failed to persist chat message:", err));
            }
        });

        // 3c. Host Controls (Lock Room, Mute Participant, Mute All, Kick Participant)
        socket.on("toggle-room-lock", () => {
            const { roomId, isHost } = socket.data;
            if (!roomId || !isHost) {
                socket.emit("error", { message: "Only the room host can lock or unlock the room" });
                return;
            }

            void (async () => {
                const isLocked = !(await roomStore.isLocked(roomId));
                await roomStore.setLocked(roomId, isLocked);
                console.log(`🔒 Room ${roomId} lock toggled by host: isLocked = ${isLocked}`);
                io.to(roomId).emit("room-lock-changed", { roomId, isLocked });
            })().catch((err) => console.error("Error toggling room lock:", err));
        });

        socket.on("host-mute-peer", (payload: { targetSocketId: string }) => {
            const { roomId, isHost } = socket.data;
            if (!roomId || !isHost) {
                socket.emit("error", { message: "Only the room host can mute participants" });
                return;
            }
            const { targetSocketId } = payload;
            if (!targetSocketId) return;

            void isSocketInRoom(roomId, targetSocketId)
                .then((inRoom) => {
                    if (!inRoom) return;
                    console.log(`🔇 Host ${socket.id} muted participant ${targetSocketId} in room ${roomId}`);
                    io.to(targetSocketId).emit("muted-by-host", {
                        roomId,
                        message: "You were muted by the meeting host.",
                    });
                })
                .catch((err) => console.error("Error handling host-mute-peer:", err));
        });

        socket.on("host-mute-all", () => {
            const { roomId, isHost } = socket.data;
            if (!roomId || !isHost) {
                socket.emit("error", { message: "Only the room host can mute all participants" });
                return;
            }

            console.log(`🔇 Host ${socket.id} muted all participants in room ${roomId}`);
            socket.to(roomId).emit("muted-by-host", {
                roomId,
                message: "All participants were muted by the meeting host.",
            });
        });

        socket.on("host-kick-peer", (payload: { targetSocketId: string }) => {
            void handleKick(payload).catch((err) => console.error("Error handling host-kick-peer:", err));
        });

        const handleKick = async (payload: { targetSocketId: string }) => {
            const { roomId, isHost } = socket.data;
            if (!roomId || !isHost) {
                socket.emit("error", { message: "Only the room host can remove participants" });
                return;
            }
            const targetSocketId = payload?.targetSocketId;
            if (!targetSocketId || targetSocketId === socket.id) return;

            const targetSockets = await io.in(roomId).fetchSockets();
            const target = targetSockets.find((s) => s.id === targetSocketId);

            if (target) {
                console.log(`🚫 Host ${socket.id} kicked participant ${targetSocketId} (${target.data.userId}) from room ${roomId}`);
                target.emit("kicked-by-host", {
                    roomId,
                    message: "You have been removed from the meeting by the host.",
                });

                // Kicked guests: future guest joins from the same address need host approval
                if (target.data.isGuest) {
                    await roomStore.addKickedGuestAddress(roomId, getClientAddress(target as any));
                }

                // Block immediate rejoin by the same account
                if (target.data.userId) {
                    await roomStore.addKickedUser(roomId, target.data.userId);
                }

                socket.to(roomId).emit("user-left", {
                    socketId: target.id,
                    userId: target.data.userId,
                });
                // Evict on the instance that owns the socket (closes its DB participation too)
                await evictSocket(target.id, roomId);
            }
        };

        socket.on("host-end-meeting", () => {
            void handleEndMeeting().catch((err) => console.error("Error handling host-end-meeting:", err));
        });

        const handleEndMeeting = async () => {
            const { roomId, isHost } = socket.data;
            if (!roomId || !isHost) {
                socket.emit("error", { message: "Only the room host can end the meeting for all." });
                return;
            }

            console.log(`🛑 Host ${socket.id} ended meeting for all participants in room ${roomId}`);
            io.to(roomId).emit("meeting-ended", {
                roomId,
                message: "The meeting was ended by the host.",
            });

            // Remove everyone (on every instance) and close their DB participations
            const waitingGuests = await roomStore.getWaitingQueue(roomId);
            if (redisAdapterActive) io.serverSideEmit("supercall:evict-room", { roomId });
            await evictLocalRoom(roomId);

            // Tell anyone still waiting that the meeting is over
            for (const guest of waitingGuests) {
                io.to(guest.socketId).emit("denied-by-host", {
                    roomId,
                    message: "The meeting has ended.",
                });
            }

            // Cleanup stored room state
            await clearRoomState(roomId);
        };

        // 3d. Raise Hand Interaction
        socket.on("toggle-raise-hand", (payload: { isRaised: boolean }) => {
            const { roomId, userId, name } = socket.data;
            if (!roomId || !userId) return;

            io.to(roomId).emit("peer-hand-toggled", {
                socketId: socket.id,
                userId,
                name: name || "Guest",
                isRaised: Boolean(payload?.isRaised),
            });
        });

        // 3e. Floating Emoji Reactions
        socket.on("send-reaction", (payload: { emoji: string }) => {
            if (isRateLimited("reaction", 5, 2000)) {
                return; // Silently drop excess rapid reactions
            }
            const { roomId, name } = socket.data;
            const emoji = String(payload?.emoji || "").trim().slice(0, MAX_REACTION_LENGTH);
            if (!roomId || !emoji) return;

            // socket.to (not io.to): senders already show their own reaction locally.
            socket.to(roomId).emit("reaction-received", {
                id: `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
                emoji,
                fromSocketId: socket.id,
                fromName: name || "Guest",
            });
        });

        // 3f. Screen Share Status Notification
        socket.on("screen-share-status", (payload: { isSharing: boolean }) => {
            const { roomId, userId, name } = socket.data;
            if (!roomId) return;

            socket.to(roomId).emit("peer-screen-share", {
                socketId: socket.id,
                userId,
                name: name || "Guest",
                isSharing: Boolean(payload?.isSharing),
            });
        });

        // 3f-2. Media Status (Camera On/Off, Mic Mute/Unmute)
        socket.on("media-status-change", (payload: { isVideoMuted?: boolean; isAudioMuted?: boolean }) => {
            const { roomId, userId } = socket.data;
            if (!roomId) return;

            if (payload?.isVideoMuted !== undefined) {
                socket.data.isVideoMuted = Boolean(payload.isVideoMuted);
            }
            if (payload?.isAudioMuted !== undefined) {
                socket.data.isAudioMuted = Boolean(payload.isAudioMuted);
            }

            socket.to(roomId).emit("peer-media-status", {
                socketId: socket.id,
                userId,
                isVideoMuted: Boolean(socket.data.isVideoMuted),
                isAudioMuted: Boolean(socket.data.isAudioMuted),
            });
        });

        // 3g. Real-Time Collaborative Whiteboard
        socket.on("whiteboard-draw", (payload: {
            prevX: number;
            prevY: number;
            currX: number;
            currY: number;
            color: string;
            size: number;
            tool: string;
        }) => {
            const { roomId } = socket.data;
            if (!roomId || !payload || typeof payload !== "object") return;
            if (isRateLimited("whiteboard-draw", 240, 1000)) return;
            // Broadcast live streaming line segment to all other peers in the room
            socket.to(roomId).emit("whiteboard-draw", payload);
        });

        socket.on("whiteboard-element-add", (element: WhiteboardElement) => {
            const { roomId, userId } = socket.data;
            if (!roomId || !element || typeof element !== "object") return;
            if (isRateLimited("whiteboard-element", 30, 1000)) return;
            if (!WHITEBOARD_ELEMENT_TYPES.has(element.type)) return;
            if (element.points !== undefined && !Array.isArray(element.points)) return;
            let serializedSize = 0;
            try {
                serializedSize = JSON.stringify(element).length;
            } catch {
                return;
            }
            if (serializedSize > MAX_WHITEBOARD_ELEMENT_BYTES) return;

            element.userId = userId;

            // Broadcast immediately for low latency, persist in the background
            socket.to(roomId).emit("whiteboard-element-add", element);
            void roomStore
                .addWhiteboardElement(roomId, element)
                .catch((err) => console.error("Failed to store whiteboard element:", err));
        });

        socket.on("whiteboard-undo", () => {
            const { roomId, userId } = socket.data;
            if (!roomId) return;
            if (isRateLimited("whiteboard-undo", 10, 2000)) return;
            // Undo only the caller's own most recent element
            void roomStore
                .undoWhiteboard(roomId, userId)
                .then((history) => {
                    if (history) io.to(roomId).emit("whiteboard-history", { elements: history });
                })
                .catch((err) => console.error("Whiteboard undo failed:", err));
        });

        socket.on("whiteboard-clear", () => {
            const { roomId } = socket.data;
            if (!roomId) return;
            if (isRateLimited("whiteboard-clear", 5, 5000)) return;
            io.to(roomId).emit("whiteboard-clear");
            void roomStore.clearWhiteboard(roomId).catch((err) => console.error("Whiteboard clear failed:", err));
        });

        socket.on("whiteboard-request-history", () => {
            const { roomId } = socket.data;
            if (!roomId) return;
            void roomStore
                .getWhiteboard(roomId)
                .then((elements) => socket.emit("whiteboard-history", { elements }))
                .catch((err) => console.error("Whiteboard history failed:", err));
        });

        // 3h. Waiting Room Controls
        socket.on("toggle-waiting-room", () => {
            const { roomId, isHost } = socket.data;
            if (!roomId || !isHost) {
                socket.emit("error", { message: "Only the host can toggle the waiting room" });
                return;
            }
            void (async () => {
                const isEnabled = !(await roomStore.isWaitingRoomEnabled(roomId));
                await roomStore.setWaitingRoomEnabled(roomId, isEnabled);
                io.to(roomId).emit("waiting-room-status-changed", { roomId, isEnabled });
            })().catch((err) => console.error("Error toggling waiting room:", err));
        });

        // Admit/deny only act on guests that are actually queued for THIS host's room.
        const handleWaitingDecision = async (targetSocketId: unknown, admit: boolean) => {
            const { roomId, isHost } = socket.data;
            if (!roomId || !isHost || typeof targetSocketId !== "string" || !targetSocketId) return;

            // Being in THIS room's queue is what proves the target is waiting for this room.
            const entry = await removeFromWaitingQueue(roomId, targetSocketId);
            if (!entry) return;
            await notifyHostsOfQueue(roomId);

            if (admit) {
                // Stored (not on socket.data) so it works even if the guest is on another instance.
                await roomStore.markAdmitted(roomId, targetSocketId);
                io.to(targetSocketId).emit("admitted-by-host", { roomId });
            } else {
                const local = io.sockets.sockets.get(targetSocketId);
                if (local && local.data.waitingRoomId === roomId) local.data.waitingRoomId = undefined;
                io.to(targetSocketId).emit("denied-by-host", {
                    roomId,
                    message: "The host has declined your request to join the meeting.",
                });
            }
        };

        socket.on("host-admit-peer", (payload: { targetSocketId: string }) => {
            void handleWaitingDecision(payload?.targetSocketId, true).catch((err) =>
                console.error("Error handling host-admit-peer:", err)
            );
        });

        socket.on("host-deny-peer", (payload: { targetSocketId: string }) => {
            void handleWaitingDecision(payload?.targetSocketId, false).catch((err) =>
                console.error("Error handling host-deny-peer:", err)
            );
        });

        // 3i. Interactive In-Meeting Polls
        socket.on("poll-create", (payload: { question: string; options: string[] }) => {
            const { roomId, name } = socket.data;
            if (!roomId || typeof payload?.question !== "string" || !Array.isArray(payload.options)) return;
            if (isRateLimited("poll-create", 3, 10000)) return;
            const question = payload.question.trim().slice(0, MAX_POLL_QUESTION_LENGTH);
            const validOptions = payload.options
                .slice(0, MAX_POLL_OPTIONS)
                .map((o: string) => String(o).trim().slice(0, MAX_POLL_OPTION_LENGTH))
                .filter(Boolean);
            if (!question || validOptions.length < 2) return;

            const newPoll: PollItem = {
                id: `poll-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`,
                question,
                creatorName: name || "Participant",
                options: validOptions.map((text: string, idx: number) => ({
                    id: `opt-${idx + 1}`,
                    text,
                    votes: 0,
                })),
                voters: {},
                createdAt: Date.now(),
            };

            void roomStore
                .addPoll(roomId, newPoll)
                .then(() => io.to(roomId).emit("poll-created", newPoll))
                .catch((err) => console.error("Failed to create poll:", err));
        });

        socket.on("poll-vote", (payload: { pollId: string; optionId: string }) => {
            const { roomId, userId } = socket.data;
            if (!roomId || !payload?.pollId || !payload?.optionId) return;

            if (isRateLimited("poll-vote", 10, 5000)) return;
            // vote() returns null for unknown polls/options (no fake options can be counted)
            void roomStore
                .vote(roomId, String(payload.pollId), userId, String(payload.optionId))
                .then((poll) => {
                    if (poll) io.to(roomId).emit("poll-updated", poll);
                })
                .catch((err) => console.error("Failed to record vote:", err));
        });

        // 3j. Collaborative Live Meeting Notes
        socket.on("notes-update", (payload: { notes: string }) => {
            const { roomId, name } = socket.data;
            if (!roomId || typeof payload?.notes !== "string") return;
            if (payload.notes.length > MAX_NOTES_LENGTH) return;
            if (isRateLimited("notes-update", 40, 2000)) return;
            void roomStore.setNotes(roomId, payload.notes).catch((err) => console.error("Failed to store notes:", err));
            socket.to(roomId).emit("notes-updated", {
                notes: payload.notes,
                updatedBy: name || "Participant",
            });
        });

        // 4. Disconnect
        socket.on("disconnect", () => {
            console.log(`🔌 Client disconnected: ${socket.id}`);
            void handleLeaveRoom().catch((err) => console.error("Error handling disconnect cleanup:", err));
        });
    });

    return io;
};
