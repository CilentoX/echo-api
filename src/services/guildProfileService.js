import { prisma } from '../db.js'
import * as spaceSync from '../lib/matrix/spaceSync.js'
import { getMatrixClient } from '../lib/matrix/client.js'

/**
 * Guild Profile Service - syncs guild and channel data with Matrix Spaces/Rooms,
 * handles invitations and member joining.
 */

export function isSameUser(a, b) {
  if (!a || !b) return false;
  const sA = String(a).trim().toLowerCase().replace(/^@/, '');
  const sB = String(b).trim().toLowerCase().replace(/^@/, '');
  if (sA === sB) return true;
  const localA = sA.split(':')[0];
  const localB = sB.split(':')[0];
  return Boolean(localA && localB && localA === localB);
}

export const guildProfileService = {
  /**
   * Get a guild profile by guildId.
   * @param {string} guildId - The guild ID
   * @returns {Promise<Object|null>} The guild profile, or null if not found
   */
  async getByGuildId(guildId) {
    return await prisma.guildProfile.findUnique({
      where: { guildId },
      include: { channels: true },
    })
  },

  /**
   * List all guilds accessible to the user (via Synapse joined_rooms or createdBy).
   * @param {object} params
   * @param {string} params.userId - Matrix user ID
   * @param {string} params.accessToken - Matrix access token
   * @returns {Promise<Array<object>>} List of guilds
   */
  async listGuilds({ userId, accessToken }) {
    let joinedRoomIds = []
    if (accessToken) {
      try {
        const synapseUrl = process.env.SYNAPSE_URL || 'https://echo.litteris.online'
        const res = await fetch(`${synapseUrl}/_matrix/client/v3/joined_rooms`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        })
        if (res.ok) {
          const data = await res.json()
          joinedRoomIds = data.joined_rooms || []
        }
      } catch (err) {
        console.warn('[guildProfileService] Could not fetch joined rooms from Synapse:', err.message)
      }
    }

    const orConditions = []
    if (joinedRoomIds.length > 0) {
      orConditions.push({ guildId: { in: joinedRoomIds } })
      orConditions.push({ matrixSpaceId: { in: joinedRoomIds } })
    }
    if (userId) {
      const cleanUser = String(userId).trim().toLowerCase().replace(/^@/, '');
      const localUser = cleanUser.split(':')[0];
      orConditions.push({ createdBy: userId });
      orConditions.push({ createdBy: cleanUser });
      orConditions.push({ createdBy: localUser });
      orConditions.push({ createdBy: '@' + cleanUser });
    }

    const guilds = await prisma.guildProfile.findMany({
      where: orConditions.length > 0 ? { OR: orConditions } : undefined,
      orderBy: { createdAt: 'asc' },
    })

    return guilds.map((g) => ({
      guildId: g.guildId,
      name: g.name || 'Guilda sem nome',
      avatarUrl: g.avatarUrl || null,
      bannerUrl: g.bannerUrl || null,
      description: g.description || g.topic || null,
      createdBy: g.createdBy || null,
      unreadCount: 0,
    }))
  },

  /**
   * Create or update a guild profile.
   * @param {object} data - Guild data
   * @returns {Promise<Object>}
   */
  async upsert(data) {
    const { guildId, ...rest } = data
    return await prisma.guildProfile.upsert({
      where: { guildId },
      update: rest,
      create: { guildId, ...rest },
    })
  },

  /**
   * Update a guild profile by guildId.
   * @param {string} guildId - The guild ID
   * @param {object} data - Fields to update
   * @returns {Promise<Object>}
   */
  async patch(guildId, data) {
    const cleanData = {}
    if (data.name !== undefined) cleanData.name = data.name
    if (data.description !== undefined) cleanData.description = data.description
    if (data.avatarUrl !== undefined) cleanData.avatarUrl = data.avatarUrl
    if (data.bannerUrl !== undefined) cleanData.bannerUrl = data.bannerUrl

    return await prisma.guildProfile.update({
      where: { guildId },
      data: cleanData,
    })
  },

  /**
   * Create a new guild, create its Matrix Space, and create default #geral channel.
   * @param {object} data
   * @returns {Promise<object>}
   */
  async createGuild(data) {
    const { name, topic, description, iconUrl, avatarUrl, bannerUrl, isPrivate, maxMembers, createdBy, userId } = data
    const accessToken = data.accessToken
    const creator = createdBy || userId || 'system'
    const finalDesc = description || topic || null
    const finalAvatar = iconUrl || avatarUrl || null

    // 1. Create Matrix Space
    const spaceId = await spaceSync.createSpace(accessToken, name, finalDesc, finalAvatar, userId)

    // 2. Create default channel #geral in the space
    let defaultChannelId = spaceId
    try {
      defaultChannelId = await spaceSync.createRoom(
        accessToken,
        spaceId,
        'geral',
        'Canal geral de texto',
        undefined,
        userId
      )
    } catch (err) {
      console.warn('[guildProfileService] Could not create default channel room in Matrix:', err.message)
    }

    // 3. Upsert GuildProfile in DB
    const guild = await prisma.guildProfile.upsert({
      where: { guildId: spaceId },
      update: {
        matrixSpaceId: spaceId,
        name,
        description: finalDesc,
        topic: finalDesc,
        avatarUrl: finalAvatar,
        bannerUrl: bannerUrl || null,
        isPrivate: isPrivate || false,
        maxMembers,
        createdBy: creator,
        updatedAt: new Date(),
      },
      create: {
        guildId: spaceId,
        matrixSpaceId: spaceId,
        name,
        description: finalDesc,
        topic: finalDesc,
        avatarUrl: finalAvatar,
        bannerUrl: bannerUrl || null,
        isPrivate: isPrivate || false,
        maxMembers,
        createdBy: creator,
      },
    })


    // 3.5. Create default @everyone role with basic permissions
    try {
      await prisma.guildRole.upsert({
        where: { id: `${spaceId}-everyone` },
        update: {},
        create: {
          id: `${spaceId}-everyone`,
          guildId: spaceId,
          name: '@everyone',
          color: '#94a3b8',
          position: 0,
          isHoisted: false,
          permissions: ['SEND_MESSAGES', 'CONNECT_VOICE', 'ADD_REACTIONS', 'ATTACH_FILES'],
        },
      })
    } catch (err) {
      console.warn('[guildProfileService] Could not create @everyone role:', err.message)
    }
    // 4. Save default channel in ChannelProfile
    try {
      await prisma.channelProfile.create({
        data: {
          guildId: spaceId,
          matrixRoomId: defaultChannelId,
          name: 'geral',
          topic: 'Canal geral de texto',
          type: 'text',
          category: 'CANAIS DE TEXTO',
        },
      })
    } catch (err) {
      console.warn('[guildProfileService] Could not save default channel in DB:', err.message)
    }

    return {
      guildId: guild.guildId,
      name: guild.name || name,
      avatarUrl: guild.avatarUrl || null,
      createdBy: guild.createdBy || creator || null,
      unreadCount: 0,
    }
  },

  /**
   * Get all channels of a guild.
   * @param {string} guildId
   * @returns {Promise<Array<object>>}
   */
  async getChannels(guildId) {
    let channels = await prisma.channelProfile.findMany({
      where: { guildId },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    })

    // If guild has no channels registered yet, provision a default #geral channel
    if (channels.length === 0) {
      try {
        const created = await prisma.channelProfile.create({
          data: {
            guildId,
            matrixRoomId: guildId,
            name: 'geral',
            topic: 'Canal geral',
            type: 'text',
            category: 'CANAIS DE TEXTO',
          },
        })
        channels = [created]
      } catch (err) {
        console.warn('[guildProfileService] Error auto-creating default channel:', err.message)
      }
    }

    return channels.map((c) => ({
      channelId: c.matrixRoomId || c.id,
      id: c.id,
      name: c.name,
      topic: c.topic || '',
      type: c.type || 'text',
      category: c.category || (c.type === 'voice' ? 'CANAIS DE VOZ' : 'CANAIS DE TEXTO'),
      position: c.position ?? 0,
      unreadCount: 0,
    }))
  },

  /**
   * Get a channel by its Matrix room ID (channelId).
   * @param {string} channelId - The Matrix room ID
   * @returns {Promise<Object|null>} The channel profile, or null if not found
   */
  async getChannelByRoomId(channelId) {
    if (!channelId) return null
    return await prisma.channelProfile.findUnique({
      where: { matrixRoomId: channelId },
    })
  },

  /**
   * Get a member profile for a user in a guild.
   * @param {string} guildId - The guild ID
   * @param {string} userId - The user ID
   * @returns {Promise<Object|null>} The member profile, or null if not found
   */
  async getMemberProfile(guildId, userId) {
    if (!guildId || !userId) return null
    return await prisma.guildMemberProfile.findUnique({
      where: {
        guildId_userId: { guildId, userId },
      },
    })
  },

  /**
   * Check if a user has permission to manage channels in a guild.
   * Allowed if user is the guild creator or has ADMINISTRATOR, MANAGE_GUILD, or MANAGE_CHANNELS role.
   * @param {string} guildId
   * @param {string} userId
   * @returns {Promise<boolean>}
   */
  async canUserManageChannels(guildId, userId) {
    if (!guildId || !userId) return false
    const guild = await prisma.guildProfile.findUnique({
      where: { guildId },
      select: { createdBy: true },
    })
    if (!guild) return false
    // Se a guilda foi criada pelo usuário autenticado ou não possui criador registrado
    if (guild.createdBy && isSameUser(guild.createdBy, userId)) {
      return true;
    }

    try {
      const memberRoles = await prisma.guildMemberRole.findMany({
        where: { guildId, userId },
        include: { role: true },
      })
      return memberRoles.some((mr) => {
        const perms = Array.isArray(mr.role?.permissions) ? mr.role.permissions : []
        return (
          perms.includes('ADMINISTRATOR') ||
          perms.includes('MANAGE_GUILD') ||
          perms.includes('MANAGE_CHANNELS')
        )
      })
    } catch {
      return false
    }
  },

  /**
   * Check if a user has permission to manage roles in a guild.
   * Allowed if user is the guild creator or has ADMINISTRATOR, MANAGE_GUILD, or MANAGE_ROLES role.
   * @param {string} guildId
   * @param {string} userId
   * @returns {Promise<boolean>}
   */
  async canUserManageRoles(guildId, userId) {
    if (!guildId || !userId) return false
    const guild = await prisma.guildProfile.findUnique({
      where: { guildId },
      select: { createdBy: true },
    })
    if (!guild) return false
    if (guild.createdBy && isSameUser(guild.createdBy, userId)) {
      return true
    }
    try {
      const memberRoles = await prisma.guildMemberRole.findMany({
        where: { guildId, userId },
        include: { role: true },
      })
      return memberRoles.some((mr) => {
        const perms = Array.isArray(mr.role?.permissions) ? mr.role.permissions : []
        return (
          perms.includes('ADMINISTRATOR') ||
          perms.includes('MANAGE_GUILD') ||
          perms.includes('MANAGE_ROLES')
        )
      })
    } catch {
      return false
    }
  },

  /**
   * Check hierarchy: requester's highest role position must be strictly greater than the target role's position.
   * Guild owner bypasses hierarchy check.
   * @param {string} guildId
   * @param {string} requesterUserId
   * @param {string} targetRoleId
   * @returns {Promise<boolean>}
   */
  async canAssignRoleByHierarchy(guildId, requesterUserId, targetRoleId) {
    if (!guildId || !requesterUserId || !targetRoleId) return false
    const guild = await prisma.guildProfile.findUnique({
      where: { guildId },
      select: { createdBy: true },
    })
    if (guild?.createdBy && isSameUser(guild.createdBy, requesterUserId)) {
      return true
    }
    const targetRole = await prisma.guildRole.findUnique({
      where: { id: targetRoleId },
      select: { position: true },
    })
    if (!targetRole) return false
    const requesterRoles = await prisma.guildMemberRole.findMany({
      where: { guildId, userId: requesterUserId },
      include: { role: { select: { position: true } } },
    })
    if (requesterRoles.length === 0) return false
    const maxPosition = Math.max(...requesterRoles.map((mr) => mr.role?.position ?? 0))
    return maxPosition > targetRole.position
  },

  /**
   * Create a new channel within a guild and sync its Matrix Room.
   * @param {object} data - Channel data
   * @returns {Promise<object>} Created channel
   */
  async createChannel(data) {
    const { guildId, name, topic, type, category, userId } = data
    const accessToken = data.accessToken

    if (userId) {
      const canManage = await this.canUserManageChannels(guildId, userId)
      if (!canManage) {
        const err = new Error('Você não tem permissão para criar canais nesta guilda')
        err.statusCode = 403
        throw err
      }
    }

    // Create Matrix Room as child of the guild's Space
    const roomId = await spaceSync.createRoom(accessToken, guildId, name, topic, undefined, userId)

    // Save in ChannelProfile DB
    const channel = await prisma.channelProfile.create({
      data: {
        guildId,
        matrixRoomId: roomId,
        name,
        topic: topic || null,
        type: type || 'text',
        category: category || (type === 'voice' ? 'CANAIS DE VOZ' : 'CANAIS DE TEXTO'),
      },
    })

    return {
      channelId: channel.matrixRoomId,
      name: channel.name,
      topic: channel.topic || '',
      type: channel.type,
      category: channel.category,
      unreadCount: 0,
    }
  },

  /**
   * Update a guild's Matrix Space settings.
   */
  async updateGuild(data) {
    const { guildId, topic, isPrivate, maxMembers, userId } = data
    const accessToken = data.accessToken

    await spaceSync.updateSpace(accessToken, guildId, undefined, topic, undefined, userId)

    const guild = await prisma.guildProfile.upsert({
      where: { guildId },
      update: {
        topic,
        isPrivate,
        maxMembers,
        updatedAt: new Date(),
      },
      create: {
        guildId,
        topic,
        isPrivate,
        maxMembers,
      },
    })

    return { guildId: guild.guildId, matrixSpaceId: guild.matrixSpaceId }
  },

  /**
   * Update a channel's Matrix Room settings and ChannelProfile.
   */
  async updateChannel(data) {
    const { channelId, name, topic, category, type, userId } = data
    const accessToken = data.accessToken

    if (!channelId) {
      const err = new Error('channelId é obrigatório')
      err.statusCode = 400
      throw err
    }

    const existing = await prisma.channelProfile.findUnique({
      where: { matrixRoomId: channelId },
    })

    const guildId = data.guildId || existing?.guildId || channelId

    if (userId && guildId) {
      const canManage = await this.canUserManageChannels(guildId, userId)
      if (!canManage) {
        const err = new Error('Você não tem permissão para editar canais nesta guilda')
        err.statusCode = 403
        throw err
      }
    }

    if (accessToken) {
      try {
        await spaceSync.updateRoom(accessToken, channelId, name, topic, undefined, userId)
      } catch (err) {
        console.warn('[guildProfileService] Falha ao sincronizar sala no Matrix:', err.message)
      }
    }

    const updateData = { updatedAt: new Date() }
    if (name !== undefined) updateData.name = name
    if (topic !== undefined) updateData.topic = topic
    if (category !== undefined) updateData.category = category
    if (type !== undefined) updateData.type = type

    let channel
    if (existing) {
      channel = await prisma.channelProfile.update({
        where: { matrixRoomId: channelId },
        data: updateData,
      })
    } else {
      channel = await prisma.channelProfile.create({
        data: {
          guildId,
          matrixRoomId: channelId,
          name: name || channelId,
          topic: topic || null,
          category: category || null,
          type: type || 'text',
        },
      })
    }

    return {
      channelId: channel.matrixRoomId,
      name: channel.name,
      topic: channel.topic || '',
      type: channel.type,
      category: channel.category,
      unreadCount: 0,
    }
  },

  /**
   * Delete a channel and remove it from its Matrix Space.
   */
  async deleteChannel({ channelId, userId, accessToken }) {
    if (!channelId) {
      const err = new Error('channelId é obrigatório')
      err.statusCode = 400
      throw err
    }

    const channel = await prisma.channelProfile.findUnique({
      where: { matrixRoomId: channelId },
    })

    if (!channel) {
      const err = new Error('Canal não encontrado')
      err.statusCode = 404
      throw err
    }

    if (userId && channel.guildId) {
      const canManage = await this.canUserManageChannels(channel.guildId, userId)
      if (!canManage) {
        const err = new Error('Você não tem permissão para excluir canais nesta guilda')
        err.statusCode = 403
        throw err
      }
    }

    if (accessToken) {
      try {
        const client = getMatrixClient(userId || '', accessToken)
        if (client?.sendStateEvent && channel.guildId) {
          // Desvincula do space pai
          await client.sendStateEvent(channel.guildId, 'm.space.child', {}, channelId).catch(() => {})
        }
        await spaceSync.deleteRoom(accessToken, channelId, userId).catch(() => {})
      } catch (err) {
        console.warn('[guildProfileService] Falha ao remover sala no Matrix:', err.message)
      }
    }

    await prisma.channelProfile.delete({
      where: { matrixRoomId: channelId },
    })

    return { success: true, channelId }
  },

  /**
   * Delete a guild and leave its Matrix Space.
   */
  async deleteGuild(data) {
    const { guildId, userId } = data
    const accessToken = data.accessToken

    await prisma.channelProfile.deleteMany({ where: { guildId } })
    await prisma.guildInvite.deleteMany({ where: { guildId } })
    await spaceSync.deleteSpace(accessToken, guildId, userId)
    await prisma.guildProfile.delete({ where: { guildId } })

    return { guildId }
  },

  /**
   * Leave a guild (leave space & child channels).
   */
  async leaveGuild({ guildId, accessToken, userId }) {
    const client = getMatrixClient(userId || '', accessToken)
    const channels = await prisma.channelProfile.findMany({ where: { guildId } })
    for (const ch of channels) {
      try {
        if (client.leaveRoom) await client.leaveRoom(ch.matrixRoomId)
        else if (client.leave) await client.leave(ch.matrixRoomId)
      } catch {
        // Continue
      }
    }
    try {
      if (client.leaveRoom) await client.leaveRoom(guildId)
      else if (client.leave) await client.leave(guildId)
    } catch {
      // Continue
    }
    return { success: true, guildId }
  },

  /**
   * Create an invitation link/code for a guild.
   */
  async createInvite({ guildId, creatorId, maxUses, expiresInHours }) {
    const code = Math.random().toString(36).substring(2, 8) + Math.random().toString(36).substring(2, 6)
    const expiresAt = expiresInHours ? new Date(Date.now() + expiresInHours * 3600 * 1000) : null

    const invite = await prisma.guildInvite.create({
      data: {
        code,
        guildId,
        creatorId,
        maxUses: maxUses ? parseInt(maxUses, 10) : null,
        expiresAt,
      },
    })

    const baseUrl = process.env.PUBLIC_INVITE_URL || process.env.PUBLIC_BASE_URL || 'https://echo-api.litteris.online'
    const cleanBaseUrl = baseUrl.replace(/\/+$/, '')

    return {
      code: invite.code,
      url: `${cleanBaseUrl}/invite/${invite.code}`,
      maxUses: invite.maxUses,
      usesCount: invite.usesCount,
      expiresAt: invite.expiresAt,
    }
  },

  /**
   * Get public invite preview.
   */
  async getInvitePreview(code) {
    const invite = await prisma.guildInvite.findUnique({
      where: { code },
      include: {
        guild: {
          include: { channels: true },
        },
      },
    })

    if (!invite) {
      return { error: 'Convite não encontrado ou inválido', status: 404 }
    }

    if (invite.expiresAt && new Date(invite.expiresAt) < new Date()) {
      return { error: 'Este convite expirou', status: 410 }
    }

    if (invite.maxUses && invite.usesCount >= invite.maxUses) {
      return { error: 'Este convite atingiu o limite máximo de usos', status: 410 }
    }

    return {
      code: invite.code,
      guildId: invite.guildId,
      name: invite.guild?.name || 'Guilda Echo',
      description: invite.guild?.description || invite.guild?.topic || null,
      avatarUrl: invite.guild?.avatarUrl || null,
      bannerUrl: invite.guild?.bannerUrl || null,
      channelsCount: invite.guild?.channels?.length || 0,
      expiresAt: invite.expiresAt,
    }
  },

  /**
   * Join a guild using an invite code.
   */
  async joinGuildViaInvite({ code, userId, accessToken }) {
    const invite = await prisma.guildInvite.findUnique({
      where: { code },
      include: {
        guild: {
          include: { channels: true },
        },
      },
    })

    if (!invite) {
      return { error: 'Convite não encontrado ou inválido', status: 404 }
    }

    if (invite.expiresAt && new Date(invite.expiresAt) < new Date()) {
      return { error: 'Este convite expirou', status: 410 }
    }

    if (invite.maxUses && invite.usesCount >= invite.maxUses) {
      return { error: 'Este convite atingiu o limite de usos', status: 410 }
    }

    const client = getMatrixClient(userId || '', accessToken)

    // Join space
    try {
      if (client.joinRoom) {
        await client.joinRoom(invite.guildId)
      }
    } catch (err) {
      console.warn('[joinGuildViaInvite] Matrix join space error:', err.message)
    }

    // Join all guild channels so the member has immediate access to text & voice
    if (invite.guild?.channels && invite.guild.channels.length > 0) {
      for (const ch of invite.guild.channels) {
        if (ch.matrixRoomId && client.joinRoom) {
          try {
            await client.joinRoom(ch.matrixRoomId)
          } catch (err) {
            console.warn(`[joinGuildViaInvite] Matrix join channel ${ch.name} (${ch.matrixRoomId}) error:`, err.message)
          }
        }
      }
    }

    // Record member profile in DB
    if (userId) {
      try {
        await prisma.guildMemberProfile.upsert({
          where: {
            guildId_userId: { guildId: invite.guildId, userId },
          },
          update: {},
          create: {
            guildId: invite.guildId,
            userId,
          },
        })
      } catch (err) {
        console.warn('[joinGuildViaInvite] Member profile record error:', err.message)
      }
    }

    // Record usage in tracking table
    try {
      if (userId) {
        await prisma.guildInviteUsage.create({
          data: {
            inviteId: invite.id,
            userId: userId,
          },
        })
      }
    } catch (err) {
      console.warn('[joinGuildViaInvite] Record usage error:', err.message)
    }

    // Increment invite usage
    await prisma.guildInvite.update({
      where: { id: invite.id },
      data: { usesCount: { increment: 1 } },
    })

    return {
      success: true,
      guildId: invite.guildId,
      name: invite.guild?.name || 'Guilda',
    }
  },

  /**
   * List all invites for a guild with tracking of who created and who accepted.
   */
  async listGuildInvites(guildId) {
    const invites = await prisma.guildInvite.findMany({
      where: { guildId },
      include: {
        usages: {
          orderBy: { usedAt: 'desc' },
        },
      },
      orderBy: { createdAt: 'desc' },
    })

    // Collect all involved userIds for batch profile lookup
    const allUserIds = new Set()
    for (const inv of invites) {
      if (inv.creatorId) allUserIds.add(inv.creatorId)
      for (const u of inv.usages || []) {
        if (u.userId) allUserIds.add(u.userId)
      }
    }

    const profiles = await prisma.userProfile.findMany({
      where: { userId: { in: Array.from(allUserIds) } },
    })
    const profileMap = new Map(profiles.map((p) => [p.userId, p]))

    const baseUrl = process.env.PUBLIC_INVITE_URL || process.env.PUBLIC_BASE_URL || 'https://echo-api.litteris.online'
    const cleanBaseUrl = baseUrl.replace(/\/+$/, '')

    return invites.map((inv) => {
      const creatorProfile = profileMap.get(inv.creatorId)
      return {
        ...inv,
        url: `${cleanBaseUrl}/invite/${inv.code}`,
        creator: {
          userId: inv.creatorId,
          name: creatorProfile?.nickname || creatorProfile?.username || inv.creatorId.replace(/^@/, '').split(':')[0],
          nickname: creatorProfile?.nickname || null,
          username: creatorProfile?.username || null,
          avatarUrl: creatorProfile?.avatarUrl || null,
        },
        usages: (inv.usages || []).map((usage) => {
          const userProf = profileMap.get(usage.userId)
          return {
            id: usage.id,
            userId: usage.userId,
            usedAt: usage.usedAt,
            user: {
              userId: usage.userId,
              name: userProf?.nickname || userProf?.username || usage.userId.replace(/^@/, '').split(':')[0],
              nickname: userProf?.nickname || null,
              username: userProf?.username || null,
              avatarUrl: userProf?.avatarUrl || null,
            },
          }
        }),
      }
    })
  },

  /**
   * Delete/revoke an invite.
   */
  async deleteGuildInvite(guildId, inviteId) {
    await prisma.guildInvite.deleteMany({
      where: {
        id: inviteId,
        guildId,
      },
    })
    return { success: true }
  },

  /**
   * List all roles in a guild.
   */
  async getGuildRoles(guildId) {
    return prisma.guildRole.findMany({
      where: { guildId },
      orderBy: { position: 'asc' },
    })
  },

  /**
   * Create a new role in a guild.
   */
  async createGuildRole(guildId, { name, color, position = 0, isHoisted = false, permissions = [] }) {
    return prisma.guildRole.create({
      data: {
        guildId,
        name: name || 'Novo Cargo',
        color: color || '#94a3b8',
        position: Number(position) || 0,
        isHoisted: Boolean(isHoisted),
        permissions: Array.isArray(permissions) ? permissions : [],
      },
    })
  },

  /**
   * Update a role.
   */
  async updateGuildRole(guildId, roleId, data) {
    const updateData = {}
    if (data.name !== undefined) updateData.name = data.name
    if (data.color !== undefined) updateData.color = data.color
    if (data.position !== undefined) updateData.position = Number(data.position)
    if (data.isHoisted !== undefined) updateData.isHoisted = Boolean(data.isHoisted)
    if (data.permissions !== undefined) {
      updateData.permissions = Array.isArray(data.permissions) ? data.permissions : []
    }

    return prisma.guildRole.update({
      where: { id: roleId },
      data: updateData,
    })
  },

  /**
   * Delete a role.
   */
  async deleteGuildRole(guildId, roleId) {
    await prisma.guildRole.deleteMany({
      where: { id: roleId, guildId },
    })
    return { success: true }
  },

  /**
   * Get members data for a guild (roles, custom nicknames).
   */
  async getGuildMembersData(guildId) {
    const [roles, memberRoles, memberProfiles] = await Promise.all([
      prisma.guildRole.findMany({ where: { guildId } }),
      prisma.guildMemberRole.findMany({ where: { guildId } }),
      prisma.guildMemberProfile.findMany({ where: { guildId } }),
    ])

    return {
      roles,
      memberRoles,
      memberProfiles,
    }
  },

  /**
   * Set or update a member's nickname specifically inside a guild.
   */
  async setGuildMemberNickname(guildId, userId, nickname) {
    const cleanNick = typeof nickname === 'string' ? nickname.trim() : null
    const profile = await prisma.guildMemberProfile.upsert({
      where: {
        guildId_userId: { guildId, userId },
      },
      update: {
        nickname: cleanNick || null,
      },
      create: {
        guildId,
        userId,
        nickname: cleanNick || null,
      },
    })
    return profile
  },

  /**
   * Assign a role to a member in a guild.
   */
  async assignGuildMemberRole(guildId, userId, roleId) {
    const memberRole = await prisma.guildMemberRole.upsert({
      where: {
        guildId_userId_roleId: { guildId, userId, roleId },
      },
      update: {},
      create: {
        guildId,
        userId,
        roleId,
      },
    })
    return memberRole
  },

  /**
   * Remove a role from a member in a guild.
   */
  async removeGuildMemberRole(guildId, userId, roleId) {
    await prisma.guildMemberRole.deleteMany({
      where: {
        guildId,
        userId,
        roleId,
      },
    })
    return { success: true }
  },

  /**
   * Reorder channels within a guild (requires MANAGE_CHANNELS).
   */
  async reorderChannels(guildId, orderedChannelIds) {
    const updates = orderedChannelIds.map((item, idx) => {
      const channelId = typeof item === 'string' ? item : item?.channelId || item?.id
      const category = typeof item === 'object' ? item?.category : undefined
      return prisma.channelProfile.updateMany({
        where: {
          guildId,
          OR: [{ id: channelId }, { matrixRoomId: channelId }],
        },
        data: {
          position: idx,
          ...(category !== undefined ? { category } : {}),
        },
      })
    })
    await Promise.all(updates)
    return { success: true }
  },

  /**
   * Reorder categories within a guild (requires MANAGE_CHANNELS).
   */
  async reorderCategories(guildId, orderedCategoryNames) {
    await prisma.guildProfile.updateMany({
      where: { guildId },
      data: { categoryOrder: orderedCategoryNames },
    })
    return { success: true }
  },

  /**
   * Save user's personal guild order preference.
   */
  async setMyGuildOrder(userId, orderedGuildIds) {
    const ops = orderedGuildIds.map((gid, idx) =>
      prisma.userGuildPreference.upsert({
        where: { userId_guildId: { userId, guildId: gid } },
        update: { position: idx },
        create: { userId, guildId: gid, position: idx },
      })
    )
    await Promise.all(ops)
    return { success: true }
  },

  /**
   * Get user's personal guild order preference.
   */
  async getMyGuildOrder(userId) {
    const prefs = await prisma.userGuildPreference.findMany({
      where: { userId },
      orderBy: { position: 'asc' },
    })
    return prefs.map((p) => p.guildId)
  },
}