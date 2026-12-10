/**
 * --------------------------------------------------------------------------
 * Auth Routes
 * --------------------------------------------------------------------------
 *
 * This file defines all authentication-related API endpoints.
 *
 * Responsibilities:
 * - Map HTTP routes to controller methods.
 * - Register authentication endpoints.
 * - Keep routing logic separate from business logic.
 *
 * Example Routes:
 * - POST /api/v1/auth/signup
 * - POST /api/v1/auth/login
 * - POST /api/v1/auth/refresh
 * - GET  /api/v1/auth/me
 *
 * Note:
 * Do NOT write business logic in this file.
 * This file should only connect routes with controllers.
 * --------------------------------------------------------------------------
/**
 * --------------------------------------------------------------------------
 * Auth Routes
 * --------------------------------------------------------------------------
 *
 * This file defines all authentication-related API endpoints.
 * It maps HTTP routes to controller methods.
 */

import { Router } from "express";
import {
    signup,
    initiateSignupOtp,
    resendSignupOtp,
    verifySignupOtp,
    login,
    refreshToken,
    logout,
    getMe,
    updateProfile,
    changePassword,
} from "./auth.controller";
import { authenticate } from "./auth.middleware";
import { validate } from "../../middleware/validate";
import { authRateLimiter } from "../../middleware/rateLimit";
import {
    signupSchema,
    loginSchema,
    updateProfileSchema,
    changePasswordSchema,
    sendOtpSchema,
    verifyOtpSchema,
    resendOtpSchema,
} from "./auth.validator";

import { csrfProtection } from "../../middleware/csrf";

const authRouter = Router();

// POST /api/v1/auth/signup (Direct signup fallback)
// Disabled in production: it skips email verification, so anyone could register any address.
if (process.env.NODE_ENV !== "production") {
    authRouter.post("/signup", authRateLimiter, validate(signupSchema), signup);
}

// OTP-Based Registration Flow
authRouter.post("/send-otp", authRateLimiter, validate(sendOtpSchema), initiateSignupOtp);
authRouter.post("/resend-otp", authRateLimiter, validate(resendOtpSchema), resendSignupOtp);
authRouter.post("/verify-otp", authRateLimiter, validate(verifyOtpSchema), verifySignupOtp);

// login /api/v1/auth/login
authRouter.post("/login", authRateLimiter, validate(loginSchema), login);
authRouter.post("/refresh", csrfProtection, refreshToken);
// No `authenticate`: logout must work after the access token has expired (it uses the refresh token).
authRouter.post("/logout", csrfProtection, logout);

authRouter.get("/me", authenticate, getMe);
authRouter.patch("/me", authenticate, validate(updateProfileSchema), updateProfile);
authRouter.patch("/me/password", authenticate, validate(changePasswordSchema), changePassword);
export default authRouter;