import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';

const LOOPBACK = ['127.0.0.1', 'localhost'];
export const SOCKET_PROTOCOL = 'agentflagship.v1';

/** One session per listener. No fallback to an environment variable or stored password. */
export function localAccess(port: () => number, devUi = false) {
  const token = randomBytes(32).toString('base64url');
  const expected = Buffer.from(token);
  const matches = (value = '') => {
    const bytes = Buffer.from(value);
    return bytes.length === expected.length && timingSafeEqual(bytes, expected);
  };
  const allowedHost = (host?: string) => LOOPBACK.some(name => host === name + ':' + port());
  const allowedOrigin = (origin?: string) => LOOPBACK.some(name =>
    origin === 'http://' + name + ':' + port() || (devUi && origin === 'http://' + name + ':5173'));
  const corsPolicy = cors({
    origin: origin => allowedOrigin(origin) ? origin : null,
    allowMethods: ['GET','HEAD','POST','PATCH','PUT','DELETE'],
    allowHeaders: ['Authorization', 'Content-Type', 'X-Delivery-View'],
  });
  const guard: MiddlewareHandler = async (c, next) => {
    const origin = c.req.header('Origin');
    const incoming = c.env?.incoming as IncomingMessage | undefined;
    if (!allowedHost(c.req.header('Host')) || (incoming && incoming.headersDistinct.host?.length !== 1) ||
        (origin !== undefined && !allowedOrigin(origin))) {
      return c.json({ error: '不允许的本机请求来源' }, 403);
    }
    c.header('X-Frame-Options', 'DENY');
    return corsPolicy(c, next);
  };
  const authenticate: MiddlewareHandler = async (c, next) => {
    const authorization = c.req.header('Authorization');
    if (!authorization?.startsWith('Bearer ') || !matches(authorization.slice(7))) {
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: '本机会话无效，请重新连接' }, 401);
    }
    await next();
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
  };
  function checkUpgrade(request: IncomingMessage): 401 | 403 | 404 | 101 {
    if (request.url !== '/ws') return 404;
    if (request.headersDistinct.host?.length !== 1 || !allowedHost(request.headers.host) ||
        !allowedOrigin(request.headers.origin)) return 403;
    // Browser WebSocket has no custom Authorization header. Only the public protocol is echoed.
    const protocols = request.headers['sec-websocket-protocol']?.split(',').map(s => s.trim());
    if (protocols?.length !== 2 || protocols[0] !== SOCKET_PROTOCOL ||
        !protocols[1].startsWith('auth.') || !matches(protocols[1].slice(5))) return 401;
    return 101;
  }
  return { token, guard, authenticate, checkUpgrade };
}
