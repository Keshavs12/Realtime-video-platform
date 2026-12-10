import rateLimit from "express-rate-limit";

export const authRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 60, // 60 requests per window per IP
    standardHeaders: true,
    legacyHeaders: false,
    // Default key is req.ip, which honours `trust proxy` and cannot be spoofed via X-Forwarded-For.
    message: {
        success: false,
        message: "Too many attempts from this IP address. Please try again after a few minutes.",
    },
});


// Limiter for endpoints that send email or call paid third-party APIs.
export const costlyActionRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        message: "Too many requests. Please try again after a few minutes.",
    },
});

// ICE server lookups happen once per call join; generous but bounded.
export const iceServersRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: "Too many requests. Please try again later." },
});
