import type { FastifyRequest } from 'fastify';
import { addressNetwork } from './ip.js';

/**
 * The limit of a route that nobody has to authenticate for: signing in, an invitation, a hosted form (FR-088). It counts the address
 * and nothing the request says of itself. The generator of the whole API counts a key by its header, before anything has looked
 * whether that key exists: here nothing ever would, and each invented one would bring an allowance of its own.
 */
export const perAddress = (max: number, timeWindow: string) => ({ rateLimit: { max, timeWindow, keyGenerator: (request: FastifyRequest) => `ip:${addressNetwork(request.ip)}` } });
