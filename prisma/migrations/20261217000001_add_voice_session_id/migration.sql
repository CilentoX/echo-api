-- Add per-device session identity to voice participants
ALTER TABLE "VoiceParticipantState" ADD COLUMN "sessionId" TEXT;

-- Replace unique (channelId, userId) with unique (channelId, sessionId)
DROP INDEX IF EXISTS "VoiceParticipantState_channelId_userId_key";
CREATE UNIQUE INDEX "VoiceParticipantState_channelId_sessionId_key" ON "VoiceParticipantState"("channelId", "sessionId");

-- Lookup index for multi-device queries by user
CREATE INDEX "VoiceParticipantState_userId_idx" ON "VoiceParticipantState"("userId");
