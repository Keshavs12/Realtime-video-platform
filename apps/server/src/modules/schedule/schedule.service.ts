import { prisma } from "../../config/prisma";
import { AppError } from "../../utils/AppError";
import { emailService } from "../../services/email.service";
import os from "node:os";
import crypto from "node:crypto";
import { isExactAllowedOrigin } from "../../config/cors";

export const getLanIpAddress = (): string | null => {
    try {
        const interfaces = os.networkInterfaces();
        for (const name of Object.keys(interfaces)) {
            const netList = interfaces[name];
            if (!netList) continue;
            for (const net of netList) {
                if (
                    net.family === "IPv4" &&
                    !net.internal &&
                    !net.address.startsWith("172.17.") &&
                    !net.address.startsWith("172.18.")
                ) {
                    return net.address;
                }
            }
        }
    } catch {
        // Fallback if network interfaces cannot be read
    }
    return null;
};

const stripTrailingSlashes = (url: string): string => {
    let result = url;
    while (result.endsWith("/")) {
        result = result.slice(0, -1);
    }
    return result;
};

const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}$/;

export const resolveAppUrl = (clientOrigin?: string): string => {
    // 1. If active clientOrigin passed from browser (window.location.origin), prioritize it
    // so the email contains the exact domain/port the host and participants are actively using
    // Only trusted origins (CORS allow-list) may become the join link in outgoing emails;
    // otherwise any user could make the platform send invites pointing at a phishing site.
    // A wildcard CORS entry ("*" or "*.vercel.app") must NOT make arbitrary origins trusted here:
    // that would let anyone pick the join link again. Only exact CORS_ORIGIN entries count.
    if (clientOrigin && /^https?:\/\//i.test(clientOrigin) && isExactAllowedOrigin(clientOrigin)) {
        return stripTrailingSlashes(clientOrigin);
    }

    // 2. If FRONTEND_URL or APP_URL is configured in server .env (and not an expired ngrok link)
    const envUrl = process.env.FRONTEND_URL || process.env.APP_URL;
    if (envUrl && !envUrl.includes("ngrok-free.dev") && !envUrl.includes("example.com")) {
        return stripTrailingSlashes(envUrl);
    }

    // 3. Fallback to host machine's LAN IP so recipients on local Wi-Fi can access
    const lanIp = getLanIpAddress();
    if (lanIp) {
        return `http://${lanIp}:3000`;
    }

    return "http://localhost:3000";
};

export interface CreateScheduledMeetingInput {
    title: string;
    description?: string;
    scheduledAt: string | Date;
    durationMinutes?: number;
    invitees?: string[] | string;
}

export const createScheduledMeeting = async (
    userId: string,
    userEmail: string,
    userName: string,
    input: CreateScheduledMeetingInput,
    clientOrigin?: string
) => {
    const { title, description, scheduledAt, durationMinutes = 30, invitees = [] } = input;

    if (!title?.trim()) {
        throw new AppError("Meeting title is required.", 400);
    }

    const scheduledDate = new Date(scheduledAt);
    if (Number.isNaN(scheduledDate.getTime())) {
        throw new AppError("Invalid scheduled date and time.", 400);
    }
    // Small grace window for clock skew between client and server
    if (scheduledDate.getTime() < Date.now() - 5 * 60 * 1000) {
        throw new AppError("Scheduled time must be in the future.", 400);
    }

    // Generate clean room code
    const roomCode = `${crypto.randomBytes(4).toString("hex")}-${Date.now().toString(36).slice(-4)}`;

    // Parse and sanitize invitee emails
    let inviteeList: string[] = [];
    if (Array.isArray(invitees)) {
        inviteeList = invitees.map((e) => e.trim().toLowerCase()).filter((e) => EMAIL_REGEX.test(e));
    } else if (typeof invitees === "string") {
        inviteeList = invitees
            .split(",")
            .map((e) => e.trim().toLowerCase())
            .filter((e) => EMAIL_REGEX.test(e));
    }
    inviteeList = Array.from(new Set(inviteeList));
    const MAX_INVITEES = 50;
    if (inviteeList.length > MAX_INVITEES) {
        throw new AppError(`You can invite at most ${MAX_INVITEES} people per meeting.`, 400);
    }

    // Pre-create the Room so it's recognized by signaling
    await prisma.room.create({
        data: {
            code: roomCode,
            hostId: userId,
        },
    });

    // Create the ScheduledMeeting record
    const meeting = await prisma.scheduledMeeting.create({
        data: {
            title: title.trim(),
            description: description?.trim() || null,
            roomCode,
            scheduledAt: scheduledDate,
            durationMinutes: Number(durationMinutes) || 30,
            hostId: userId,
            invitees: inviteeList.join(","),
        },
        include: {
            host: {
                select: {
                    id: true,
                    name: true,
                    email: true,
                },
            },
        },
    });

    // Send email invitations via Nodemailer (using reachable URL)
    const appUrl = resolveAppUrl(clientOrigin);
    const meetingUrl = `${appUrl}/dashboard/room/${roomCode}`;

    let emailsSent = 0;
    if (inviteeList.length > 0) {
        const sendResult = await emailService.sendMeetingInvite({
            to: inviteeList,
            hostName: userName || "SuperCall Host",
            meetingTitle: title.trim(),
            meetingDescription: description?.trim(),
            roomCode,
            scheduledAt: scheduledDate,
            durationMinutes: Number(durationMinutes) || 30,
            meetingUrl,
        });
        emailsSent = sendResult.sent;
    }

    return {
        ...meeting,
        inviteeList,
        emailsSent,
        meetingUrl,
    };
};

export const getScheduledMeetings = async (userId: string, userEmail: string, clientOrigin?: string) => {
    const cleanUserEmail = (userEmail || "").trim().toLowerCase();

    const meetings = await prisma.scheduledMeeting.findMany({
        where: {
            OR: [
                { hostId: userId },
                { invitees: { contains: cleanUserEmail } },
            ],
        },
        orderBy: {
            scheduledAt: "asc",
        },
        include: {
            host: {
                select: {
                    id: true,
                    name: true,
                    email: true,
                },
            },
        },
    });

    const appUrl = resolveAppUrl(clientOrigin);

    // Filter strictly by exact email match to prevent substring collision vulnerabilities (BUG-011)
    return meetings
        .filter((m) => {
            if (m.hostId === userId) return true;
            const list = m.invitees ? m.invitees.split(",").map((e) => e.trim().toLowerCase()) : [];
            return list.includes(cleanUserEmail);
        })
        .map((m) => {
            const inviteeList = m.invitees ? m.invitees.split(",").map((e) => e.trim()).filter(Boolean) : [];
            return {
                ...m,
                inviteeList,
                isHost: m.hostId === userId,
                meetingUrl: `${appUrl}/dashboard/room/${m.roomCode}`,
            };
        });
};

export const deleteScheduledMeeting = async (meetingId: string, userId: string) => {
    const meeting = await prisma.scheduledMeeting.findUnique({
        where: { id: meetingId },
    });

    if (!meeting) {
        throw new AppError("Scheduled meeting not found.", 404);
    }

    if (meeting.hostId !== userId) {
        throw new AppError("Only the meeting host can cancel this scheduled meeting.", 403);
    }

    await prisma.scheduledMeeting.delete({
        where: { id: meetingId },
    });

    // The room was pre-created for this meeting. If nobody ever used it and no other
    // schedule points at it, remove it so the cancelled meeting's code stops working.
    const room = await prisma.room.findUnique({
        where: { code: meeting.roomCode },
        include: { _count: { select: { participants: true, chatMessages: true } } },
    });
    if (room && room.hostId === userId && room._count.participants === 0 && room._count.chatMessages === 0) {
        const otherSchedules = await prisma.scheduledMeeting.count({ where: { roomCode: meeting.roomCode } });
        if (otherSchedules === 0) {
            await prisma.room.delete({ where: { id: room.id } }).catch(() => {});
        }
    }

    return true;
};

export const sendMeetingReminders = async (
    meetingId: string,
    userId: string,
    userName: string,
    clientOrigin?: string
) => {
    const meeting = await prisma.scheduledMeeting.findUnique({
        where: { id: meetingId },
    });

    if (!meeting) {
        throw new AppError("Scheduled meeting not found.", 404);
    }

    if (meeting.hostId !== userId) {
        throw new AppError("Only the meeting host can send reminders.", 403);
    }

    const inviteeList = meeting.invitees ? meeting.invitees.split(",").map((e) => e.trim()).filter(Boolean) : [];
    if (inviteeList.length === 0) {
        return { sent: 0, failed: 0 };
    }

    const appUrl = resolveAppUrl(clientOrigin);
    const meetingUrl = `${appUrl}/dashboard/room/${meeting.roomCode}`;

    return await emailService.sendMeetingInvite({
        to: inviteeList,
        hostName: userName || "SuperCall Host",
        meetingTitle: `Reminder: ${meeting.title}`,
        meetingDescription: meeting.description || undefined,
        roomCode: meeting.roomCode,
        scheduledAt: meeting.scheduledAt,
        durationMinutes: meeting.durationMinutes,
        meetingUrl,
    });
};
