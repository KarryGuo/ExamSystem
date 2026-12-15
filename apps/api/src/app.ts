import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { env } from './env.js';
import { installErrorHandler, errors } from './http/errors.js';
import { publicRoutes } from './routes/public.js';
import { studentRoutes } from './routes/student.js';
import { teacherRoutes } from './routes/teacher.js';
import { adminRoutes } from './routes/admin.js';

const here = dirname(fileURLToPath(import.meta.url));
const webDist = join(here, '..', '..', 'web', 'dist');

export async function buildApp(opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      opts.logger === false
        ? false
        : {
            level: env.nodeEnv === 'production' ? 'info' : 'warn',
            transport: undefined,
          },
    trustProxy: env.trustProxy,
    bodyLimit: 2 * 1024 * 1024,
    disableRequestLogging: true,
  });

  await app.register(cookie);
  await app.register(multipart, {
    limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 20 },
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (request.url.startsWith('/api/')) {
      reply.header('Cache-Control', 'no-store');
    }
    return payload;
  });

  installErrorHandler(app);
  await app.register(publicRoutes);
  await app.register(studentRoutes);
  await app.register(teacherRoutes);
  await app.register(adminRoutes);

  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/', wildcard: true, index: ['index.html'] });
  }

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply.code(404).send({
        error: { code: 'NOT_FOUND', message: '接口不存在', requestId: request.id },
      });
    }
    const indexFile = join(webDist, 'index.html');
    if (existsSync(indexFile)) return reply.sendFile('index.html');
    return reply.code(404).type('text/plain; charset=utf-8').send('前端资源未构建，请运行 pnpm --filter @exam/web build');
  });

  return app;
}

export { errors };
