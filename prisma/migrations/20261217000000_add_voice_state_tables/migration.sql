-- CreateTable
CREATE TABLE "VoiceParticipantState" (
    "id" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "guildId" TEXT,
    "userId" TEXT NOT NULL,
    "username" TEXT,
    "avatarUrl" TEXT,
    "isMuted" BOOLEAN NOT NULL DEFAULT false,
    "isDeafened" BOOLEAN NOT NULL DEFAULT false,
    "isSpeaking" BOOLEAN NOT NULL DEFAULT false,
    "isScreenSharing" BOOLEAN NOT NULL DEFAULT false,
    "hasCamera" BOOLEAN NOT NULL DEFAULT false,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastHeartbeat" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VoiceParticipantState_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VoiceSignalQueue" (
    "id" TEXT NOT NULL,
    "targetUserId" TEXT NOT NULL,
    "fromUserId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "signal" JSONB NOT NULL,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VoiceSignalQueue_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "VoiceParticipantState_channelId_idx" ON "VoiceParticipantState"("channelId");

-- CreateIndex
CREATE INDEX "VoiceParticipantState_guildId_idx" ON "VoiceParticipantState"("guildId");

-- CreateIndex
CREATE INDEX "VoiceParticipantState_lastHeartbeat_idx" ON "VoiceParticipantState"("lastHeartbeat");

-- CreateIndex
CREATE UNIQUE INDEX "VoiceParticipantState_channelId_userId_key" ON "VoiceParticipantState"("channelId", "userId");

-- CreateIndex
CREATE INDEX "VoiceSignalQueue_targetUserId_timestamp_idx" ON "VoiceSignalQueue"("targetUserId", "timestamp");

-- CreateIndex
CREATE INDEX "VoiceSignalQueue_channelId_idx" ON "VoiceSignalQueue"("channelId");