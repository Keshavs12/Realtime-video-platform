/**
 * --------------------------------------------------------------------------
 * Auth Service
 * --------------------------------------------------------------------------
 *
 * This file contains all authentication business logic.
 *
 * Responsibilities:
 * - Register new users.
 * - Verify user credentials.
 * - Hash passwords using bcrypt.
 * - Generate JWT access tokens.
 * - Generate refresh tokens.
 * - Handle authentication workflows.
 *
 * Note:
 * This layer should never know anything about HTTP requests or responses.
 * It only focuses on business rules.
 * --------------------------------------------------------------------------
 */

/**
 * --------------------------------------------------------------------------
 * Auth Service
 * --------------------------------------------------------------------------
 *
 * Contains authentication business logic.
 */
import crypto from "node:crypto";
import { prisma } from "../../config/prisma";
import { hashPassword } from "../../utils/bcrypt";
import * as bcrypt from "bcrypt";
import { generateAccessToken, generateRefreshToken, verifyRefreshToken } from "../../utils/jwt";
import { AppError } from "../../utils/AppError";
import { emailService } from "../../services/email.service";
import { logger } from "../../utils/logger";

// Real bcrypt hash of a random secret (generated once at startup), compared against for unknown
// emails so login response time doesn't reveal whether an account exists.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), 10);

export const hashToken = (token: string): string => {
    return crypto.createHash("sha256").update(token).digest("hex");
};

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
// A just-rotated token may still arrive from a parallel request (two tabs refreshing at once).
const ROTATION_GRACE_MS = 60 * 1000;

const tokenExpiry = (refreshToken: string): Date => {
    const exp = verifyRefreshToken(refreshToken).exp;
    return exp ? new Date(exp * 1000) : new Date(Date.now() + SEVEN_DAYS_MS);
};

/** Starts a new device session and returns its first access + refresh token pair. */
const issueSessionTokens = async (
    user: { id: string; name: string; email: string },
    userAgent?: string
) => {
    const sid = crypto.randomUUID();
    const payload = { userId: user.id, name: user.name, email: user.email, sid };
    const accessToken = generateAccessToken(payload);
    const refreshToken = generateRefreshToken(payload);

    await prisma.session.create({
        data: {
            id: sid,
            userId: user.id,
            refreshTokenHash: hashToken(refreshToken),
            expiresAt: tokenExpiry(refreshToken),
            userAgent: userAgent?.slice(0, 255) || null,
        },
    });

    // Housekeeping: drop this user's expired sessions and long-revoked ones.
    await prisma.session
        .deleteMany({
            where: {
                userId: user.id,
                OR: [{ expiresAt: { lt: new Date() } }, { revokedAt: { lt: new Date(Date.now() - SEVEN_DAYS_MS) } }],
            },
        })
        .catch(() => {});

    return { accessToken, refreshToken };
};

export const timingSafeMatch = (a: string, b: string): boolean => {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
};

interface SignupPayload {
    name: string;
    email: string;
    password: string;
}

export const signup = async (data: SignupPayload, userAgent?: string) => {
    const name = data.name.trim();
    const email = data.email.trim().toLowerCase();
    const { password } = data;
    const hashedPassword = await hashPassword(password);

    const existingUser = await prisma.user.findUnique({
        where: {
            email,
        },
    });

    if (existingUser) {
        throw new AppError("Email already registered.", 409);
    }

    const user = await prisma.user.create({
        data: {
            name,
            email,
            password: hashedPassword,
        },
        select: {
            id: true,
            name: true,
            email: true,
            createdAt: true,
        },
    });

    const { accessToken, refreshToken } = await issueSessionTokens(user, userAgent);

    return {
        user,
        accessToken,
        refreshToken,
    };
};

export const login = async (email: string, password: string, userAgent?: string) => {
    const cleanEmail = email.trim().toLowerCase();
    const user = await prisma.user.findUnique({
        where: {
            email: cleanEmail,
        },
    });

    if (!user) {
        // Run bcrypt anyway so response time doesn't reveal whether the email is registered.
        await comparePassword(password, DUMMY_PASSWORD_HASH);
        throw new AppError("Invalid email or password.", 401);
    }

    const isPasswordValid = await comparePassword(password, user.password);

    if (!isPasswordValid) {
        throw new AppError("Invalid email or password.", 401);
    }

    const { accessToken, refreshToken } = await issueSessionTokens(user, userAgent);

    return {
        user: {
            id: user.id,
            name: user.name,
            email: user.email,
        },
        accessToken,
        refreshToken,
    };

}

/**
 * Revokes the session that owns this refresh token. Invalid/expired tokens are ignored
 * so logout always succeeds from the client's point of view.
 */
export const logoutByRefreshToken = async (token: string) => {
    let payload;
    try {
        payload = verifyRefreshToken(token);
    } catch {
        return;
    }
    if (payload.sid) {
        await prisma.session.updateMany({
            where: { id: payload.sid, userId: payload.userId, revokedAt: null },
            data: { revokedAt: new Date() },
        });
        return;
    }
    // Legacy single-slot token
    await prisma.user.updateMany({
        where: { id: payload.userId, refreshToken: hashToken(token) },
        data: { refreshToken: null },
    });
};

export const logout = async (userId: string) => {
    await prisma.user.update({
        where: {
            id: userId,
        },
        data: {
            refreshToken: null,
        },
    });
};

export const comparePassword = async (
    plainPassword: string,
    hashedPassword: string
) => {
    return bcrypt.compare(plainPassword, hashedPassword);
};

export const refreshToken = async (token: string, userAgent?: string) => {
    let payload;
    try {
        payload = verifyRefreshToken(token);
    } catch {
        throw new AppError("Invalid or expired refresh token.", 401);
    }

    const user = await prisma.user.findUnique({ where: { id: payload.userId } });
    if (!user) {
        throw new AppError("Invalid refresh token.", 401);
    }
    const tokenHash = hashToken(token);

    // Tokens issued before per-device sessions existed: accept once (if still the user's
    // current legacy token) and move the device onto a real session.
    if (!payload.sid) {
        const isLegacyValid =
            user.refreshToken?.length === 64 && timingSafeMatch(user.refreshToken, tokenHash);
        if (!isLegacyValid) {
            throw new AppError("Invalid refresh token.", 401);
        }
        await prisma.user.update({ where: { id: user.id }, data: { refreshToken: null } });
        return issueSessionTokens(user, userAgent);
    }

    const session = await prisma.session.findUnique({ where: { id: payload.sid } });
    if (!session || session.userId !== user.id || session.revokedAt || session.expiresAt < new Date()) {
        throw new AppError("Session expired. Please log in again.", 401);
    }

    const tokenPayload = { userId: user.id, name: user.name, email: user.email, sid: session.id };

    if (timingSafeMatch(session.refreshTokenHash, tokenHash)) {
        // Normal rotation: compare-and-swap on the current hash so two parallel refreshes
        // can't both rotate from the same token.
        const newRefreshToken = generateRefreshToken(tokenPayload);
        const swapped = await prisma.session.updateMany({
            where: { id: session.id, refreshTokenHash: session.refreshTokenHash },
            data: {
                refreshTokenHash: hashToken(newRefreshToken),
                previousTokenHash: session.refreshTokenHash,
                rotatedAt: new Date(),
                lastUsedAt: new Date(),
                expiresAt: tokenExpiry(newRefreshToken),
            },
        });
        if (swapped.count === 1) {
            return { accessToken: generateAccessToken(tokenPayload), refreshToken: newRefreshToken };
        }
        // Lost the race to a parallel refresh: fall through to the grace check below.
        const latest = await prisma.session.findUnique({ where: { id: session.id } });
        if (latest) Object.assign(session, latest);
    }

    const withinGrace =
        session.previousTokenHash !== null &&
        timingSafeMatch(session.previousTokenHash, tokenHash) &&
        Date.now() - session.rotatedAt.getTime() < ROTATION_GRACE_MS;
    if (withinGrace) {
        // A parallel request already rotated this token. Give a fresh access token but no new
        // refresh token: the client keeps the newer one it (or its cookie jar) already received.
        return { accessToken: generateAccessToken(tokenPayload), refreshToken: null };
    }

    // An old, already-rotated token was replayed: likely stolen. Kill this session only.
    await prisma.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
    logger.warn({ userId: user.id, sessionId: session.id }, "[Auth] Refresh token reuse detected; session revoked");
    throw new AppError("Session expired. Please log in again.", 401);
};

export const updateProfile = async (userId: string, name: string) => {
    const user = await prisma.user.update({
        where: { id: userId },
        data: { name },
        select: {
            id: true,
            name: true,
            email: true,
        },
    });

    return user;
};

export const changePassword = async (
    userId: string,
    currentPassword: string,
    newPassword: string,
    currentSessionId?: string
) => {
    const user = await prisma.user.findUnique({ where: { id: userId } });

    if (!user) {
        throw new AppError("User not found.", 404);
    }

    const isCurrentPasswordValid = await comparePassword(currentPassword, user.password);
    if (!isCurrentPasswordValid) {
        // 400, not 401: a 401 would make clients treat it as an expired access token and refresh.
        throw new AppError("Current password is incorrect.", 400);
    }

    const hashedPassword = await hashPassword(newPassword);

    // Revoke the stored refresh token so other sessions (e.g. a stolen token) stop working.
    await prisma.user.update({
        where: { id: userId },
        data: { password: hashedPassword, refreshToken: null },
    });
    // Sign out every other device (e.g. one holding a stolen token); keep the current one.
    await prisma.session.updateMany({
        where: { userId, revokedAt: null, ...(currentSessionId ? { id: { not: currentSessionId } } : {}) },
        data: { revokedAt: new Date() },
    });
};

export const getUserById = async (userId: string) => {
    const user = await prisma.user.findUnique({
        where: {
            id: userId,
        },
        select: {
            id: true,
            name: true,
            email: true,
        },
    });

    if (!user) {
        throw new AppError("User not found.", 404);
    }

    return user;
};

const cleanupExpiredOtps = async () => {
    try {
        await prisma.emailOtp.deleteMany({
            where: {
                expiresAt: { lt: new Date() },
            },
        });
    } catch {
        // silent background cleanup
    }
};

export const initiateSignupOtp = async (data: SignupPayload) => {
    const name = data.name.trim();
    const email = data.email.trim().toLowerCase();
    const { password } = data;

    // Prune stale expired records in the background
    await cleanupExpiredOtps();

    const existingUser = await prisma.user.findUnique({
        where: { email },
    });

    if (existingUser) {
        throw new AppError("Email already registered. Please log in.", 409);
    }

    // Server-side Cooldown Check: Minimum 60 seconds between OTP requests per email
    const existingOtp = await prisma.emailOtp.findUnique({
        where: { email },
    });

    if (existingOtp) {
        const timeSinceLastSent = (Date.now() - existingOtp.lastSentAt.getTime()) / 1000;
        if (timeSinceLastSent < 60) {
            const waitSeconds = Math.ceil(60 - timeSinceLastSent);
            throw new AppError(
                `Please wait ${waitSeconds} seconds before requesting a new verification code.`,
                429
            );
        }
    }

    const hashedPassword = await hashPassword(password);
    const otp = crypto.randomInt(100000, 999999).toString();
    const otpHash = hashToken(otp); // Store SHA-256 hash instead of plaintext
    const expiresInSeconds = 15 * 60; // 15 minutes
    const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);

    await prisma.emailOtp.upsert({
        where: { email },
        update: {
            otpHash,
            name,
            password: hashedPassword,
            attempts: 0, // Reset attempt counter
            lastSentAt: new Date(),
            expiresAt,
        },
        create: {
            email,
            otpHash,
            name,
            password: hashedPassword,
            attempts: 0,
            lastSentAt: new Date(),
            expiresAt,
        },
    });

    const emailSent = await emailService.sendSignupOtp({ to: email, name, otp });

    if (!emailSent && process.env.NODE_ENV === "production") {
        if (!emailService.isConfigured()) {
            throw new AppError(
                "Email service is not configured on the backend server. Please configure GMAIL_RELAY_URL or RESEND_API_KEY in Render Environment Variables.",
                503
            );
        }
        // Provider error details go to the server log only; clients get a generic message.
        logger.error({ providerError: emailService.getLastError() }, "[Auth] OTP email delivery failed");
        throw new AppError(
            "Failed to deliver verification code to your email. Please check your email address or mail service configuration.",
            502
        );
    }

    return {
        email,
        expiresInSeconds,
        emailDelivered: emailSent,
    };
};

export const resendSignupOtp = async (rawEmail: string) => {
    const email = rawEmail.trim().toLowerCase();
    await cleanupExpiredOtps();

    const existingOtp = await prisma.emailOtp.findUnique({
        where: { email },
    });

    if (!existingOtp) {
        throw new AppError("No pending registration found for this email. Please sign up again.", 404);
    }

    // Server-side Cooldown Check: Minimum 60 seconds
    const timeSinceLastSent = (Date.now() - existingOtp.lastSentAt.getTime()) / 1000;
    if (timeSinceLastSent < 60) {
        const waitSeconds = Math.ceil(60 - timeSinceLastSent);
        throw new AppError(
            `Please wait ${waitSeconds} seconds before requesting a new verification code.`,
            429
        );
    }

    const otp = crypto.randomInt(100000, 999999).toString();
    const otpHash = hashToken(otp);
    const expiresInSeconds = 15 * 60; // 15 minutes
    const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);

    await prisma.emailOtp.update({
        where: { email },
        data: {
            otpHash,
            // attempts are NOT reset: resending must not grant fresh guesses
            lastSentAt: new Date(),
            expiresAt,
        },
    });

    const emailSent = await emailService.sendSignupOtp({ to: email, name: existingOtp.name, otp });

    if (!emailSent && process.env.NODE_ENV === "production") {
        if (!emailService.isConfigured()) {
            throw new AppError(
                "Email service is not configured on the backend server. Please configure GMAIL_RELAY_URL or RESEND_API_KEY in Render Environment Variables.",
                503
            );
        }
        // Provider error details go to the server log only; clients get a generic message.
        logger.error({ providerError: emailService.getLastError() }, "[Auth] OTP email delivery failed");
        throw new AppError(
            "Failed to deliver verification code to your email. Please check your email address or mail service configuration.",
            502
        );
    }

    return {
        email,
        expiresInSeconds,
        emailDelivered: emailSent,
    };
};

export const verifySignupOtp = async (rawEmail: string, otp: string, userAgent?: string) => {
    const email = rawEmail.trim().toLowerCase();
    await cleanupExpiredOtps();

    const record = await prisma.emailOtp.findUnique({
        where: { email },
    });

    if (!record) {
        throw new AppError("No pending registration found or verification code has expired. Please sign up again.", 400);
    }

    // Check expiry
    if (new Date() > record.expiresAt) {
        await prisma.emailOtp.delete({ where: { email } }).catch(() => {});
        throw new AppError("Verification code has expired. Please request a new code.", 400);
    }

    // Brute-force limit (max 5 attempts). The attempt is reserved atomically BEFORE comparing,
    // so parallel guesses cannot all slip through on the same counter value.
    const MAX_ATTEMPTS = 5;
    const reserved = await prisma.emailOtp.updateMany({
        where: { email, attempts: { lt: MAX_ATTEMPTS } },
        data: { attempts: { increment: 1 } },
    });
    if (reserved.count === 0) {
        await prisma.emailOtp.delete({ where: { email } }).catch(() => {});
        throw new AppError("Too many failed attempts. For security, this verification code has been revoked. Please request a new one.", 429);
    }

    // Timing-safe cryptographic comparison using SHA-256 hashes
    const inputHash = hashToken(otp.trim());
    const isMatch = timingSafeMatch(inputHash, record.otpHash);

    if (!isMatch) {
        const currentAttempts = record.attempts + 1;
        const remainingAttempts = MAX_ATTEMPTS - currentAttempts;

        if (remainingAttempts <= 0) {
            await prisma.emailOtp.delete({ where: { email } }).catch(() => {});
            throw new AppError("Too many failed attempts. For security, this verification code has been revoked. Please request a new one.", 429);
        }

        throw new AppError(
            `Invalid verification code. ${remainingAttempts} attempt${remainingAttempts === 1 ? "" : "s"} remaining before code is locked.`,
            400
        );
    }

    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (existingUser) {
        await prisma.emailOtp.delete({ where: { email } }).catch(() => {});
        throw new AppError("Email already registered. Please log in.", 409);
    }

    let user;
    try {
        user = await prisma.user.create({
            data: {
                name: record.name,
                email: record.email,
                password: record.password,
            },
            select: {
                id: true,
                name: true,
                email: true,
                createdAt: true,
            },
        });
    } catch (err: any) {
        // Two concurrent verifies with the correct code: the second hits the unique email index.
        if (err?.code === "P2002") {
            throw new AppError("Email already registered. Please log in.", 409);
        }
        throw err;
    }

    await prisma.emailOtp.delete({ where: { email } }).catch(() => {});

    const { accessToken, refreshToken } = await issueSessionTokens(user, userAgent);

    return {
        user,
        accessToken,
        refreshToken,
    };
};

