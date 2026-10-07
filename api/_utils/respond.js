/**
 * 统一响应与错误出口。
 *
 * 现状问题：仓库里有 40 余处手写 500 分支，写法各不相同，其中一批直接把
 * `error.message` 回给客户端——生产环境等价于把 SQL、连接串、堆栈片段泄露给调用方。
 * 这里收敛成两个函数，保证：
 *   - 4xx：message 必须是硬编码的安全文案，附带机器可读 code；
 *   - 5xx：内部错误全量写服务端日志，生产只回固定文案 + code；开发环境才附带 message。
 */

export function isProdEnv() {
  return typeof process !== 'undefined'
    && process.env
    && process.env.NODE_ENV === 'production';
}

/**
 * 5xx：内部错误。error 只进服务端日志，绝不回吐给客户端（除非非生产）。
 *
 * @param {import('node:http').ServerResponse} res
 * @param {unknown} error
 * @param {{status?: number, message?: string, code?: string, context?: string}} [opts]
 */
export function serverError(res, error, opts = {}) {
  const {
    status = 500,
    message = '服务器内部错误，请稍后重试',
    code = 'internal_error',
    context,
  } = opts;

  console.error(context ? `[${context}]` : '', error);

  const body = { error: message, code };
  if (!isProdEnv() && error && typeof error.message === 'string') {
    body.error = error.message;
    body.detail = String(error.stack || '').split('\n').slice(0, 5).join('\n');
  }
  return res.status(status).json(body);
}

/**
 * 4xx：客户端错误。message 必须是硬编码文案，禁止传入 error.message。
 */
export function clientError(res, status, message, code) {
  return res.status(status).json({ error: message, code });
}
