import Fastify from 'fastify'
import { Type } from '@sinclair/typebox'
import {
  sendMessage,
  editMessage,
  redactMessage,
  reactToMessage,
  getOlderMessages,
} from '../services/messageService.js'
import { authenticate } from '../plugins/auth.js'

const sendMessageBodySchema = {
  type: 'object',
  required: ['body'],
  properties: {
    body: Type.String({ minLength: 1 }),
    msgtype: Type.Optional(Type.String()),
    mediaId: Type.Optional(Type.String()),
    replyToEventId: Type.Optional(Type.String())
  },
  additionalProperties: false
}

const editMessageBodySchema = {
  type: 'object',
  required: ['body'],
  properties: {
    body: Type.String({ minLength: 1 })
  },
  additionalProperties: false
}

const reactionBodySchema = {
  type: 'object',
  required: ['key'],
  properties: {
    key: Type.String({ minLength: 1 })
  },
  additionalProperties: false
}

export function registerMessageRoutes(app) {
  const handleOlderMessages = async (request, reply) => {
    const { roomId } = request.params
    const limit = parseInt(request.query?.limit, 10) || 20
    const from = request.query?.from
    const userId = request.user?.userId
    const accessToken = request.user?.accessToken

    if (!userId || !accessToken) {
      reply.code(401).send({ error: 'Unauthorized: no access token' })
      return
    }

    try {
      const messages = await getOlderMessages(roomId, {
        limit,
        from,
        accessToken,
        userId,
      })
      reply.send(messages)
    } catch (error) {
      reply.code(500).send({ error: error.message })
    }
  }

  app.get('/api/rooms/:roomId/messages/older', { preHandler: authenticate }, handleOlderMessages)
  app.get('/rooms/:roomId/messages/older', { preHandler: authenticate }, handleOlderMessages)

  const handleSendMessage = async (request, reply) => {
    const { roomId } = request.params
    const { body, msgtype, mediaId, replyToEventId } = request.body
    const userId = request.user?.userId
    const accessToken = request.user?.accessToken

    if (!userId) {
      reply.code(401).send({ error: 'Unauthorized: no user ID' })
      return
    }

    try {
      const result = await sendMessage(roomId, {
        body,
        msgtype,
        mediaId,
        replyToEventId,
        accessToken,
        userId,
      })

      reply.send(result)
    } catch (error) {
      reply.code(500).send({ error: error.message })
    }
  }

  app.post('/api/rooms/:roomId/messages', {
    preHandler: authenticate,
    schema: { body: sendMessageBodySchema },
    errorHandler: (error, request, reply) => {
      if (error.validation) {
        return reply.code(400).send({ error: 'Bad request: no body provided' })
      }
      throw error
    }
  }, handleSendMessage)
  app.post('/rooms/:roomId/messages', {
    preHandler: authenticate,
    schema: { body: sendMessageBodySchema },
    errorHandler: (error, request, reply) => {
      if (error.validation) {
        return reply.code(400).send({ error: 'Bad request: no body provided' })
      }
      throw error
    }
  }, handleSendMessage)

  const handleEditMessage = async (request, reply) => {
    const { roomId, eventId } = request.params
    const { body } = request.body
    const userId = request.user?.userId
    const accessToken = request.user?.accessToken

    if (!userId) {
      reply.code(401).send({ error: 'Unauthorized: no user ID' })
      return
    }

    try {
      const result = await editMessage(roomId, eventId, {
        body,
        accessToken,
        userId,
      })

      reply.send(result)
    } catch (error) {
      reply.code(500).send({ error: error.message })
    }
  }

  app.put('/api/rooms/:roomId/messages/:eventId', {
    preHandler: authenticate,
    schema: { body: editMessageBodySchema },
    errorHandler: (error, request, reply) => {
      if (error.validation) {
        return reply.code(400).send({ error: 'Bad request: no body provided' })
      }
      throw error
    }
  }, handleEditMessage)
  app.put('/rooms/:roomId/messages/:eventId', {
    preHandler: authenticate,
    schema: { body: editMessageBodySchema },
    errorHandler: (error, request, reply) => {
      if (error.validation) {
        return reply.code(400).send({ error: 'Bad request: no body provided' })
      }
      throw error
    }
  }, handleEditMessage)

  const handleDeleteMessage = async (request, reply) => {
    const { roomId, eventId } = request.params
    const userId = request.user?.userId
    const accessToken = request.user?.accessToken

    if (!userId) {
      reply.code(401).send({ error: 'Unauthorized: no user ID' })
      return
    }

    try {
      const result = await redactMessage(roomId, eventId, {
        accessToken,
        userId,
      })

      reply.send(result)
    } catch (error) {
      reply.code(500).send({ error: error.message })
    }
  }

  app.delete('/api/rooms/:roomId/messages/:eventId', { preHandler: authenticate }, handleDeleteMessage)
  app.delete('/rooms/:roomId/messages/:eventId', { preHandler: authenticate }, handleDeleteMessage)
  app.put('/api/rooms/:roomId/redact/:eventId', { preHandler: authenticate }, handleDeleteMessage)
  app.put('/rooms/:roomId/redact/:eventId', { preHandler: authenticate }, handleDeleteMessage)

  const handleReactToMessage = async (request, reply) => {
    const { roomId, eventId } = request.params
    const { key } = request.body
    const userId = request.user?.userId
    const accessToken = request.user?.accessToken

    if (!userId) {
      reply.code(401).send({ error: 'Unauthorized: no user ID' })
      return
    }

    try {
      const result = await reactToMessage(roomId, eventId, {
        key,
        accessToken,
        userId,
      })

      reply.send(result)
    } catch (error) {
      reply.code(500).send({ error: error.message })
    }
  }

  app.post('/api/rooms/:roomId/messages/:eventId/reactions', {
    preHandler: authenticate,
    schema: { body: reactionBodySchema },
    errorHandler: (error, request, reply) => {
      if (error.validation) {
        return reply.code(400).send({ error: 'Bad request: no reaction key provided' })
      }
      throw error
    }
  }, handleReactToMessage)
  app.post('/rooms/:roomId/messages/:eventId/reactions', {
    preHandler: authenticate,
    schema: { body: reactionBodySchema },
    errorHandler: (error, request, reply) => {
      if (error.validation) {
        return reply.code(400).send({ error: 'Bad request: no reaction key provided' })
      }
      throw error
    }
  }, handleReactToMessage)
}
