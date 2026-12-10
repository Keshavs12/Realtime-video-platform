-- These tables were originally created with `prisma db push`, so no earlier migration
-- created them. Without this file, a database built only from migrations (`prisma migrate
-- deploy`, as in the Docker guide) has no EmailOtp / ScheduledMeeting tables, which breaks
-- OTP signup and meeting scheduling.
--
-- Written to be idempotent: on databases where `db push` already created these objects
-- (existing local and production databases) every statement is a no-op.

CREATE TABLE IF NOT EXISTS "public"."EmailOtp" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "otpHash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "password" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastSentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailOtp_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "public"."ScheduledMeeting" (
    "id" TEXT NOT NULL,
    "roomCode" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "scheduledAt" TIMESTAMP(3) NOT NULL,
    "durationMinutes" INTEGER NOT NULL DEFAULT 30,
    "hostId" TEXT NOT NULL,
    "invitees" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScheduledMeeting_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "EmailOtp_email_key" ON "public"."EmailOtp"("email");
CREATE INDEX IF NOT EXISTS "EmailOtp_email_idx" ON "public"."EmailOtp"("email");
CREATE INDEX IF NOT EXISTS "ScheduledMeeting_hostId_scheduledAt_idx" ON "public"."ScheduledMeeting"("hostId", "scheduledAt");
CREATE INDEX IF NOT EXISTS "ScheduledMeeting_roomCode_idx" ON "public"."ScheduledMeeting"("roomCode");
CREATE INDEX IF NOT EXISTS "Room_hostId_idx" ON "public"."Room"("hostId");
CREATE INDEX IF NOT EXISTS "RoomParticipant_roomId_userId_leftAt_idx" ON "public"."RoomParticipant"("roomId", "userId", "leftAt");
CREATE INDEX IF NOT EXISTS "RoomParticipant_userId_joinedAt_idx" ON "public"."RoomParticipant"("userId", "joinedAt");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ScheduledMeeting_hostId_fkey') THEN
        ALTER TABLE "public"."ScheduledMeeting"
            ADD CONSTRAINT "ScheduledMeeting_hostId_fkey" FOREIGN KEY ("hostId")
            REFERENCES "public"."User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;
