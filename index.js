/**
 * dsh-cache-prewarm —— 打字前把前缀焐热（Host 半边）
 *
 * 病：会话闲置，KV 缓存过了 TTL 就凉；他插一句话，第一次请求整段上下文全价重算。
 * 药：客户端在他 focus 输入框 / 开始打字时 POST 到这里，这里把该会话
 *     「上一次真实请求」的形状原样重放一遍（末尾挂一条 1-token 的尾巴），
 *     让重算发生在后台，等他按发送时前缀已经热了。
 *
 * 三条底线：
 *   1. 不进对话记录 —— 走 ctx.llm.stream 直调，不经过 agent 循环，transcript 不多一条。
 *   2. 不省算力只挪时间 —— 缓存已凉时，捂这一下自己也是全价重建；文档里说清楚了。
 *   3. 失败静默 —— 全程 try/catch，绝不打断真实请求。
 *
 * @module dsh-cache-prewarm
 */

import fs from 'node:fs'

/** 与 Client 半边共享的路由。 */
const ROUTE_PATH = '/api/local/dsh-cache-prewarm/warm'

/** cordis 行名。 */
const name = 'cache-prewarm'

/** 缺任一服务就整个不装上。 */
const inject = ['connection', 'agents', 'llm']

const DEFAULTS = {
  enabled: true,
  /** 两次捂热的最小间隔（毫秒）。 */
  minGapMs: 60_000,
  /** 最近 N 毫秒内有真实请求 = 正在跑 / 刚跑完，缓存是热的，别捂。 */
  activeMs: 20_000,
  /** 捂热请求的输出上限，越小越便宜。 */
  maxTokens: 1,
  /** 单次捂热的硬超时。 */
  timeoutMs: 180_000,
  /** 只记住最近 N 个会话的请求形状（每个都挂着整段上下文，别无限攒）。 */
  keep: 6,
  /** 开销与结果日志。 */
  log: '/root/projects/.dsh/prewarm.jsonl',
}

/** sessionId -> { options, at }，只存最近 keep 个。 */
const captures = new Map()
/** 正在捂热：true 时 llm/stream 里的捕获要跳过，避免自己捕自己。 */
let warming = false
let lastWarmAt = 0

function writeLog(cfg, entry) {
  try {
    fs.appendFileSync(cfg.log, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
  } catch { /* 日志失败不影响任何请求 */ }
}

function remember(id, options) {
  captures.delete(id)
  captures.set(id, { options, at: Date.now() })
  while (captures.size > DEFAULTS.keep) {
    const oldest = captures.keys().next().value
    if (oldest === undefined) break
    captures.delete(oldest)
  }
}

/**
 * 揂一次热：拿该会话上一次的请求形状，末尾加一条尾巴，maxTokens 压到最小。
 * @returns 结果摘要（也写进日志，验收靠它）。
 */
async function warm(ctx, cfg, sessionId) {
  const cap = captures.get(sessionId)
  if (cap === undefined) return { ok: false, reason: 'no-capture' }
  const now = Date.now()
  if (now - cap.at < cfg.activeMs) return { ok: false, reason: 'active' }
  if (warming) return { ok: false, reason: 'warming' }
  if (now - lastWarmAt < cfg.minGapMs) return { ok: false, reason: 'gap' }

  const base = cap.options
  const messages = Array.isArray(base.messages) ? base.messages : []
  if (messages.length === 0) return { ok: false, reason: 'no-messages' }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs)
  const options = {
    ...base,
    messages: [...messages, { role: 'user', content: [{ type: 'text', text: '.' }] }],
    maxTokens: cfg.maxTokens,
    signal: controller.signal,
  }

  warming = true
  const t0 = Date.now()
  try {
    let chunks = 0
    let failure = ''
    for await (const chunk of ctx.llm.stream(options)) {
      chunks += 1
      // 适配器的报错不抛异常，是 finish/error 块 —— 必须认出来，否则会当成捂成功
      if (chunk && chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
        failure = String((chunk.reason.failure && chunk.reason.failure.message) || 'finish/error')
      }
      if (chunk && chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'aborted') {
        failure = 'aborted'
      }
    }
    lastWarmAt = Date.now()
    const result = failure
      ? { ok: false, error: failure, ms: lastWarmAt - t0, chunks }
      : { ok: true, ms: lastWarmAt - t0, chunks, messages: messages.length }
    writeLog(cfg, { sessionId, ...result })
    return result
  } catch (error) {
    lastWarmAt = Date.now()
    const result = { ok: false, error: String((error && error.message) || error), ms: Date.now() - t0 }
    writeLog(cfg, { sessionId, ...result })
    return result
  } finally {
    clearTimeout(timer)
    warming = false
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

/**
 * @param ctx - 插件上下文。
 * @param raw - cordis 里的 config，覆盖 DEFAULTS。
 */
function apply(ctx, raw = {}) {
  const cfg = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) }
  if (cfg.enabled !== true) return

  // 1) 捕获：每次真实模型请求，记下「这个会话上次的请求形状」。
  ctx.effect(
    () =>
      ctx.on('llm/stream', function (options, next) {
        if (!warming) {
          try {
            const agent = typeof ctx.agents.currentInitiator === 'function' ? ctx.agents.currentInitiator() : undefined
            const id = agent && typeof agent.id === 'string' ? agent.id : ''
            if (id.length > 0 && options && typeof options === 'object') remember(id, { ...options })
          } catch { /* 捕获失败绝不能影响真实请求 */ }
        }
        return next()
      }),
    'cache-prewarm: capture',
  )

  // 2) 路由：客户端打字时来这里要一次捂热；GET 只报状态，方便验收。
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: ROUTE_PATH,
        methods: ['GET', 'HEAD', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET' || request.method === 'HEAD') {
            return json({
              ok: true,
              warming,
              lastWarmAt,
              sessions: [...captures.entries()].map(([id, cap]) => ({ sessionId: id, ageMs: Date.now() - cap.at })),
            })
          }
          let body
          try {
            body = await request.json()
          } catch {
            return json({ ok: false, reason: 'invalid-body' }, 400)
          }
          const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
          if (sessionId.length === 0) return json({ ok: false, reason: 'no-session' }, 400)
          const result = await warm(ctx, cfg, sessionId)
          return json(result, result.ok ? 200 : 200)
        },
      }),
    'cache-prewarm: warm route',
  )
}

export { apply, inject, name, ROUTE_PATH }
export default { name, inject, apply }
