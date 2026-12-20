/**
 * 日志控制与脱敏模块
 * 通过环境变量 ENABLE_LOG 控制是否输出日志：
 * - ENABLE_LOG=true: 输出经脱敏处理的日志
 * - 未设置或其他值: 禁用所有日志（含错误日志，避免泄露患者信息/上游响应）
 */

const isLogEnabled = () => process.env.ENABLE_LOG === 'true';

const SENSITIVE_KEY_PATTERN = /^(?:api[-_]?key|x-api-key|authorization|token|access[-_]?token|secret|password)$/i;

/** 对字符串中的密钥、凭据、认证头进行脱敏 */
export function redactString(input: string): string {
  return input
    // Bearer / Basic 等认证头
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    // 常见 API Key 前缀（sk-*, sk-ant-*, pk-*, key-*）
    .replace(/\b(?:sk|pk|key)-[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED_KEY]')
    // URL 中内嵌凭据 https://user:pass@host
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@')
    // 键值对或 JSON 中的敏感字段
    .replace(
      /("?(?:api[_-]?key|x-api-key|authorization|token|secret|password)"?\s*[:=]\s*"?)([^",\s}\]]+)/gi,
      '$1[REDACTED]',
    );
}

/** 递归脱敏任意日志参数，避免泄露密钥或产生循环引用异常 */
export function redactValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (value == null || typeof value !== 'object') {
    return value;
  }
  if (depth > 4) {
    return '[Truncated]';
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (value instanceof Error) {
    const redactedName = redactString(value.name || 'Error');
    const redactedMessage = redactString(value.message || '');
    return `${redactedName}: ${redactedMessage}`;
  }

  if (Array.isArray(value)) {
    return value.map(item => redactValue(item, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactValue(v, depth + 1, seen);
    }
  }
  return out;
}

function sanitizeArgs(args: unknown[]): unknown[] {
  return args.map(arg => redactValue(arg));
}

export const logger = {
  log: (...args: unknown[]) => {
    if (isLogEnabled()) {
      console.log(...sanitizeArgs(args));
    }
  },

  warn: (...args: unknown[]) => {
    if (isLogEnabled()) {
      console.warn(...sanitizeArgs(args));
    }
  },

  error: (...args: unknown[]) => {
    if (isLogEnabled()) {
      console.error(...sanitizeArgs(args));
    }
  },

  debug: (...args: unknown[]) => {
    if (isLogEnabled()) {
      console.log('[DEBUG]', ...sanitizeArgs(args));
    }
  }
};

export default logger;
