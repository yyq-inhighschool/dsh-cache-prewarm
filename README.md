# dsh-cache-prewarm

打字的时候把前缀缓存焐热 —— 闲置很久的会话，等他按发送时已经是热的。

## 病

会话放着不动，KV 缓存过了 TTL 就凉；他插一句话，第一次请求要把整段上下文**全价重算**。

## 药

Client 半边挂在输入框工具行（不占地方，渲染 null），在「他要说话了」的那一刻 POST 到 Host：

- 页面重新可见（切回标签页 / App）
- 输入框拿到焦点
- 真的开始敲键盘

Host 拿该会话**上一次真实请求的形状**（system / tools / messages 原样），末尾挂一条尾巴消息、`maxTokens` 压到 1，直调 `ctx.llm.stream` 重放一遍 —— 不经过 agent 循环，**对话记录里不会多出一条**。

## 成本的实话

- **缓存已凉时才捂**：捂这一下自己也是全价重建。它**不省算力，只把他等的那一分钟挪到打字的时间里**。
- **60 秒间隔 + 20 秒内有真实请求就跳过**，所以刚聊完不会白捂。
- 每次捂热都写 `/root/projects/.dsh/prewarm.jsonl`，同时也会出现在 `usage.jsonl` 里（带 provider 自己的账），验收时两边对。

## 状态

**v0.1，2026-12-13 已在本机跑通**（客户端自动触发 3 次、2 次成功、1 次供应商报 Insufficient Balance）。设计、验收命令和首轮实测见另一个仓库的 [`PREWARM.md`](https://github.com/yyq-inhighschool/dsh-cache-optimizer/blob/master/PREWARM.md)。

## 装

bundle 形式，一个目录五个文件。装完**要重启宿主**才生效（插件在启动时装配）。

```bash
# 方式一（推荐）：GUI 里 Plugins → Add plugin → 选这个目录

# 方式二：profile 里 link 装，改代码即时生效
# 1) /root/projects/.dsh/profiles/web/package.json
#    dependencies:  "@local/dsh-cache-prewarm": "link:/root/projects/lib/dsh-cache-prewarm"
#    dsh.profile.bundles 里加一行 "@local/dsh-cache-prewarm"
# 2) node_modules/@local/dsh-cache-prewarm -> ../../../../../lib/dsh-cache-prewarm 软链
# 3) 重启宿主
```

## 怎么验

- **客户端**：页面重新可见 / 输入框拿到焦点 / 第一次敲键盘 → 自动 POST 一次（60 秒内只发一次）。
- **宿主账**：`/root/projects/.dsh/prewarm.jsonl`，每次一条 `{at, sessionId, ok, ms, chunks, messages}`。
- **供应商账**：`/root/.dsh/minimal-router/usage.jsonl` 里 `outputTokens === 1` 那条就是它。
- **状态**：`GET /api/local/dsh-cache-prewarm/warm` → `{warming, lastWarmAt, sessions:[{sessionId, ageMs}]}`（需要登录 cookie）。

## 配置

cordis 行的 `config` 覆盖这些默认值：

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | true | 关掉就整个不装上 |
| `minGapMs` | 60000 | 两次捂热最小间隔 |
| `activeMs` | 20000 | 这段时间内有真实请求就不捂 |
| `maxTokens` | 1 | 捂热请求的输出上限 |
| `timeoutMs` | 180000 | 单次硬超时（到点 abort） |
| `log` | `/root/projects/.dsh/prewarm.jsonl` | 结果日志 |
