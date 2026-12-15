import type { FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { ERROR_CODES } from '@exam/shared';

export class AppError extends Error {
  constructor(
    public code: string,
    public statusCode: number,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const errors = {
  unauthorized(message = '请先登录') {
    return new AppError(ERROR_CODES.UNAUTHORIZED, 401, message);
  },
  forbidden(message = '无权限访问该资源') {
    return new AppError(ERROR_CODES.FORBIDDEN, 403, message);
  },
  notFound(message = '资源不存在') {
    return new AppError(ERROR_CODES.NOT_FOUND, 404, message);
  },
  validation(message = '请求参数不合法', details?: Record<string, unknown>) {
    return new AppError(ERROR_CODES.VALIDATION_FAILED, 422, message, details);
  },
  conflict(code: string, message: string, details?: Record<string, unknown>) {
    return new AppError(code, 409, message, details);
  },
};

export function ok<T>(reply: FastifyReply, data: T, extraMeta: Record<string, unknown> = {}) {
  return reply.send({
    data,
    meta: { requestId: reply.request.id, serverNow: new Date().toISOString(), ...extraMeta },
  });
}

export function noContent(reply: FastifyReply) {
  return reply.code(204).send();
}

/** 统一错误响应：绝不把数据库错误直接返回给客户端 */
export function installErrorHandler(app: any) {
  app.setErrorHandler((err: any, request: FastifyRequest, reply: FastifyReply) => {
    const requestId = request.id;
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({
        error: { code: err.code, message: err.message, requestId, details: err.details },
      });
    }
    if (err instanceof ZodError) {
      return reply.code(422).send({
        error: {
          code: ERROR_CODES.VALIDATION_FAILED,
          message: '请求参数不合法',
          requestId,
          details: { issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
        },
      });
    }
    // 空 JSON 请求体：不返回 Fastify 原始 400，改为明确的字段级校验错误
    if (err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
      return reply.code(422).send({
        error: {
          code: ERROR_CODES.VALIDATION_FAILED,
          message: '请求体不能为空，请提交完整的请求字段',
          requestId,
          details: { fields: [{ field: 'body', message: '请求体为空，需为 JSON 对象' }] },
        },
      });
    }
    // Fastify 自身错误（如 body 过大、JSON 解析失败）
    if (err.statusCode && err.statusCode < 500) {
      return reply.code(err.statusCode).send({
        error: { code: err.code ?? ERROR_CODES.VALIDATION_FAILED, message: err.message, requestId },
      });
    }
    request.log.error({ err, requestId }, 'unhandled error');
    return reply.code(500).send({
      error: {
        code: ERROR_CODES.INTERNAL_ERROR,
        message: '服务暂时不可用，请稍后重试',
        requestId,
      },
    });
  });
}
