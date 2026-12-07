import Fastify from 'fastify'
import { Type } from '@sinclair/typebox'
import { initiateGoogleSso, exchangeCodeForTokens, refreshTokens } from '../services/authService.js'
import { authenticate, invalidateTokenCache } from '../plugins/auth.js'

const tokenBodySchema = {
 type: 'object',
 required: ['code'],
 properties: {
 code: Type.String({ minLength: 1 }),
 state: Type.Optional(Type.String())
 },
 additionalProperties: false
}

const refreshTokenBodySchema = {
 type: 'object',
 required: ['refreshToken'],
 properties: {
 refreshToken: Type.String({ minLength: 1 })
 },
 additionalProperties: false
}

export function registerAuthRoutes(app) {
 app.post('/auth/invalidate-cache', { preHandler: authenticate }, async (request, reply) => {
 invalidateTokenCache(request.user.userId);
 return reply.code(200).send({ success: true });
 });

 app.get('/auth/google', async (request, reply) => {
 const { redirectUrl, idpId } = request.query
 if (!redirectUrl) {
 reply.code(400).send({ error: 'redirectUrl query parameter is required' })
 return
 }
 const { loginUrl, state } = initiateGoogleSso(redirectUrl, idpId)
 reply.send({ loginUrl, state })
 })

 app.get('/auth/callback', async (request, reply) => {
 const { code, state } = request.query
 if (!code) {
 reply.code(400).send({ error: 'code query parameter is required' })
 return
 }
 if (!state) {
 reply.code(400).send({ error: 'state query parameter is required' })
 return
 }
 try {
 const tokens = await exchangeCodeForTokens(code, state)
 reply.send(tokens)
 } catch (error) {
 reply.code(400).send({ error: error.message })
 }
 })

 app.post('/auth/token', {
 schema: { body: tokenBodySchema },
 errorHandler: (error, request, reply) => {
 if (error.validation) {
 return reply.code(400).send({ error: 'code body parameter is required' })
 }
 throw error
 }
 }, async (request, reply) => {
 const { code, state } = request.body
 try {
 const prisma = typeof request.prisma === 'function' ? request.prisma() : null
 const tokens = await exchangeCodeForTokens(code, state || 'default-state', prisma)
 reply.send(tokens)
 } catch (error) {
 reply.code(400).send({ error: error.message })
 }
 })

 app.post('/auth/refresh', {
 schema: { body: refreshTokenBodySchema },
 errorHandler: (error, request, reply) => {
 if (error.validation) {
 return reply.code(400).send({ error: 'refreshToken body parameter is required' })
 }
 throw error
 }
 }, async (request, reply) => {
 const { refreshToken } = request.body
 try {
 const prisma = typeof request.prisma === 'function' ? request.prisma() : null
 const tokens = await refreshTokens(refreshToken, prisma)
 reply.send(tokens)
 } catch (error) {
 reply.code(400).send({ error: error.message })
 }
 })
}
