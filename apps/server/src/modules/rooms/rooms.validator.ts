import { z } from "zod";

export const summarizeMeetingSchema = z.object({
    roomId: z.string().trim().min(1, "Room ID is required").max(100),
    transcriptHistory: z.array(
        z.object({
            speaker: z.string().max(100).optional().default("Speaker"),
            text: z.string().max(2000),
            timestamp: z.number().optional().default(Date.now),
        })
    ).max(500).optional().default([]),
    messages: z.array(
        z.object({
            name: z.string().max(100).optional(),
            message: z.string().max(1000),
            at: z.number().optional().default(Date.now),
        })
    ).max(300).optional().default([]),
    durationSeconds: z.number().nonnegative().optional().default(0),
});

export type SummarizeMeetingInput = z.infer<typeof summarizeMeetingSchema>;

