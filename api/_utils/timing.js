export function attachTiming(req, res, label = '') {
  try {
    const start = process.hrtime.bigint();
    // optionally use request id from headers for correlation
    const reqId = req.headers['x-request-id'] || req.headers['x-correlation-id'] || '';
    res.once('finish', () => {
      try {
        const end = process.hrtime.bigint();
        const ms = Number(end - start) / 1e6;
        const method = req.method || '-';
        const url = req.url || req.originalUrl || '-';
        const status = res.statusCode || 0;
        // Log a single line that's easy to parse
        console.info(`[timing] ${label} ${method} ${url} status=${status} time=${ms.toFixed(2)}ms ${reqId ? 'reqId=' + reqId : ''}`);
      } catch (e) {
        console.warn('timing:finish handler error', e && e.message ? e.message : e);
      }
    });
  } catch (e) {
    console.warn('attachTiming failed', e && e.message ? e.message : e);
  }
}
