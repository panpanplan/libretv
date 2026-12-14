/** 服务端上游请求工具：超时、重试、安全跳转、JSON 解析 */

import { allowLivePrivate, checkLiveUrlAllowed, checkUpstreamAllowed, runWithSSRFProtection } from './ssrf';

export interface FetchOptions extends RequestInit {
  timeoutMs?: number;
  retries?: number;
  /**
   * 安全跳转（默认开启）：禁用 fetch 的自动跟随，改为手动逐跳跟随，
   * 每一跳重新执行 SSRF 校验——否则公网 URL 可 302 跳转到内网地址绕过预检。
   */
  safeRedirects?: boolean;
  /**
   * 直播场景放行内网地址（自建 IPTV）：仅在部署者设置 LIVE_ALLOW_PRIVATE=1 时生效。
   * 校验复用 checkLiveUrlAllowed，与直播流代理使用同一把尺子。
   *
   * 本标志只选择「逐跳校验用哪把尺子」；连接层是否放行内网另由 allowLivePrivate()
   * 决定（#980）。两者不是同一个开关，别再把本标志原样传给受保护作用域。
   */
  allowPrivate?: boolean;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 5;

export interface FetchResult {
  res: Response;
  /** 跟随重定向后的最终 URL（manual 模式下 res.url 不可靠，须自行跟踪）。
   *  解析 manifest 内的相对地址必须用它，否则分片路径会指向错误目录。 */
  finalUrl: string;
}

export interface SafeRedirectOptions {
  /**
   * 直播场景放行内网地址（自建 IPTV）：仅在部署者设置 LIVE_ALLOW_PRIVATE=1 时生效。
   * 校验复用 checkLiveUrlAllowed，与直播流代理使用同一把尺子。
   *
   * 本标志只选择「逐跳校验用哪把尺子」；连接层是否放行内网另由 allowLivePrivate()
   * 决定（#980）。两者不是同一个开关，别再把本标志原样传给受保护作用域。
   */
  allowPrivate?: boolean;
  /**
   * 仅对「响应头等待」限时（直播流专用）：对整个 body 限时会切断
   * HTTP-FLV 单一无限长连接，故拿到响应头后立即清除计时器，body 不再受限。
   * 超时触发即整链失败（内部 controller 已 abort，对齐直播路由原行为）。
   */
  headerTimeoutMs?: number;
}

/**
 * 递归取出 err 的 cause 链（含 err 自身）。
 * undici 常把真实系统错误埋在多层 cause 里，直接 cause 可能只是无意义的包装
 * （如代理 CONNECT 返回 503 时，直接 cause 是 "Request was cancelled."，真正原因
 * 在更深层的 "Proxy response (503) !== 200 when HTTP Tunneling"）。
 */
function getCauseChain(err: unknown): Array<Error & { code?: string }> {
  const chain: Array<Error & { code?: string }> = [];
  let cur: unknown = err;
  let guard = 0;
  // cause 可能是 Error 实例，也可能是 plain object（如 undici/测试构造的
  // { code, message }），两者都要纳入，否则根因会被漏掉。
  while (cur && typeof cur === 'object' && guard++ < 12) {
    chain.push(cur as Error & { code?: string });
    const next = (cur as { cause?: unknown }).cause;
    if (!next || next === cur) break;
    cur = next;
  }
  return chain;
}

/** 需要原样透传的中断/超时语义：调用方靠 name 判定「超时」，不能被包装成普通错误。
 *  注意：代理隧道失败（message 含 proxy/tunnel）虽带 AbortError/UND_ERR_ABORTED，
 *  但不是超时也不是客户端主动断开，不能在此命中——否则根因会被原样吞掉，
 *  用户看不到「代理返回 503」。 */
function isAbortOrTimeout(value: unknown): boolean {
  if (!(value instanceof Error)) return false;
  const code = (value as { code?: string }).code;
  const msg = value.message || '';
  if (/proxy response|tunnel failed|connect tunnel/i.test(msg)) return false;
  return value.name === 'TimeoutError' || value.name === 'AbortError'
    || code === 'ABORT_ERR' || code === 'UND_ERR_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT'
    || code === 'UND_ERR_BODY_TIMEOUT';
}

/**
 * 归一化上游请求异常：
 * 1. 连接层 SSRF 拦截 → 换成用户可读的拒绝原因；
 * 2. 超时 / 客户端主动中断 → 原样抛出，调用方靠 name 判定（别让 TimeoutError 落空）；
 * 3. 其余错误 → 递归 cause 链找到真正根因，把 code + message 提上来。
 *    特别地，代理 CONNECT 隧道失败（代理返回 502/503）会明确点出「代理」，
 *    避免只显示无意义的 "Request was cancelled." 而无从排查。
 */
function normalizeSSRFError(err: unknown): never {
  const chain = getCauseChain(err);

  // 1. SSRF 拦截（链中任意一层，防御包装层级变化）
  const ssrf = chain.find((e) => (e as { code?: string }).code === 'ERR_SSRF_BLOCKED');
  if (ssrf) {
    throw new Error(`连接目标被拒绝: ${ssrf.message || '目标地址被拒绝'}`);
  }

  // 2. 超时 / 主动中断原样抛出
  if (chain.some(isAbortOrTimeout)) {
    throw err;
  }

  // 3. 取最深层根因的 code + message
  const root = chain[chain.length - 1];
  const rootCode = (root as { code?: string } | undefined)?.code;
  const rootMsg = root?.message;
  const detail = [rootCode, rootMsg].filter(Boolean).join(' ');

  // 代理隧道失败：优先展示代理层的真实响应，明确标注是代理问题
  const proxyFail = chain.find((e) =>
    /proxy response|tunnel failed|connect tunnel/i.test(e.message || '') ||
    ((e as { code?: string }).code === 'UND_ERR_ABORTED' && /\b50[23]\b/.test(e.message || ''))
  );

  let message = detail;
  if (proxyFail) {
    const extra = root && root !== proxyFail && detail ? `（${detail}）` : '';
    message = `代理 CONNECT 隧道失败: ${proxyFail.message}${extra}`;
  }

  if (message) {
    const wrapped = new Error(`上游请求失败: ${message}`, { cause: err });
    // 根因 code 挂到顶层，方便按码分类统计与调用方判断
    if (rootCode) (wrapped as Error & { code?: string }).code = rootCode;
    throw wrapped;
  }

  throw err;
}

/** 瞬时网络错误：重试有望成功（代理隧道 503、连接重置、超时、DNS 抖动等）。
 *  客户端主动断开（abort）与业务层 4xx 不在此列，不应重试以免放大问题。 */
const TRANSIENT_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND',
  'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
]);
function isTransientError(err: unknown): boolean {
  for (const e of getCauseChain(err)) {
    const code = (e as { code?: string }).code;
    const msg = e.message || '';
    if (code && TRANSIENT_CODES.has(code)) return true;
    if (e.name === 'TimeoutError') return true;
    if (/proxy response|tunnel failed|connect tunnel/i.test(msg)) return true;
    if (code === 'UND_ERR_ABORTED' && /\b50[23]\b/.test(msg)) return true;
  }
  return false;
}

/**
 * 手动逐跳跟随重定向，每一跳重新执行 SSRF 校验。
 * 不能用 redirect:'follow'——预检之后 fetch 自动跟随的 3xx 可把请求
 * 带进内网/元数据地址，绕过对首跳的校验。
 */
export async function fetchWithSafeRedirects(
  url: string,
  init: Omit<RequestInit, 'redirect'> = {},
  options: SafeRedirectOptions = {}
): Promise<FetchResult> {
  const { allowPrivate = false, headerTimeoutMs } = options;
  // 两个角色必须分开（#980）：allowPrivate 只决定「逐跳用哪把尺子」（下方
  // checkLiveUrlAllowed / checkUpstreamAllowed）；连接层是否放行内网要另看部署
  // 开关 LIVE_ALLOW_PRIVATE。此前把 allowPrivate 原样传进受保护作用域，而直播
  // 四个入口都无条件传 true，等于把 #941 那层连接时 DNS 校验在直播路径上整层
  // 关掉——预检放行、连接时不再复查，rebinding 域名即可读回内网响应体。
  // 取交集而非直接用开关：点播路径（allowPrivate=false）不受该开关影响，仍与
  // 修复前一样严格，开关只作用于本来就声明走直播口径的调用方。
  const connectAllowPrivate = allowPrivate && allowLivePrivate();
  return runWithSSRFProtection({ allowPrivate: connectAllowPrivate }, async () => {
    let current = url;
    // headerTimeout 超时即 abort 内部 controller；外部 signal（调用方死线/客户端断开）链入同一 controller
    const controller = new AbortController();
    if (init.signal) {
      if (init.signal.aborted) controller.abort(init.signal.reason);
      else init.signal.addEventListener('abort', () => controller.abort(init.signal?.reason), { once: true });
    }
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const verdict = allowPrivate
        ? await checkLiveUrlAllowed(current)
        : await checkUpstreamAllowed(current);
      if (!verdict.ok) {
        throw new Error(`跳转目标被拒绝: ${verdict.reason}`);
      }
      const timer = headerTimeoutMs ? setTimeout(() => controller.abort(), headerTimeoutMs) : null;
      let res: Response;
      try {
        res = await fetch(current, { ...init, signal: controller.signal, redirect: 'manual' });
      } catch (err: unknown) {
        normalizeSSRFError(err);
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!REDIRECT_STATUSES.has(res.status)) return { res, finalUrl: current };
      const location = res.headers.get('location');
      if (!location) return { res, finalUrl: current };
      current = new URL(location, current).href;
    }
    throw new Error('重定向次数过多');
  });
}

export async function fetchUpstream(url: string, options: FetchOptions = {}): Promise<Response> {
  return (await fetchUpstreamWithMeta(url, options)).res;
}

/** 同 fetchUpstream，额外返回重定向后的最终 URL */
export async function fetchUpstreamWithMeta(url: string, options: FetchOptions = {}): Promise<FetchResult> {
  const { timeoutMs = 8000, retries, safeRedirects = true, allowPrivate = false, ...init } = options;
  // 重试次数：调用方显式指定优先（含 0）；未指定时读 MAX_RETRIES（默认 1）。
  // 仅对瞬时网络错误重试，非瞬时错误（4xx、客户端主动断开）立即失败，避免无谓放大。
  const retryCount = (() => {
    if (typeof retries === 'number') return retries;
    const n = parseInt(process.env.MAX_RETRIES || '1', 10);
    return Number.isFinite(n) ? n : 1;
  })();
  // 与 fetchWithSafeRedirects 同一口径（#980）：连接层放行内网＝直播口径 + 部署开关
  const connectAllowPrivate = allowPrivate && allowLivePrivate();
  let lastError: unknown;
  for (let attempt = 0; attempt <= retryCount; attempt++) {
    // 单次超时每次重试重置；调用方传入的总死线 signal（init.signal）跨重试共享
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;
    try {
      if (!safeRedirects) {
        // 这条快捷路径不经过 fetchWithSafeRedirects 的逐跳预检，原本只靠连接层
        // Agent 兜底。开启出网代理后 ProxyAgent 由代理建立 TCP 连接并解析域名，
        // 连接层校验整层失效，必须在这里补一次应用层校验，否则代理模式下
        // 用户可控 URL 可直连内网（#992 跟进）。
        const verdict = allowPrivate
          ? await checkLiveUrlAllowed(url)
          : await checkUpstreamAllowed(url);
        if (!verdict.ok) throw new Error(`目标地址被拒绝: ${verdict.reason}`);
        try {
          const res = await runWithSSRFProtection({ allowPrivate: connectAllowPrivate }, () =>
            fetch(url, {
              ...init,
              signal,
              redirect: init.redirect ?? 'follow',
            })
          );
          return { res, finalUrl: res.url || url };
        } catch (err: unknown) {
          normalizeSSRFError(err);
        }
      }
      // 手动逐跳跟随，每一跳重新过 SSRF 校验
      return await fetchWithSafeRedirects(url, { ...init, signal }, { allowPrivate });
    } catch (err) {
      lastError = err;
      // 非瞬时错误（业务 4xx / 客户端主动断开等）不重试，直接抛出
      if (!isTransientError(err)) break;
      // 还有下一次重试则短暂退避：瞬时故障（如代理 503、连接重置）立即重试
      // 往往还没恢复，隔几百毫秒成功率明显更高。
      if (attempt < retryCount) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('上游请求失败');
}

export async function fetchUpstreamJson<T = unknown>(url: string, options: FetchOptions = {}): Promise<T> {
  const res = await fetchUpstream(url, options);
  if (!res.ok) throw new Error(`上游请求失败: ${res.status}`);
  const data = (await res.json()) as T;
  return data;
}

/** 内存 TTL 缓存（豆瓣推荐等热点数据） */
const cache = new Map<string, { value: unknown; expiresAt: number }>();

export function getCache<T>(key: string): T | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  return entry.value as T;
}

export function setCache(key: string, value: unknown, ttlMs: number): void {
  if (cache.size > 500) {
    // 简单防膨胀：超限时清掉最早过期的条目
    const now = Date.now();
    for (const [k, v] of cache) {
      if (now > v.expiresAt) cache.delete(k);
    }
    if (cache.size > 500) cache.clear();
  }
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}
