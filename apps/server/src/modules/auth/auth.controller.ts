/**
 * --------------------------------------------------------------------------
 * Auth Controller
 * --------------------------------------------------------------------------
 *
 * Handles incoming authentication requests. Extracts request data, calls
 * the auth service, and returns the HTTP response. Errors thrown by the
 * service are forwarded to the centralized error handler via asyncHandler.
 * --------------------------------------------------------------------------
 */

import { CookieOptions, Request } from "express";
import * as authService from "./auth.service";
import { asyncHandler } from "../../utils/asyncHandler";

const isProduction = process.env.NODE_ENV === "production";
const sameSiteSetting: "none" | "lax" = (process.env.COOKIE_SAME_SITE as "none" | "lax") || (isProduction ? "none" : "lax");

const REFRESH_COOKIE_OPTIONS: CookieOptions = {
    httpOnly: true,
    secure: isProduction || sameSiteSetting === "none",
    sameSite: sameSiteSetting,
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    path: "/api/v1/auth",
};

/**
 * Browsers that send `X-Auth-Mode: cookie` (the web app) get the refresh token ONLY as the
 * httpOnly cookie, so page scripts (and any XSS) can never read it. Mobile clients, which
 * have no cookie-based flow, keep receiving it in the JSON body.
 */
const bodyRefreshToken = (req: Request, token: string | null): string | null | undefined =>
    req.get("x-auth-mode") === "cookie" ? undefined : token;

export const signup = asyncHandler(async (req, res) => {
    const result = await authService.signup(req.body, req.get("user-agent"));
    res.cookie("refreshToken", result.refreshToken, REFRESH_COOKIE_OPTIONS);
    res.status(201).json({
        success: true,
        message: "User registered successfully.",
        data: {
            user: result.user,
            accessToken: result.accessToken,
            refreshToken: bodyRefreshToken(req, result.refreshToken),
        },
    });
});

export const initiateSignupOtp = asyncHandler(async (req, res) => {
    const result = await authService.initiateSignupOtp(req.body);
    res.status(200).json({
        success: true,
        message: "Verification OTP sent to your email.",
        data: result,
    });
});

export const resendSignupOtp = asyncHandler(async (req, res) => {
    const { email } = req.body;
    const result = await authService.resendSignupOtp(email);
    res.status(200).json({
        success: true,
        message: "A new OTP has been sent to your email.",
        data: result,
    });
});

export const verifySignupOtp = asyncHandler(async (req, res) => {
    const { email, otp } = req.body;
    const result = await authService.verifySignupOtp(email, otp, req.get("user-agent"));

    res.cookie("refreshToken", result.refreshToken, REFRESH_COOKIE_OPTIONS);

    res.status(201).json({
        success: true,
        message: "Account verified and registered successfully.",
        data: {
            user: result.user,
            accessToken: result.accessToken,
            refreshToken: bodyRefreshToken(req, result.refreshToken),
        },
    });
});

export const login = asyncHandler(async (req, res) => {
    const { email, password } = req.body;
    const result = await authService.login(email, password, req.get("user-agent"));

    res.cookie("refreshToken", result.refreshToken, REFRESH_COOKIE_OPTIONS);

    res.status(200).json({
        success: true,
        message: "User logged in successfully.",
        data: {
            user: result.user,
            accessToken: result.accessToken,
            refreshToken: bodyRefreshToken(req, result.refreshToken),
        },
    });
});

export const refreshToken = asyncHandler(async (req, res) => {
    const token = req.cookies?.refreshToken || req.body?.refreshToken;

    if (!token) {
        return res.status(401).json({
            success: false,
            message: "Refresh token required.",
        });
    }

    const data = await authService.refreshToken(token, req.get("user-agent"));

    // null = a parallel request already rotated this token; keep the newer cookie as is.
    if (data.refreshToken) {
        res.cookie("refreshToken", data.refreshToken, REFRESH_COOKIE_OPTIONS);
    }

    res.status(200).json({
        success: true,
        message: "Access token refreshed successfully.",
        data: {
            accessToken: data.accessToken,
            refreshToken: bodyRefreshToken(req, data.refreshToken),
        },
    });
});

export const logout = asyncHandler(async (req, res) => {
    // Revoke via the refresh token so logout still works after the access token expired.
    const token = req.cookies?.refreshToken || req.body?.refreshToken;
    if (token) {
        await authService.logoutByRefreshToken(token);
    }

    res.clearCookie("refreshToken", {
        httpOnly: true,
        secure: isProduction || sameSiteSetting === "none",
        sameSite: sameSiteSetting,
        path: "/api/v1/auth",
    });

    res.status(200).json({
        success: true,
        message: "Logged out successfully.",
    });
});

export const getMe = asyncHandler(async (req, res) => {
    const userId = req.user!.userId;
    const user = await authService.getUserById(userId);

    res.status(200).json({
        success: true,
        user,
        data: { user },
    });
});

export const updateProfile = asyncHandler(async (req, res) => {
    const user = await authService.updateProfile(req.user!.userId, req.body.name);

    res.status(200).json({
        success: true,
        message: "Profile updated successfully.",
        data: user,
    });
});

export const changePassword = asyncHandler(async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    await authService.changePassword(req.user!.userId, currentPassword, newPassword, req.user!.sid);

    res.status(200).json({
        success: true,
        message: "Password changed successfully.",
    });
});