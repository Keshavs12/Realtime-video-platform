import { Router } from "express";
import { authenticate } from "../auth/auth.middleware";
import {
    createMeeting,
    getMeetings,
    deleteMeeting,
    sendReminders,
} from "./schedule.controller";
import { validate } from "../../middleware/validate";
import { createMeetingSchema } from "./schedule.validator";
import { costlyActionRateLimiter } from "../../middleware/rateLimit";

const scheduleRouter = Router();

scheduleRouter.use(authenticate);

scheduleRouter.post("/", costlyActionRateLimiter, validate(createMeetingSchema), createMeeting);
scheduleRouter.get("/", getMeetings);
scheduleRouter.delete("/:id", deleteMeeting);
scheduleRouter.post("/:id/reminders", costlyActionRateLimiter, sendReminders);

export default scheduleRouter;
