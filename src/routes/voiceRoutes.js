import { AccessToken, WebhookReceiver } from 'livekit-server-sdk'
import { authenticate } from '../plugins/auth.js'
import { getMatrixClient } from '../lib/matrix/client.js'
import { prisma } from '../db.js'

/**
 * SSE clients em memória (conexões por processo).
 * Estado de voz e sinalização persistidos no PostgreSQL via Prisma.
 */
const channelSseClients = new Map()
const guildSseClients = new Map()
// Cache em memória para lookup rápido durante webhook (< 1ms)
const channelGuild = new Map()

const HEARTBEAT_TIMEOUT_MS = 10000 // 10s sem heartbeat remove o participante

function normalizeChannelId(id) {
  if (!id) return ''
  try {
    return decodeURIComponent(id).trim()
  } catch {
    return String(id).trim()
  }
}

/**
 * Transmite evento em tempo real via Server-Sent Events (SSE) para todos os clientes do canal.
 */
function broadcastChannelEvent(channelId, eventName, data, excludeUserId = null) {
  const normId = normalizeChannelId(channelId)
  const clients = channelSseClients.get(normId)
  if (!clients) return
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`
  for (const [userId, client] of clients.entries()) {
    if (excludeUserId && userId === excludeUserId) continue
    try {
      client.reply.raw.write(payload)
    } catch {
      clients.delete(userId)
    }
  }
}

function rememberChannelGuild(channelId, guildId) {
  const normId = normalizeChannelId(channelId)
  if (!normId) return
  if (guildId) channelGuild.set(normId, normalizeChannelId(guildId))
}

/**
 * Envia evento instantâneo via SSE diretamente ao usuário de destino (<20ms).
 */
function sendUserEvent(targetUserId, eventName, data) {
  let delivered = false
  const targetNorm = targetUserId ? String(targetUserId).toLowerCase() : ''
  for (const clients of channelSseClients.values()) {
    let client = clients.get(targetUserId)
    if (!client && targetNorm) {
      for (const [uid, c] of clients.entries()) {
        if (String(uid).toLowerCase() === targetNorm) {
          client = c
          break
        }
      }
    }
    if (client) {
      try {
        client.reply.raw.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`)
        delivered = true
      } catch {
        clients.delete(targetUserId)
      }
    }
  }
  return delivered
}

/**
 * Remove participantes inativos de um canal (Prisma).
 */
async function pruneStaleParticipants(channelId) {
  const normId = normalizeChannelId(channelId)
  if (!normId) return

  const cutoff = new Date(Date.now() - HEARTBEAT_TIMEOUT_MS)
  const stale = await prisma.voiceParticipantState.findMany({
    where: {
      channelId: normId,
      lastHeartbeat: { lt: cutoff },
    },
  })

  if (stale.length === 0) return

  await prisma.voiceParticipantState.deleteMany({
    where: {
      channelId: normId,
      lastHeartbeat: { lt: cutoff },
    },
  })

  const guildId = stale[0]?.guildId
  if (guildId) {
    await broadcastGuildVoiceState(guildId)
  }
}

/**
 * Remove participantes inativos de todos os canais (Prisma).
 */
async function pruneAllStaleParticipants() {
  const cutoff = new Date(Date.now() - HEARTBEAT_TIMEOUT_MS)

  const stale = await prisma.voiceParticipantState.findMany({
    where: {
      lastHeartbeat: { lt: cutoff },
    },
  })

  if (stale.length === 0) return

  const affectedGuilds = new Set()
  const affectedChannels = new Set()

  for (const p of stale) {
    if (p.guildId) affectedGuilds.add(p.guildId)
    affectedChannels.add(p.channelId)
  }

  await prisma.voiceParticipantState.deleteMany({
    where: {
      lastHeartbeat: { lt: cutoff },
    },
  })

  // Broadcast participant_left para cada canal afetado
  for (const channelId of affectedChannels) {
    const remaining = await getChannelParticipants(channelId)
    broadcastChannelEvent(channelId, 'participants', remaining)
  }

  for (const guildId of affectedGuilds) {
    await broadcastGuildVoiceState(guildId)
  }
}

/**
 * Limpeza periódica em segundo plano (a cada 4s).
 */
const backgroundPruner = setInterval(() => {
  pruneAllStaleParticipants().catch((err) => {
    console.error('[voiceRoutes] Erro ao limpar participantes inativos:', err)
  })
}, 4000)
if (typeof backgroundPruner.unref === 'function') {
  backgroundPruner.unref()
}

/**
 * Coleta participantes ativos de um canal (Prisma).
 */
async function getChannelParticipants(channelId) {
  const normId = normalizeChannelId(channelId)
  const participants = await prisma.voiceParticipantState.findMany({
    where: { channelId: normId },
    orderBy: { joinedAt: 'asc' },
  })

  return participants.map((p) => ({
    userId: p.userId,
    username: p.username,
    avatarUrl: p.avatarUrl,
    isMuted: Boolean(p.isMuted),
    isDeafened: Boolean(p.isDeafened),
    isSpeaking: (p.isMuted || p.isDeafened) ? false : Boolean(p.isSpeaking),
    isScreenSharing: Boolean(p.isScreenSharing),
    hasCamera: Boolean(p.hasCamera),
  }))
}

/**
 * Coleta snapshot de canais com participantes ativos para uma guilda (Prisma).
 */
async function getGuildVoiceStateData(guildId) {
  const normGuildId = guildId ? normalizeChannelId(guildId) : ''

  // Buscar todos os canais da guilda
  const channels = await prisma.channelProfile.findMany({
    where: { guildId: normGuildId },
    select: { matrixRoomId: true },
  })

  const channelIds = channels.map((c) => c.matrixRoomId)

  // Buscar participantes em todos esses canais
  const participants = await prisma.voiceParticipantState.findMany({
    where: {
      channelId: { in: channelIds },
    },
    orderBy: { joinedAt: 'asc' },
  })

  // Agrupar por canal
  const channelsData = {}
  for (const p of participants) {
    const isUserMuted = Boolean(p.isMuted || p.isDeafened)
    const participantData = {
      userId: p.userId,
      username: p.username,
      avatarUrl: p.avatarUrl,
      isMuted: Boolean(p.isMuted),
      isDeafened: Boolean(p.isDeafened),
      isSpeaking: isUserMuted ? false : Boolean(p.isSpeaking),
      isScreenSharing: Boolean(p.isScreenSharing),
      hasCamera: Boolean(p.hasCamera),
    }

    if (!channelsData[p.channelId]) {
      channelsData[p.channelId] = []
    }
    channelsData[p.channelId].push(participantData)
  }

  return { guildId: normGuildId, channels: channelsData }
}

/**
 * Transmite o snapshot atualizado de voz da guilda para todos os ouvintes via SSE.
 */
async function broadcastGuildVoiceState(guildId) {
  if (!guildId) return
  const normGuildId = normalizeChannelId(guildId)
  const clients = guildSseClients.get(normGuildId)
  if (!clients || clients.size === 0) return

  const data = await getGuildVoiceStateData(normGuildId)
  const payload = `event: voice_state\ndata: ${JSON.stringify(data)}\n\n`

  for (const [userId, client] of clients.entries()) {
    try {
      client.reply.raw.write(payload)
    } catch {
      clients.delete(userId)
    }
  }
}

/**
 * Remove usuário de todos os canais (Prisma).
 */
async function removeUserFromAllChannels(userId) {
  const participations = await prisma.voiceParticipantState.findMany({
    where: { userId },
  })

  if (participations.length === 0) return

  const affectedGuilds = new Set()
  const affectedChannels = new Set()

  for (const p of participations) {
    if (p.guildId) affectedGuilds.add(p.guildId)
    affectedChannels.add(p.channelId)
  }

  await prisma.voiceParticipantState.deleteMany({
    where: { userId },
  })

  // Broadcast participant_left e participants atualizado
  for (const channelId of affectedChannels) {
    const remaining = await getChannelParticipants(channelId)
    broadcastChannelEvent(channelId, 'participants', remaining)
    broadcastChannelEvent(channelId, 'participant_left', { userId, channelId })
  }

  for (const guildId of affectedGuilds) {
    await broadcastGuildVoiceState(guildId)
  }
}

/**
 * Limpa canais temporários (temp-voice-*) quando ficam vazios.
 */
async function cleanupTempChannelIfEmpty(channelId, lastUserId) {
  if (!channelId || !channelId.startsWith('temp-voice-')) return

  const remaining = await getChannelParticipants(channelId)
  if (remaining.length > 0) return

  // Canal temporário vazio: deleta no Matrix homeserver
  if (!lastUserId) return
  try {
    const matrixClient = getMatrixClient(lastUserId, undefined, undefined)
    if (matrixClient && typeof matrixClient.leave === 'function') {
      await matrixClient.leave(channelId).catch(() => {})
    }
  } catch {}
}

export function registerVoiceRoutes(app) {
  /**
   * POST /api/channels/:channelId/voice/join
   * Entra em uma sala de voz (Prisma).
   */
  app.post(
    '/api/channels/:channelId/voice/join',
    { preHandler: authenticate },
    async (request, reply) => {
      const channelId = normalizeChannelId(request.params.channelId)
      const userId = request.user.userId
      const { guildId, username, avatarUrl, isMuted, isDeafened, isScreenSharing, hasCamera } = request.body || {}

      if (!channelId) {
        return reply.code(400).send({ error: 'channelId é obrigatório' })
      }

      // Remove de outros canais anteriores
      await removeUserFromAllChannels(userId)

      rememberChannelGuild(channelId, guildId)

      // Upsert no Prisma
      await prisma.voiceParticipantState.upsert({
        where: {
          channelId_userId: { channelId, userId },
        },
        update: {
          username: username || userId.replace(/^@/, '').split(':')[0],
          avatarUrl: avatarUrl || null,
          guildId: guildId ? normalizeChannelId(guildId) : null,
          isMuted: Boolean(isMuted),
          isDeafened: Boolean(isDeafened),
          isSpeaking: false,
          isScreenSharing: Boolean(isScreenSharing),
          hasCamera: Boolean(hasCamera),
          lastHeartbeat: new Date(),
        },
        create: {
          channelId,
          userId,
          username: username || userId.replace(/^@/, '').split(':')[0],
          avatarUrl: avatarUrl || null,
          guildId: guildId ? normalizeChannelId(guildId) : null,
          isMuted: Boolean(isMuted),
          isDeafened: Boolean(isDeafened),
          isSpeaking: false,
          isScreenSharing: Boolean(isScreenSharing),
          hasCamera: Boolean(hasCamera),
        },
      })

      await pruneStaleParticipants(channelId)

      const participants = await getChannelParticipants(channelId)

      // Difunde imediatamente a entrada do participante para todos os peers conectados no canal via SSE
      broadcastChannelEvent(channelId, 'participants', participants, userId)

      // Difunde o novo estado de voz para todos os ouvintes da guilda via SSE
      if (guildId) {
        await broadcastGuildVoiceState(guildId)
      }

      return reply.code(200).send({ success: true, channelId, myUserId: userId, participants })
    }
  )

  /**
   * POST /api/channels/:channelId/voice/heartbeat
   * Atualiza keep-alive e status de fala/mudo do participante (Prisma).
   */
  app.post(
    '/api/channels/:channelId/voice/heartbeat',
    { preHandler: authenticate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const channelId = normalizeChannelId(request.params.channelId)
      const userId = request.user.userId
      const { isSpeaking, isMuted, isDeafened, isScreenSharing, hasCamera, guildId, username, avatarUrl } = request.body || {}

      rememberChannelGuild(channelId, guildId)

      await pruneStaleParticipants(channelId)

      const existing = await prisma.voiceParticipantState.findUnique({
        where: { channelId_userId: { channelId, userId } },
      })

      if (!existing) {
        // Criar novo registro se não existe
        await prisma.voiceParticipantState.create({
          data: {
            channelId,
            userId,
            username: username || userId.replace(/^@/, '').split(':')[0],
            avatarUrl: avatarUrl || null,
            guildId: guildId ? normalizeChannelId(guildId) : null,
            isMuted: Boolean(isMuted),
            isDeafened: Boolean(isDeafened),
            isSpeaking: Boolean(isSpeaking),
            isScreenSharing: Boolean(isScreenSharing),
            hasCamera: Boolean(hasCamera),
          },
        })
      } else {
        const effectiveMuted = typeof isMuted === 'boolean' ? isMuted : existing.isMuted
        const effectiveDeafened = typeof isDeafened === 'boolean' ? isDeafened : existing.isDeafened
        const rawSpeaking = typeof isSpeaking === 'boolean' ? isSpeaking : existing.isSpeaking
        const effectiveSpeaking = (effectiveMuted || effectiveDeafened) ? false : rawSpeaking

        const stateChanged =
          existing.isSpeaking !== effectiveSpeaking ||
          existing.isMuted !== effectiveMuted ||
          existing.isDeafened !== effectiveDeafened ||
          (typeof isScreenSharing === 'boolean' && existing.isScreenSharing !== isScreenSharing) ||
          (typeof hasCamera === 'boolean' && existing.hasCamera !== hasCamera)

        await prisma.voiceParticipantState.update({
          where: { channelId_userId: { channelId, userId } },
          data: {
            isSpeaking: effectiveSpeaking,
            isMuted: effectiveMuted,
            isDeafened: effectiveDeafened,
            isScreenSharing: typeof isScreenSharing === 'boolean' ? isScreenSharing : existing.isScreenSharing,
            hasCamera: typeof hasCamera === 'boolean' ? hasCamera : existing.hasCamera,
            guildId: guildId && !existing.guildId ? normalizeChannelId(guildId) : existing.guildId,
            username: username && existing.username === userId.replace(/^@/, '').split(':')[0] ? username : existing.username,
            avatarUrl: avatarUrl && !existing.avatarUrl ? avatarUrl : existing.avatarUrl,
            lastHeartbeat: new Date(),
          },
        })

        if (stateChanged && existing.guildId) {
          await broadcastGuildVoiceState(existing.guildId)
        }
      }

      const participants = await getChannelParticipants(channelId)
      const curP = await prisma.voiceParticipantState.findUnique({
        where: { channelId_userId: { channelId, userId } },
      })

      // Difunde atualizações de estado (mudo, fala, tela, câmera) em tempo real via SSE
      broadcastChannelEvent(channelId, 'participant_updated', {
        userId,
        isSpeaking: (curP?.isMuted || curP?.isDeafened) ? false : (typeof isSpeaking === 'boolean' ? isSpeaking : curP?.isSpeaking),
        isMuted: curP ? curP.isMuted : (typeof isMuted === 'boolean' ? isMuted : undefined),
        isDeafened: curP ? curP.isDeafened : (typeof isDeafened === 'boolean' ? isDeafened : undefined),
        isScreenSharing: curP ? curP.isScreenSharing : (typeof isScreenSharing === 'boolean' ? isScreenSharing : undefined),
        hasCamera: curP ? curP.hasCamera : (typeof hasCamera === 'boolean' ? hasCamera : undefined),
      }, userId)

      return reply.code(200).send({ channelId, myUserId: userId, participants })
    }
  )

  /**
   * POST /api/channels/:channelId/voice/leave
   * Sai da sala de voz (Prisma).
   */
  app.post(
    '/api/channels/:channelId/voice/leave',
    { preHandler: authenticate },
    async (request, reply) => {
      const rawChannelId = request.params.channelId
      const channelId = rawChannelId ? normalizeChannelId(rawChannelId) : null
      const userId = request.user.userId

      if (channelId && channelId !== 'current') {
        const p = await prisma.voiceParticipantState.findUnique({
          where: { channelId_userId: { channelId, userId } },
        })

        if (p) {
          await prisma.voiceParticipantState.delete({
            where: { channelId_userId: { channelId, userId } },
          })

          const remaining = await getChannelParticipants(channelId)
          if (remaining.length === 0) {
            await cleanupTempChannelIfEmpty(channelId, userId)
          } else {
            broadcastChannelEvent(channelId, 'participants', remaining)
          }
        }

        broadcastChannelEvent(channelId, 'participant_left', { userId, channelId })

        if (p?.guildId) {
          await broadcastGuildVoiceState(p.guildId)
        }
      } else {
        await removeUserFromAllChannels(userId)
      }

      return reply.code(200).send({ success: true })
    }
  )

  /**
   * POST /api/voice/leave
   * Sai de todas as salas de voz (logout, boot/inicialização ou cleanup).
   */
  app.post(
    '/api/voice/leave',
    { preHandler: authenticate },
    async (request, reply) => {
      const userId = request.user.userId
      await removeUserFromAllChannels(userId)
      return reply.code(200).send({ success: true })
    }
  )

  /**
   * GET /api/guilds/:guildId/voice/state
   * Retorna os participantes ativos de voz para todos os canais de uma guilda (Prisma).
   */
  app.get(
    '/api/guilds/:guildId/voice/state',
    { preHandler: authenticate },
    async (request, reply) => {
      const rawGuildId = request.params.guildId
      const guildId = rawGuildId ? normalizeChannelId(rawGuildId) : ''
      await pruneAllStaleParticipants()
      const data = await getGuildVoiceStateData(guildId)
      return reply.code(200).send(data)
    }
  )

  /**
   * GET /api/guilds/:guildId/voice/events
   * Stream Server-Sent Events (SSE) do estado de voz de uma guilda em tempo real.
   */
  app.get(
    '/api/guilds/:guildId/voice/events',
    { preHandler: authenticate },
    async (request, reply) => {
      const guildId = normalizeChannelId(request.params.guildId)
      const userId = request.user.userId

      reply.raw.setHeader('Content-Type', 'text/event-stream')
      reply.raw.setHeader('Cache-Control', 'no-cache, no-transform')
      reply.raw.setHeader('Connection', 'keep-alive')
      reply.raw.setHeader('X-Accel-Buffering', 'no')
      reply.raw.flushHeaders()

      // Envia snapshot inicial imediato
      const initialData = await getGuildVoiceStateData(guildId)
      reply.raw.write(`event: voice_state\ndata: ${JSON.stringify(initialData)}\n\n`)

      if (!guildSseClients.has(guildId)) {
        guildSseClients.set(guildId, new Map())
      }
      const clients = guildSseClients.get(guildId)

      const existing = clients.get(userId)
      if (existing?.keepaliveInterval) {
        clearInterval(existing.keepaliveInterval)
      }

      // Ping keepalive a cada 20s
      const keepaliveInterval = setInterval(() => {
        try {
          reply.raw.write(': ping\n\n')
        } catch {
          clearInterval(keepaliveInterval)
          clients.delete(userId)
        }
      }, 20000)

      clients.set(userId, { reply, request, keepaliveInterval })

      request.raw.on('close', () => {
        clearInterval(keepaliveInterval)
        const currentClients = guildSseClients.get(guildId)
        if (currentClients) {
          currentClients.delete(userId)
          if (currentClients.size === 0) {
            guildSseClients.delete(guildId)
          }
        }
      })
    }
  )

  /**
   * POST /api/channels/:channelId/voice/signal
   * Envia uma mensagem de sinalização WebRTC (offer, answer, ICE candidate).
   * Persiste no Prisma e despacha instantaneamente via SSE.
   */
  app.post(
    '/api/channels/:channelId/voice/signal',
    { preHandler: authenticate },
    async (request, reply) => {
      const channelId = normalizeChannelId(request.params.channelId)
      const fromUserId = request.user.userId
      const { targetUserId, signal } = request.body || {}

      if (!targetUserId || !signal) {
        return reply.code(400).send({ error: 'targetUserId e signal são obrigatórios' })
      }

      // Persistir no Prisma
      await prisma.voiceSignalQueue.create({
        data: {
          targetUserId,
          fromUserId,
          channelId,
          signal,
        },
      })

      // 1. Tenta envio instantâneo direto pelo stream push SSE (<20ms)
      const signalPayload = {
        fromUserId,
        channelId,
        signal,
        timestamp: Date.now(),
      }
      const deliveredRealtime = sendUserEvent(targetUserId, 'signal', signalPayload)

      // 2. Limpar sinais antigos (>45s)
      const cutoff = new Date(Date.now() - 45000)
      await prisma.voiceSignalQueue.deleteMany({
        where: {
          targetUserId,
          timestamp: { lt: cutoff },
        },
      })

      return reply.code(200).send({ success: true, delivered: deliveredRealtime ? 'realtime' : 'queued' })
    }
  )

  /**
   * GET /api/channels/:channelId/voice/signals
   * Recupera e consome os sinais WebRTC destinados ao usuário atual (fallback HTTP polling).
   */
  app.get(
    '/api/channels/:channelId/voice/signals',
    { preHandler: authenticate },
    async (request, reply) => {
      const channelId = normalizeChannelId(request.params.channelId)
      const myUserId = request.user.userId

      const cutoff = new Date(Date.now() - 45000)

      // Buscar sinais relevantes para este canal
      const signals = await prisma.voiceSignalQueue.findMany({
        where: {
          targetUserId: myUserId,
          timestamp: { gte: cutoff },
          channelId: channelId || undefined,
        },
        orderBy: { timestamp: 'asc' },
        take: 50,
      })

      // Deletar os sinais consumidos
      if (signals.length > 0) {
        await prisma.voiceSignalQueue.deleteMany({
          where: {
            id: { in: signals.map((s) => s.id) },
          },
        })
      }

      return reply.code(200).send({
        signals: signals.map((s) => ({
          fromUserId: s.fromUserId,
          channelId: s.channelId,
          signal: s.signal,
          timestamp: s.timestamp.getTime(),
        })),
      })
    }
  )

  /**
   * GET /api/channels/:channelId/voice/events
   * Stream de eventos Server-Sent Events (SSE) para sinalização e presença instantâneas.
   */
  app.get(
    '/api/channels/:channelId/voice/events',
    { preHandler: authenticate },
    async (request, reply) => {
      const channelId = normalizeChannelId(request.params.channelId)
      const userId = request.user.userId

      reply.raw.setHeader('Content-Type', 'text/event-stream')
      reply.raw.setHeader('Cache-Control', 'no-cache, no-transform')
      reply.raw.setHeader('Connection', 'keep-alive')
      reply.raw.setHeader('X-Accel-Buffering', 'no')
      reply.raw.flushHeaders()

      // Notifica cliente de conexão SSE pronta
      reply.raw.write(`event: connected\ndata: ${JSON.stringify({ userId, channelId, timestamp: Date.now() })}\n\n`)

      if (!channelSseClients.has(channelId)) {
        channelSseClients.set(channelId, new Map())
      }
      const clients = channelSseClients.get(channelId)

      // Se já existia conexão anterior para este mesmo usuário, limpa o keepalive anterior
      const existing = clients.get(userId)
      if (existing?.keepaliveInterval) {
        clearInterval(existing.keepaliveInterval)
      }

      // Keepalive a cada 15 segundos
      const keepaliveInterval = setInterval(() => {
        try {
          reply.raw.write(': ping\n\n')
        } catch {
          clearInterval(keepaliveInterval)
          clients.delete(userId)
        }
      }, 15000)

      clients.set(userId, { reply, request, keepaliveInterval })

      // Se houver sinais pendentes no Prisma, despacha imediatamente
      const cutoff = new Date(Date.now() - 45000)
      const pending = await prisma.voiceSignalQueue.findMany({
        where: {
          targetUserId: userId,
          timestamp: { gte: cutoff },
          channelId: channelId || undefined,
        },
        orderBy: { timestamp: 'asc' },
      })

      for (const item of pending) {
        try {
          reply.raw.write(`event: signal\ndata: ${JSON.stringify({
            fromUserId: item.fromUserId,
            channelId: item.channelId,
            signal: item.signal,
            timestamp: item.timestamp.getTime(),
          })}\n\n`)
        } catch {}
      }

      // Deletar sinais despachados
      if (pending.length > 0) {
        await prisma.voiceSignalQueue.deleteMany({
          where: {
            id: { in: pending.map((s) => s.id) },
          },
        })
      }

      // Cleanup ao fechar o socket
      request.raw.on('close', () => {
        clearInterval(keepaliveInterval)
        const currentClients = channelSseClients.get(channelId)
        if (currentClients) {
          currentClients.delete(userId)
          if (currentClients.size === 0) {
            channelSseClients.delete(channelId)
          }
        }
      })
    }
  )

  /**
   * Move a member from one voice channel to another (requires MOVE_MEMBERS permission).
   * Validates that both channels belong to the same guild.
   * POST /voice/channels/:channelId/move-user
   */
  app.post('/voice/channels/:channelId/move-user', { preHandler: authenticate }, async (request, reply) => {
    const targetChannelId = normalizeChannelId(request.params.channelId)
    const { userId: targetUserId, guildId } = request.body || {}
    const requesterId = request.user.userId

    if (!targetChannelId || !targetUserId) {
      return reply.code(400).send({ error: 'channelId e userId são obrigatórios' })
    }

    try {
      const { default: guildProfileService } = await import('../services/guildProfileService.js')
      
      // Validate target channel exists and belongs to guild
      const targetChannel = await guildProfileService.getChannelByRoomId(targetChannelId)
      if (!targetChannel) {
        return reply.code(404).send({ error: 'Canal de destino não encontrado' })
      }
      if (targetChannel.guildId !== guildId) {
        return reply.code(403).send({ error: 'Canal de destino pertence a outra guilda' })
      }

      // Verify MOVE_MEMBERS permission via guildProfileService
      const canMove = await guildProfileService.canUserManageChannels(guildId, requesterId)
      if (!canMove) {
        return reply.code(403).send({ error: 'Permissão negada: MOVE_MEMBERS necessário' })
      }

      // Find source channel of the target user
      const sourceParticipation = await prisma.voiceParticipantState.findUnique({
        where: { channelId_userId: { channelId: targetChannelId, userId: targetUserId } },
      })

      if (!sourceParticipation) {
        return reply.code(404).send({ error: 'Usuário não está em nenhum canal de voz' })
      }

      const sourceChannelId = sourceParticipation.channelId

      // Validate source channel belongs to same guild
      const sourceChannel = await guildProfileService.getChannelByRoomId(sourceChannelId)
      if (sourceChannel && sourceChannel.guildId !== guildId) {
        return reply.code(403).send({ error: 'Canal de origem pertence a outra guilda' })
      }

      if (sourceChannelId === targetChannelId) {
        return reply.code(200).send({ success: true, message: 'Usuário já está no canal de destino' })
      }

      // Move: delete do source, criar no target
      await prisma.voiceParticipantState.delete({
        where: { channelId_userId: { channelId: sourceChannelId, userId: targetUserId } },
      })

      await prisma.voiceParticipantState.create({
        data: {
          channelId: targetChannelId,
          userId: targetUserId,
          username: sourceParticipation.username || targetUserId.replace(/^@/, '').split(':')[0],
          avatarUrl: sourceParticipation.avatarUrl || null,
          guildId: guildId ? normalizeChannelId(guildId) : null,
          isMuted: sourceParticipation.isMuted || false,
          isDeafened: sourceParticipation.isDeafened || false,
          isSpeaking: false,
          isScreenSharing: sourceParticipation.isScreenSharing || false,
          hasCamera: sourceParticipation.hasCamera || false,
        },
      })

      const sourceRemaining = await getChannelParticipants(sourceChannelId)
      const targetParticipants = await getChannelParticipants(targetChannelId)

      broadcastChannelEvent(sourceChannelId, 'user-left', { userId: targetUserId })
      if (sourceRemaining.length === 0) {
        await cleanupTempChannelIfEmpty(sourceChannelId, targetUserId)
      } else {
        broadcastChannelEvent(sourceChannelId, 'participants', sourceRemaining)
      }

      broadcastChannelEvent(targetChannelId, 'user-joined', {
        userId: targetUserId,
        username: targetParticipants.find((p) => p.userId === targetUserId)?.username,
        avatarUrl: targetParticipants.find((p) => p.userId === targetUserId)?.avatarUrl,
        isMuted: targetParticipants.find((p) => p.userId === targetUserId)?.isMuted,
        isDeafened: targetParticipants.find((p) => p.userId === targetUserId)?.isDeafened,
      })

      // Notify the moved user directly so their client switches channels
      sendUserEvent(targetUserId, 'force-move', { channelId: targetChannelId, guildId })

      return reply.code(200).send({ success: true, from: sourceChannelId, to: targetChannelId })
    } catch (err) {
      request.log.error(err)
      return reply.code(500).send({ error: 'Erro ao mover usuário' })
    }
  })

  /**
   * POST /api/channels/:channelId/voice/token
   * Gera token JWT de acesso ao LiveKit SFU para o canal de voz/live.
   * Valida que o usuário é membro da guilda donas do canal.
   */
  app.post(
    '/api/channels/:channelId/voice/token',
    { preHandler: authenticate },
    async (request, reply) => {
      const channelId = normalizeChannelId(request.params.channelId)
      const userId = request.user.userId
      const { username, avatarUrl } = request.body || {}

      if (!channelId) {
        return reply.code(400).send({ error: 'channelId é obrigatório' })
      }

      // Validate channel exists and user is member of the guild
      try {
        const { default: guildProfileService } = await import('../services/guildProfileService.js')
        const channel = await guildProfileService.getChannelByRoomId(channelId)
        
        if (!channel) {
          return reply.code(404).send({ error: 'Canal não encontrado' })
        }

        // Check if user is member of the guild
        const memberProfile = await guildProfileService.getMemberProfile(channel.guildId, userId)
        if (!memberProfile) {
          return reply.code(403).send({ error: 'Você não é membro desta guilda' })
        }
      } catch (err) {
        request.log.error(err)
        return reply.code(500).send({ error: 'Erro ao validar permissões' })
      }

      const serverUrl = process.env.LIVEKIT_URL?.trim()
      const apiKey = process.env.LIVEKIT_API_KEY?.trim()
      const apiSecret = process.env.LIVEKIT_API_SECRET?.trim()

      if (!serverUrl || !apiKey || !apiSecret) {
        return reply.code(200).send({
          enabled: false,
          serverUrl: null,
          token: null,
        })
      }

      const displayName = username || userId.replace(/^@/, '').split(':')[0]
      const at = new AccessToken(apiKey, apiSecret, {
        identity: userId,
        name: displayName,
        metadata: JSON.stringify({ avatarUrl: avatarUrl || null }),
        ttl: '6h',
      })

      at.addGrant({
        roomJoin: true,
        room: channelId,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
      })

      const token = await at.toJwt()
      return reply.code(200).send({
        enabled: true,
        serverUrl,
        token,
        roomName: channelId,
      })
    }
  )

  /**
   * POST /api/voice/livekit-webhook
   * Recebe eventos de presença do LiveKit Server para sincronizar a barra lateral das guildas.
   * Atualiza estado no Prisma.
   */
  app.post('/api/voice/livekit-webhook', async (request, reply) => {
    const apiKey = process.env.LIVEKIT_API_KEY?.trim()
    const apiSecret = process.env.LIVEKIT_API_SECRET?.trim()
    if (!apiKey || !apiSecret) {
      return reply.code(200).send({ ok: true, ignored: true })
    }

    try {
      const receiver = new WebhookReceiver(apiKey, apiSecret)
      const rawBody = typeof request.body === 'string' ? request.body : JSON.stringify(request.body || {})
      const event = await receiver.receive(rawBody, request.headers.authorization)

      const channelId = normalizeChannelId(event?.room?.name)
      const userId = event?.participant?.identity

      if (channelId && userId) {
        if (event.event === 'participant_joined') {
          // Upsert no Prisma com dados do participant
          await prisma.voiceParticipantState.upsert({
            where: { channelId_userId: { channelId, userId } },
            update: {
              username: event.participant?.name || userId.replace(/^@/, '').split(':')[0],
              lastHeartbeat: new Date(),
            },
            create: {
              channelId,
              userId,
              username: event.participant?.name || userId.replace(/^@/, '').split(':')[0],
              guildId: channelGuild.get(channelId) || null,
            },
          })

          broadcastChannelEvent(channelId, 'livekit-participant-joined', { userId, channelId })
          const gId = channelGuild.get(channelId)
          if (gId) await broadcastGuildVoiceState(gId)
        }

        if (event.event === 'participant_left') {
          const p = await prisma.voiceParticipantState.findUnique({
            where: { channelId_userId: { channelId, userId } },
          })

          if (p) {
            await prisma.voiceParticipantState.delete({
              where: { channelId_userId: { channelId, userId } },
            })

            const remaining = await getChannelParticipants(channelId)
            if (remaining.length === 0) {
              await cleanupTempChannelIfEmpty(channelId, userId)
            }

            broadcastChannelEvent(channelId, 'participant_left', { userId, channelId })

            if (p.guildId) await broadcastGuildVoiceState(p.guildId)
          }
        }
      }

      return reply.code(200).send({ ok: true })
    } catch (err) {
      request.log.warn({ err }, '[LiveKit Webhook] Assinatura inválida ou payload malformado')
      return reply.code(401).send({ error: 'Invalid webhook signature' })
    }
  })
}