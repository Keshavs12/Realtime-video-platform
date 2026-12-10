/**
 * Per-room meeting state (lock, waiting room, polls, notes, whiteboard, kicks).
 *
 * Two implementations behind one async interface:
 *  - InMemoryRoomStateStore: single server (default, used when REDIS_URL is not set).
 *  - RedisRoomStateStore: shared by every server instance behind the Socket.IO Redis adapter,
 *    so a room locked on node A is locked on node B too, and polls/notes/whiteboard are the
 *    same no matter which node a participant is connected to.
 */
import crypto from "node:crypto";
import type Redis from "ioredis";

export interface WhiteboardPoint {
    x: number;
    y: number;
}

export interface WhiteboardElement {
    id: string;
    type: "path" | "line" | "rect" | "circle";
    tool: "pen" | "highlighter" | "eraser" | "line" | "rect" | "circle";
    color: string;
    size: number;
    points?: WhiteboardPoint[];
    startX?: number;
    startY?: number;
    endX?: number;
    endY?: number;
    userId?: string;
}

export interface PollOption {
    id: string;
    text: string;
    votes: number;
}

export interface PollItem {
    id: string;
    question: string;
    creatorName: string;
    options: PollOption[];
    voters?: Record<string, string>; // userId -> optionId
    createdAt: number;
}

export interface WaitingGuest {
    socketId: string;
    userId: string;
    name: string;
    requestedAt: number;
}

export const MAX_WHITEBOARD_HISTORY = 1000;
export const MAX_POLLS_PER_ROOM = 50;

export interface RoomStateStore {
    isLocked(roomId: string): Promise<boolean>;
    setLocked(roomId: string, locked: boolean): Promise<void>;

    isWaitingRoomEnabled(roomId: string): Promise<boolean>;
    setWaitingRoomEnabled(roomId: string, enabled: boolean): Promise<void>;
    getWaitingQueue(roomId: string): Promise<WaitingGuest[]>;
    upsertWaitingGuest(roomId: string, guest: WaitingGuest): Promise<void>;
    removeWaitingGuest(roomId: string, socketId: string): Promise<WaitingGuest | undefined>;

    /** Host admitted this socket: its next join-room skips the waiting room. */
    markAdmitted(roomId: string, socketId: string): Promise<void>;
    isAdmitted(roomId: string, socketId: string): Promise<boolean>;
    clearAdmitted(roomId: string, socketId: string): Promise<void>;

    getPolls(roomId: string): Promise<PollItem[]>;
    addPoll(roomId: string, poll: PollItem): Promise<void>;
    /** Records a vote; returns the updated poll, or null if poll/option doesn't exist. */
    vote(roomId: string, pollId: string, userId: string, optionId: string): Promise<PollItem | null>;

    getNotes(roomId: string): Promise<string>;
    setNotes(roomId: string, notes: string): Promise<void>;

    getWhiteboard(roomId: string): Promise<WhiteboardElement[]>;
    addWhiteboardElement(roomId: string, element: WhiteboardElement): Promise<void>;
    /** Removes the user's most recent element; returns the new history, or null if nothing to undo. */
    undoWhiteboard(roomId: string, userId: string): Promise<WhiteboardElement[] | null>;
    clearWhiteboard(roomId: string): Promise<void>;

    addKickedUser(roomId: string, userId: string): Promise<void>;
    isKickedUser(roomId: string, userId: string): Promise<boolean>;
    addKickedGuestAddress(roomId: string, address: string): Promise<void>;
    isKickedGuestAddress(roomId: string, address: string): Promise<boolean>;

    clearRoom(roomId: string): Promise<void>;
}

const withVoteCounts = (poll: PollItem, voters: Record<string, string>): PollItem => ({
    ...poll,
    voters,
    options: poll.options.map((opt) => ({
        ...opt,
        votes: Object.values(voters).filter((v) => v === opt.id).length,
    })),
});

// ─── In-memory (single instance) ─────────────────────────────────────────────

export class InMemoryRoomStateStore implements RoomStateStore {
    private locked = new Set<string>();
    private waitingEnabled = new Set<string>();
    private queues = new Map<string, WaitingGuest[]>();
    private admitted = new Map<string, Set<string>>();
    private polls = new Map<string, PollItem[]>();
    private notes = new Map<string, string>();
    private whiteboard = new Map<string, WhiteboardElement[]>();
    private kickedUsers = new Map<string, Set<string>>();
    private kickedAddresses = new Map<string, Set<string>>();

    private setOf(map: Map<string, Set<string>>, roomId: string): Set<string> {
        let set = map.get(roomId);
        if (!set) {
            set = new Set<string>();
            map.set(roomId, set);
        }
        return set;
    }

    async isLocked(roomId: string) {
        return this.locked.has(roomId);
    }
    async setLocked(roomId: string, locked: boolean) {
        if (locked) this.locked.add(roomId);
        else this.locked.delete(roomId);
    }

    async isWaitingRoomEnabled(roomId: string) {
        return this.waitingEnabled.has(roomId);
    }
    async setWaitingRoomEnabled(roomId: string, enabled: boolean) {
        if (enabled) this.waitingEnabled.add(roomId);
        else this.waitingEnabled.delete(roomId);
    }
    async getWaitingQueue(roomId: string) {
        return [...(this.queues.get(roomId) || [])];
    }
    async upsertWaitingGuest(roomId: string, guest: WaitingGuest) {
        const queue = (this.queues.get(roomId) || []).filter(
            (g) => g.socketId !== guest.socketId && g.userId !== guest.userId
        );
        queue.push(guest);
        this.queues.set(roomId, queue);
    }
    async removeWaitingGuest(roomId: string, socketId: string) {
        const queue = this.queues.get(roomId) || [];
        const entry = queue.find((g) => g.socketId === socketId);
        this.queues.set(
            roomId,
            queue.filter((g) => g.socketId !== socketId)
        );
        return entry;
    }

    async markAdmitted(roomId: string, socketId: string) {
        this.setOf(this.admitted, roomId).add(socketId);
    }
    async isAdmitted(roomId: string, socketId: string) {
        return Boolean(this.admitted.get(roomId)?.has(socketId));
    }
    async clearAdmitted(roomId: string, socketId: string) {
        this.admitted.get(roomId)?.delete(socketId);
    }

    async getPolls(roomId: string) {
        return [...(this.polls.get(roomId) || [])];
    }
    async addPoll(roomId: string, poll: PollItem) {
        const polls = this.polls.get(roomId) || [];
        polls.unshift({ ...poll, voters: {} });
        if (polls.length > MAX_POLLS_PER_ROOM) polls.pop();
        this.polls.set(roomId, polls);
    }
    async vote(roomId: string, pollId: string, userId: string, optionId: string) {
        const polls = this.polls.get(roomId);
        const index = polls?.findIndex((p) => p.id === pollId) ?? -1;
        if (!polls || index < 0) return null;
        const poll = polls[index];
        if (!poll.options.some((o) => o.id === optionId)) return null;
        const updated = withVoteCounts(poll, { ...(poll.voters || {}), [userId]: optionId });
        polls[index] = updated;
        return updated;
    }

    async getNotes(roomId: string) {
        return this.notes.get(roomId) || "";
    }
    async setNotes(roomId: string, notes: string) {
        this.notes.set(roomId, notes);
    }

    async getWhiteboard(roomId: string) {
        return [...(this.whiteboard.get(roomId) || [])];
    }
    async addWhiteboardElement(roomId: string, element: WhiteboardElement) {
        const history = this.whiteboard.get(roomId) || [];
        history.push(element);
        if (history.length > MAX_WHITEBOARD_HISTORY) history.shift();
        this.whiteboard.set(roomId, history);
    }
    async undoWhiteboard(roomId: string, userId: string) {
        const history = this.whiteboard.get(roomId);
        if (!history) return null;
        for (let i = history.length - 1; i >= 0; i--) {
            if (history[i].userId === userId) {
                history.splice(i, 1);
                return [...history];
            }
        }
        return null;
    }
    async clearWhiteboard(roomId: string) {
        this.whiteboard.set(roomId, []);
    }

    async addKickedUser(roomId: string, userId: string) {
        this.setOf(this.kickedUsers, roomId).add(userId);
    }
    async isKickedUser(roomId: string, userId: string) {
        return Boolean(this.kickedUsers.get(roomId)?.has(userId));
    }
    async addKickedGuestAddress(roomId: string, address: string) {
        this.setOf(this.kickedAddresses, roomId).add(address);
    }
    async isKickedGuestAddress(roomId: string, address: string) {
        return Boolean(this.kickedAddresses.get(roomId)?.has(address));
    }

    async clearRoom(roomId: string) {
        this.locked.delete(roomId);
        this.waitingEnabled.delete(roomId);
        this.queues.delete(roomId);
        this.admitted.delete(roomId);
        this.polls.delete(roomId);
        this.notes.delete(roomId);
        this.whiteboard.delete(roomId);
        this.kickedUsers.delete(roomId);
        this.kickedAddresses.delete(roomId);
    }
}

// ─── Redis (shared across instances) ─────────────────────────────────────────

// Room state self-destructs if a room is abandoned without the normal cleanup (e.g. all nodes restarted).
const ROOM_TTL_SECONDS = 24 * 60 * 60;

export class RedisRoomStateStore implements RoomStateStore {
    constructor(private readonly redis: Redis, private readonly prefix = "supercall:room") {}

    private key(roomId: string, part: string) {
        return `${this.prefix}:${roomId}:${part}`;
    }
    private pollVotersKey(roomId: string, pollId: string) {
        return this.key(roomId, `poll:${pollId}:voters`);
    }
    private touch(pipeline: ReturnType<Redis["multi"]>, ...keys: string[]) {
        for (const k of keys) pipeline.expire(k, ROOM_TTL_SECONDS);
        return pipeline;
    }
    private async setFlag(roomId: string, part: string, on: boolean) {
        const k = this.key(roomId, part);
        if (on) await this.redis.set(k, "1", "EX", ROOM_TTL_SECONDS);
        else await this.redis.del(k);
    }
    private async addToSet(roomId: string, part: string, member: string) {
        const k = this.key(roomId, part);
        await this.touch(this.redis.multi().sadd(k, member), k).exec();
    }

    async isLocked(roomId: string) {
        return (await this.redis.exists(this.key(roomId, "locked"))) === 1;
    }
    async setLocked(roomId: string, locked: boolean) {
        await this.setFlag(roomId, "locked", locked);
    }

    async isWaitingRoomEnabled(roomId: string) {
        return (await this.redis.exists(this.key(roomId, "waitingEnabled"))) === 1;
    }
    async setWaitingRoomEnabled(roomId: string, enabled: boolean) {
        await this.setFlag(roomId, "waitingEnabled", enabled);
    }
    async getWaitingQueue(roomId: string) {
        const raw = await this.redis.hvals(this.key(roomId, "queue"));
        return raw
            .map((v) => {
                try {
                    return JSON.parse(v) as WaitingGuest;
                } catch {
                    return null;
                }
            })
            .filter((g): g is WaitingGuest => Boolean(g))
            .sort((a, b) => a.requestedAt - b.requestedAt);
    }
    async upsertWaitingGuest(roomId: string, guest: WaitingGuest) {
        const k = this.key(roomId, "queue");
        // Same user knocking again from a new socket replaces the old entry.
        const existing = await this.getWaitingQueue(roomId);
        const stale = existing.filter((g) => g.userId === guest.userId && g.socketId !== guest.socketId);
        const tx = this.redis.multi();
        for (const g of stale) tx.hdel(k, g.socketId);
        tx.hset(k, guest.socketId, JSON.stringify(guest));
        await this.touch(tx, k).exec();
    }
    async removeWaitingGuest(roomId: string, socketId: string) {
        const k = this.key(roomId, "queue");
        const [[, raw], [, removed]] = (await this.redis.multi().hget(k, socketId).hdel(k, socketId).exec()) as [
            [Error | null, string | null],
            [Error | null, number],
        ];
        if (!raw || !removed) return undefined;
        try {
            return JSON.parse(raw) as WaitingGuest;
        } catch {
            return undefined;
        }
    }

    async markAdmitted(roomId: string, socketId: string) {
        await this.addToSet(roomId, "admitted", socketId);
    }
    async isAdmitted(roomId: string, socketId: string) {
        return (await this.redis.sismember(this.key(roomId, "admitted"), socketId)) === 1;
    }
    async clearAdmitted(roomId: string, socketId: string) {
        await this.redis.srem(this.key(roomId, "admitted"), socketId);
    }

    async getPolls(roomId: string) {
        const raw = await this.redis.lrange(this.key(roomId, "polls"), 0, -1);
        const polls = raw
            .map((v) => {
                try {
                    return JSON.parse(v) as PollItem;
                } catch {
                    return null;
                }
            })
            .filter((p): p is PollItem => Boolean(p));
        if (polls.length === 0) return [];
        const pipeline = this.redis.pipeline();
        for (const p of polls) pipeline.hgetall(this.pollVotersKey(roomId, p.id));
        const voterResults = (await pipeline.exec()) || [];
        return polls.map((p, i) => withVoteCounts(p, (voterResults[i]?.[1] as Record<string, string>) || {}));
    }
    async addPoll(roomId: string, poll: PollItem) {
        const k = this.key(roomId, "polls");
        const { voters: _ignored, ...meta } = poll;
        const tx = this.redis.multi().lpush(k, JSON.stringify(meta)).ltrim(k, 0, MAX_POLLS_PER_ROOM - 1);
        await this.touch(tx, k).exec();
    }
    async vote(roomId: string, pollId: string, userId: string, optionId: string) {
        const raw = await this.redis.lrange(this.key(roomId, "polls"), 0, -1);
        let poll: PollItem | undefined;
        for (const v of raw) {
            try {
                const p = JSON.parse(v) as PollItem;
                if (p.id === pollId) {
                    poll = p;
                    break;
                }
            } catch {
                // skip corrupt entry
            }
        }
        if (!poll || !poll.options.some((o) => o.id === optionId)) return null;
        const votersKey = this.pollVotersKey(roomId, pollId);
        // HSET is atomic, so concurrent votes on different nodes can't overwrite each other.
        const results = await this.touch(this.redis.multi().hset(votersKey, userId, optionId), votersKey)
            .hgetall(votersKey)
            .exec();
        const voters = (results?.[results.length - 1]?.[1] as Record<string, string>) || {};
        return withVoteCounts(poll, voters);
    }

    async getNotes(roomId: string) {
        return (await this.redis.get(this.key(roomId, "notes"))) || "";
    }
    async setNotes(roomId: string, notes: string) {
        await this.redis.set(this.key(roomId, "notes"), notes, "EX", ROOM_TTL_SECONDS);
    }

    async getWhiteboard(roomId: string) {
        const raw = await this.redis.lrange(this.key(roomId, "whiteboard"), 0, -1);
        return raw
            .map((v) => {
                try {
                    return JSON.parse(v) as WhiteboardElement;
                } catch {
                    return null;
                }
            })
            .filter((e): e is WhiteboardElement => Boolean(e));
    }
    async addWhiteboardElement(roomId: string, element: WhiteboardElement) {
        const k = this.key(roomId, "whiteboard");
        const tx = this.redis.multi().rpush(k, JSON.stringify(element)).ltrim(k, -MAX_WHITEBOARD_HISTORY, -1);
        await this.touch(tx, k).exec();
    }
    async undoWhiteboard(roomId: string, userId: string) {
        const k = this.key(roomId, "whiteboard");
        const raw = await this.redis.lrange(k, 0, -1);
        for (let i = raw.length - 1; i >= 0; i--) {
            let element: WhiteboardElement | null = null;
            try {
                element = JSON.parse(raw[i]) as WhiteboardElement;
            } catch {
                continue;
            }
            if (element?.userId !== userId) continue;
            // Mark that exact entry with a unique tombstone, then remove the tombstone.
            const tombstone = `__deleted__:${crypto.randomUUID()}`;
            const current = await this.redis.lindex(k, i);
            if (current !== raw[i]) return this.getWhiteboard(roomId); // list changed underneath us
            await this.redis.multi().lset(k, i, tombstone).lrem(k, 1, tombstone).exec();
            return this.getWhiteboard(roomId);
        }
        return null;
    }
    async clearWhiteboard(roomId: string) {
        await this.redis.del(this.key(roomId, "whiteboard"));
    }

    async addKickedUser(roomId: string, userId: string) {
        await this.addToSet(roomId, "kickedUsers", userId);
    }
    async isKickedUser(roomId: string, userId: string) {
        return (await this.redis.sismember(this.key(roomId, "kickedUsers"), userId)) === 1;
    }
    async addKickedGuestAddress(roomId: string, address: string) {
        await this.addToSet(roomId, "kickedAddresses", address);
    }
    async isKickedGuestAddress(roomId: string, address: string) {
        return (await this.redis.sismember(this.key(roomId, "kickedAddresses"), address)) === 1;
    }

    async clearRoom(roomId: string) {
        const polls = await this.redis.lrange(this.key(roomId, "polls"), 0, -1);
        const voterKeys = polls
            .map((v) => {
                try {
                    return this.pollVotersKey(roomId, (JSON.parse(v) as PollItem).id);
                } catch {
                    return null;
                }
            })
            .filter((k): k is string => Boolean(k));
        const parts = ["locked", "waitingEnabled", "queue", "admitted", "polls", "notes", "whiteboard", "kickedUsers", "kickedAddresses"];
        await this.redis.del(...parts.map((p) => this.key(roomId, p)), ...voterKeys);
    }
}
