/**
 * retry-patch.mjs — 重试策略补丁核心：锚点表、构建识别、应用/还原逻辑。
 *
 * 设计要点：
 *   - 锚点全部是「精确字符串」，并且要求在目标 zcode.cjs 中恰好出现 1 次；
 *   - 按 ZCode 构建分组：识别不出构建、片段状态不明时一律拒绝修改；
 *   - standard ↔ aggressive 互为逆操作，还原后与安装原版逐字节一致；
 *   - optional 片段只在部分构建中存在（缺失时跳过，不算异常）。
 *
 * ZCode 每次重新打包都会改掉压缩后的标识符（函数名/变量名），所以新增构建时
 * 需要按《ZCode重试策略修改说明》第九节重新提取锚点，再加一组 BUILDS 条目。
 */
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** 流式恢复(busy/断流重连)激进态延迟表:预填 1001 项线性 1-5s(封顶 5s)。
 *  存为数据文件避免 5KB 数组字面量塞爆本脚本;standard 用原 2 项表 jpi=[1e3,2e3]。 */
const JPI_AGG = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'jpi-aggressive.txt'), 'utf8')
);

/** needle 在 content 中出现的次数。 */
export function countOf(content, needle) {
  if (needle === '') return 0;
  let n = 0;
  let i = content.indexOf(needle);
  while (i !== -1) {
    n += 1;
    i = content.indexOf(needle, i + needle.length);
  }
  return n;
}

// ---------- 锚点常量 ----------

/** 配额类错误码短路集合的 18 个码（新旧构建完全一致）。 */
const QUOTA_CODES =
  '"1005","1308","1310","1313","1316","1317","1318","1319","1320","1321","2056","20097",' +
  '"insufficient_quota","credit_balance_exhausted","organization_spend_limit_exceeded",' +
  '"project_spend_limit_exceeded","organization_usage_limit_exceeded","exceeded_current_quota_error"';

const quotaSetStd = (v) => `${v}=new Set([${QUOTA_CODES}])`;
const quotaSetAgg = (v) => `${v}=new Set([])`;

// ---------- 其它重试/重连机制（2026-12-07 构建实测锚点，全部 optional） ----------
// 目标：把面向瞬时/断连错误的各套重试上限也提到 ~1000，让无人值守时 agent 不轻易放弃。
// 均标记 optional：条目不存在（换构建）时自动跳过，不连累核心模型重试补丁。

/** 流式恢复（UI「重新连接中 X/10」的真身）：重试上限 Lpi=10 → 1001。
 *  计数判定 Bpi(e){return e.streamRecoveryRetryCount<Lpi}。锚点带尾部逗号边界：
 *  否则 std「Lpi=10」是 agg「Lpi=1001」的前缀，替换后 std 仍匹配 → 状态不明被拒。 */
const streamRecoveryMaxStd = 'Lpi=10,';
const streamRecoveryMaxAgg = 'Lpi=1001,';

/** 流式恢复/busy 准入延迟表：standard 2 项（1s,2s，第3次起无延迟）→ 激进预填 1001 项线性 1-5s。
 *  取值 jpi[e.streamRecoveryRetryCount]；busy 路径误用 jpi.length 当 maxRetries，改表后一并变 1000 次。 */
const jpiTableStd = ',jpi=[1e3,2e3]';
const jpiTableAgg = `,jpi=${JSON.stringify(JPI_AGG)}`;

/** AI SDK 内置指数退避（generateText/streamText 底层）：maxRetries 默认 2 → 1001。 */
const aiSdkRetriesStd = 'v1a=r(({maxRetries:e=2,initialDelayInMs:t=2e3,backoffFactor:n=2,abortSignal:o}={})';
const aiSdkRetriesAgg = 'v1a=r(({maxRetries:e=1001,initialDelayInMs:t=2e3,backoffFactor:n=2,abortSignal:o}={})';

/** MCP StreamableHTTP 传输重连（SSE 断线）：maxRetries 2 → 1001，30s 封顶不变（不刷屏）。 */
const mcpReconnectStd = 'maxReconnectionDelay:3e4,reconnectionDelayGrowFactor:1.5,maxRetries:2}';
const mcpReconnectAgg = 'maxReconnectionDelay:3e4,reconnectionDelayGrowFactor:1.5,maxRetries:1001}';

/** MCP step-up 授权重连：Xza=1 → 1001。锚点带尾部 ,Qza= 边界（Xza=1 是 Xza=1001 的前缀）。 */
const stepUpRetryStd = ',Xza=1,Qza=';
const stepUpRetryAgg = ',Xza=1001,Qza=';

/** 内联限流错误码条目（模型限流，新构建里独立成条且 retryable=false）。
 *  enums 为该构建的压缩枚举命名空间（各构建不同，见对应构建组的 enums 字段）：
 *    2026-09-22 / 2026-10-10 为 Rs/vs/el，2026-10-19 为 as/bs/tl，
 *    2026-11-30 为 Ki/gs/Wc，2026-12-07 为 Zi/gs/Wc。 */
const inlineRateLimited = (code, retryable, enums) =>
  `["${code}",{code:${enums.code}.ModelRateLimited,reason:${enums.reason}.RateLimited,retryReason:${enums.retryReason}.RateLimited,retryable:${retryable}}]`;

/** 限流码 1308/1310/1313 在这些构建里是独立内联条目（retryable=false），补齐重试覆盖。
 *  这三条是同构的可选片段，统一在这里生成，新增构建时不会漏拷某一条。
 *  注：1005 归类为 InvalidRequest，保持不重试；3008/3009/3010/1304 是 ZCode 的显式策略，不动。 */
const rateLimitSegments = (enums) =>
  ['1308', '1310', '1313'].map((code) => ({
    name: `限流码 ${code}`,
    std: inlineRateLimited(code, '!1', enums),
    agg: inlineRateLimited(code, '!0', enums),
    optional: true,
  }));

// ---------- 构建 2026-12-07（当前版本，zcode.cjs 16,107,431 字节） ----------

const b20261207 = {
  enums: { code: 'Zi', reason: 'gs', retryReason: 'Wc' },
  // 延迟计算函数：与 2026-11-30 同构（含服务端 Retry-After 抖动分支 mka/b3e 的对应物 zPa/b8e）。
  // 激进版换成线性 1-5s、封顶 5s，保留 zPa(n,s)?n:... 尊重服务端 <5s 的显式等待。
  delayStd:
    'function _le(e,t,n){let o=e.baseDelayMs*e.backoffFactor**Math.max(0,t-1),i=Math.min(o,e.maxDelayMs);return zPa(n,o)?e.jitter?n+Math.round(Math.random()*b8e(n)):n:!e.jitter||i===0?i:Math.round(i*(.5+Math.random()*.5))}',
  delayAgg: 'function _le(e,t,n){let s=Math.min(Math.max(0,t),5)*1e3;return Math.min(zPa(n,s)?n:s,5e3)}',
  // 默认重试参数（maxAttempts 含首次请求，1001 = 1000 次重试；对象后随逗号）
  paramsStd: 'v8e={backoffFactor:2,baseDelayMs:2e3,jitter:!0,maxAttempts:11,maxDelayMs:6e4},',
  paramsAgg: 'v8e={backoffFactor:1,baseDelayMs:1e3,jitter:!1,maxAttempts:1001,maxDelayMs:5e3},',
  // 配额类错误分类（被 14 个配额错误码共用；oAa 是预置的可重试变体，勿混淆）
  quotaClassStd: 'nAa={code:Zi.ModelRateLimited,reason:gs.RateLimited,retryReason:Wc.RateLimited,retryable:!1}',
  quotaClassAgg: 'nAa={code:Zi.ModelRateLimited,reason:gs.RateLimited,retryReason:Wc.RateLimited,retryable:!0}',
  quotaSetStd: quotaSetStd('ZPa'),
  quotaSetAgg: quotaSetAgg('ZPa'),
};

// ---------- 构建 2026-11-30（zcode.cjs 15,913,634 字节，保留兼容） ----------

const b20261130 = {
  enums: { code: 'Ki', reason: 'gs', retryReason: 'Wc' },
  // 延迟计算函数：本构建在原指数退避+抖动之外，新增了「服务端 Retry-After 头 + 抖动」分支
  // （mka 判定 Retry-After 合法、b3e 算抖动幅度）。激进版把整段换成线性 1-5s、封顶 5s，
  // 但保留 mka(n,s)?n:... —— 服务端显式要求的等待（<5s）仍被尊重并封顶在 5s。
  delayStd:
    'function Nce(e,t,n){let o=e.baseDelayMs*e.backoffFactor**Math.max(0,t-1),i=Math.min(o,e.maxDelayMs);return mka(n,o)?e.jitter?n+Math.round(Math.random()*b3e(n)):n:!e.jitter||i===0?i:Math.round(i*(.5+Math.random()*.5))}',
  delayAgg: 'function Nce(e,t,n){let s=Math.min(Math.max(0,t),5)*1e3;return Math.min(mka(n,s)?n:s,5e3)}',
  // 默认重试参数（maxAttempts 含首次请求，1001 = 1000 次重试；对象后随逗号，非分号）
  paramsStd: 'v3e={backoffFactor:2,baseDelayMs:2e3,jitter:!0,maxAttempts:11,maxDelayMs:6e4},',
  paramsAgg: 'v3e={backoffFactor:1,baseDelayMs:1e3,jitter:!1,maxAttempts:1001,maxDelayMs:5e3},',
  // 配额类错误分类（被 14 个配额错误码共用；Dba 是预置的可重试变体，勿混淆）
  quotaClassStd: 'Pba={code:Ki.ModelRateLimited,reason:gs.RateLimited,retryReason:Wc.RateLimited,retryable:!1}',
  quotaClassAgg: 'Pba={code:Ki.ModelRateLimited,reason:gs.RateLimited,retryReason:Wc.RateLimited,retryable:!0}',
  quotaSetStd: quotaSetStd('kka'),
  quotaSetAgg: quotaSetAgg('kka'),
};

// ---------- 构建 2026-10-19（zcode.cjs 15,243,891 字节，保留兼容） ----------

const b20261019 = {
  enums: { code: 'as', reason: 'bs', retryReason: 'tl' },
  // 延迟计算函数：原按 baseDelayMs × backoffFactor^(t-1) 指数退避 + 抖动
  delayStd:
    'function _ie(e,t,n){let o=e.baseDelayMs*e.backoffFactor**Math.max(0,t-1),i=Math.min(o,e.maxDelayMs);return CHs(n,o)?n:!e.jitter||i===0?i:Math.round(i*(.5+Math.random()*.5))}',
  delayAgg: 'function _ie(e,t,n){let s=Math.min(Math.max(0,t),5)*1e3;return Math.min(CHs(n,s)?n:s,5e3)}',
  // 默认重试参数（maxAttempts 含首次请求，1001 = 1000 次重试）
  paramsStd: '$Le={backoffFactor:2,baseDelayMs:2e3,jitter:!0,maxAttempts:11,maxDelayMs:6e4};',
  paramsAgg: '$Le={backoffFactor:1,baseDelayMs:1e3,jitter:!1,maxAttempts:1001,maxDelayMs:5e3};',
  // 配额类错误分类（被 14 个配额错误码共用；X9s 是预置的可重试变体，勿混淆）
  quotaClassStd: 'Z9s={code:as.ModelRateLimited,reason:bs.RateLimited,retryReason:tl.RateLimited,retryable:!1}',
  quotaClassAgg: 'Z9s={code:as.ModelRateLimited,reason:bs.RateLimited,retryReason:tl.RateLimited,retryable:!0}',
  quotaSetStd: quotaSetStd('FHs'),
  quotaSetAgg: quotaSetAgg('FHs'),
};

// ---------- 构建 2026-10-10（上一版本，zcode.cjs 15,126,820 字节，保留兼容） ----------

const b20261010 = {
  enums: { code: 'Rs', reason: 'vs', retryReason: 'el' },
  // 延迟计算函数：原按 baseDelayMs × backoffFactor^(t-1) 指数退避 + 抖动
  delayStd:
    'function Moe(e,t,n){let o=e.baseDelayMs*e.backoffFactor**Math.max(0,t-1),i=Math.min(o,e.maxDelayMs);return iHs(n,o)?n:!e.jitter||i===0?i:Math.round(i*(.5+Math.random()*.5))}',
  delayAgg: 'function Moe(e,t,n){let s=Math.min(Math.max(0,t),5)*1e3;return Math.min(iHs(n,s)?n:s,5e3)}',
  // 默认重试参数（maxAttempts 含首次请求，1001 = 1000 次重试）
  paramsStd: 'PNe={backoffFactor:2,baseDelayMs:2e3,jitter:!0,maxAttempts:11,maxDelayMs:6e4};',
  paramsAgg: 'PNe={backoffFactor:1,baseDelayMs:1e3,jitter:!1,maxAttempts:1001,maxDelayMs:5e3};',
  // 配额类错误分类（被 14 个配额错误码共用）
  quotaClassStd: 'Aqs={code:Rs.ModelRateLimited,reason:vs.RateLimited,retryReason:el.RateLimited,retryable:!1}',
  quotaClassAgg: 'Aqs={code:Rs.ModelRateLimited,reason:vs.RateLimited,retryReason:el.RateLimited,retryable:!0}',
  quotaSetStd: quotaSetStd('hHs'),
  quotaSetAgg: quotaSetAgg('hHs'),
};

// ---------- 构建 2026-09-22（旧版本，保留兼容） ----------

const b20260922 = {
  delayStd:
    'function ire(e,t,n){let o=e.baseDelayMs*e.backoffFactor**Math.max(0,t-1),s=Math.min(o,e.maxDelayMs);return y4s(n,o)?n:!e.jitter||s===0?s:Math.round(s*(.5+Math.random()*.5))}',
  delayAgg: 'function ire(e,t,n){let s=Math.min(Math.max(0,t),5)*1e3;return Math.min(y4s(n,s)?n:s,5e3)}',
  paramsStd: 'EDe={backoffFactor:2,baseDelayMs:2e3,jitter:!0,maxAttempts:11,maxDelayMs:6e4};',
  paramsAgg: 'EDe={backoffFactor:1,baseDelayMs:1e3,jitter:!1,maxAttempts:1001,maxDelayMs:5e3};',
  // 旧构建专有：动态工作流子代理的瞬态退避
  subDelayStd: 'function nWo(e,t=Math.random){let n=Math.min(kWa,wWa*2**(e-1));return Math.round(n*(.5+.5*t()))}',
  subDelayAgg: 'function nWo(e,t=Math.random){return Math.min(Math.max(0,e)*1e3,kWa)}',
  subConstStd: 'wWa=2e3,kWa=6e4;',
  subConstAgg: 'wWa=1e3,kWa=5e3;',
  quotaClassStd: '$Ns={code:Cs.ModelRateLimited,reason:_s.RateLimited,retryReason:Qc.RateLimited,retryable:!1}',
  quotaClassAgg: '$Ns={code:Cs.ModelRateLimited,reason:_s.RateLimited,retryReason:Qc.RateLimited,retryable:!0}',
  quotaSetStd: quotaSetStd('I4s'),
  quotaSetAgg: quotaSetAgg('I4s'),
};

// ---------- 构建表（新构建在前；识别时取匹配数最多的一组） ----------

export const BUILDS = [
  {
    id: '2026-12-07',
    note: 'ZCode 2026-12-07 构建（zcode.cjs 16,107,431 字节，函数名 _le/v8e/nAa/ZPa，枚举 Zi/gs/Wc；延迟函数仍含 Retry-After 抖动分支 zPa/b8e）',
    segments: [
      { name: '延迟计算函数', std: b20261207.delayStd, agg: b20261207.delayAgg },
      { name: '默认重试参数', std: b20261207.paramsStd, agg: b20261207.paramsAgg },
      { name: '配额错误分类', std: b20261207.quotaClassStd, agg: b20261207.quotaClassAgg },
      { name: '配额码短路集合', std: b20261207.quotaSetStd, agg: b20261207.quotaSetAgg },
      // 限流码 1308/1310/1313 仍是独立内联条目（retryable=false），枚举命名空间本轮 code 换成 Zi
      ...rateLimitSegments(b20261207.enums),
      // ===== 其它重试/重连机制：把瞬时/断连类错误也提到 ~1000 次，供无人值守（全部 optional） =====
      // 流式恢复重试上限 Lpi=10 → 1001（UI「重新连接中 X/10」的真身）
      { name: '流式恢复重试上限', std: streamRecoveryMaxStd, agg: streamRecoveryMaxAgg, optional: true },
      // 流式恢复/busy 延迟表 jpi 2 项 → 预填 1001 项线性 1-5s（busy 路径误用 jpi.length 当 maxRetries，一并变 1000 次）
      { name: '流式恢复延迟表', std: jpiTableStd, agg: jpiTableAgg, optional: true },
      // AI SDK 内置指数退避 maxRetries 2 → 1001（纯 HTTP 幂等）
      { name: 'AI SDK 内置重试', std: aiSdkRetriesStd, agg: aiSdkRetriesAgg, optional: true },
      // MCP StreamableHTTP 传输重连 maxRetries 2 → 1001（30s 封顶不变，不刷屏）
      { name: 'MCP 传输重连', std: mcpReconnectStd, agg: mcpReconnectAgg, optional: true },
      // MCP step-up 授权重连 Xza 1 → 1001
      { name: 'step-up 授权重连', std: stepUpRetryStd, agg: stepUpRetryAgg, optional: true },
    ],
  },
  {
    id: '2026-11-30',
    note: 'ZCode 2026-11-30 构建（zcode.cjs 15,913,634 字节，函数名 Nce/v3e/Pba/kka，枚举 Ki/gs/Wc；延迟函数新增 Retry-After 抖动分支 mka/b3e）',
    segments: [
      { name: '延迟计算函数', std: b20261130.delayStd, agg: b20261130.delayAgg },
      { name: '默认重试参数', std: b20261130.paramsStd, agg: b20261130.paramsAgg },
      { name: '配额错误分类', std: b20261130.quotaClassStd, agg: b20261130.quotaClassAgg },
      { name: '配额码短路集合', std: b20261130.quotaSetStd, agg: b20261130.quotaSetAgg },
      // 限流码 1308/1310/1313 仍是独立内联条目（retryable=false），枚举命名空间本轮换成 Ki/gs/Wc
      ...rateLimitSegments(b20261130.enums),
    ],
  },
  {
    id: '2026-10-19',
    note: 'ZCode 2026-10-19 构建（zcode.cjs 15,243,891 字节，函数名 _ie/$Le/Z9s/FHs，枚举 as/bs/tl）',
    segments: [
      { name: '延迟计算函数', std: b20261019.delayStd, agg: b20261019.delayAgg },
      { name: '默认重试参数', std: b20261019.paramsStd, agg: b20261019.paramsAgg },
      { name: '配额错误分类', std: b20261019.quotaClassStd, agg: b20261019.quotaClassAgg },
      { name: '配额码短路集合', std: b20261019.quotaSetStd, agg: b20261019.quotaSetAgg },
      // 限流码 1308/1310/1313 仍是独立内联条目（retryable=false），枚举命名空间本轮换成 as/bs/tl
      ...rateLimitSegments(b20261019.enums),
    ],
  },
  {
    id: '2026-10-10',
    note: 'ZCode 2026-10-10 构建（zcode.cjs 15,126,820 字节，函数名 Moe/PNe/Aqs/hHs，枚举 Rs/vs/el）',
    segments: [
      { name: '延迟计算函数', std: b20261010.delayStd, agg: b20261010.delayAgg },
      { name: '默认重试参数', std: b20261010.paramsStd, agg: b20261010.paramsAgg },
      { name: '配额错误分类', std: b20261010.quotaClassStd, agg: b20261010.quotaClassAgg },
      { name: '配额码短路集合', std: b20261010.quotaSetStd, agg: b20261010.quotaSetAgg },
      // 以下三条补齐本次构建把 4 个配额码拆成内联条目后丢失的重试覆盖（1005 归类为
      // InvalidRequest，保持不重试；3008/3009/3010/1304 是 ZCode 的显式策略，不动）。
      ...rateLimitSegments(b20261010.enums),
    ],
  },
  {
    id: '2026-09-22',
    note: 'ZCode 2026-09-22 构建（函数名 ire/EDe/nWo/$Ns/I4s）',
    segments: [
      { name: '延迟计算函数', std: b20260922.delayStd, agg: b20260922.delayAgg },
      { name: '默认重试参数', std: b20260922.paramsStd, agg: b20260922.paramsAgg },
      { name: '子代理退避函数', std: b20260922.subDelayStd, agg: b20260922.subDelayAgg },
      { name: '子代理退避常量', std: b20260922.subConstStd, agg: b20260922.subConstAgg },
      { name: '配额错误分类', std: b20260922.quotaClassStd, agg: b20260922.quotaClassAgg },
      { name: '配额码短路集合', std: b20260922.quotaSetStd, agg: b20260922.quotaSetAgg },
    ],
  },
];

// ---------- 构建识别与状态 ----------

function scoreBuild(build, content) {
  let score = 0;
  for (const s of build.segments) {
    if (countOf(content, s.std) === 1 || countOf(content, s.agg) === 1) score += 1;
  }
  return score;
}

/** 识别当前文件属于哪个构建；识别不出返回 null。
 *  识别门槛：必需片段须命中「多数」（≥3/4 向上取整）。仅命中个别片段（残缺/被改版的文件）
 *  一律判为无法识别，避免误判后用错锚点集，把判断留给逐片段守卫之前就挡住。 */
export function detectBuild(content) {
  let best = null;
  for (const build of BUILDS) {
    const required = build.segments.filter((s) => s.optional !== true).length;
    const threshold = Math.ceil(required * 0.75);
    const score = scoreBuild(build, content);
    if (score >= threshold && (best === null || score > best.score)) best = { build, score };
  }
  return best;
}

/** 供 status 使用：每个构建、每个锚点的匹配计数。 */
export function buildReport(content) {
  return BUILDS.map((build) => ({
    id: build.id,
    note: build.note,
    matched: scoreBuild(build, content),
    segments: build.segments.map((s) => ({
      name: s.name,
      optional: s.optional === true,
      std: countOf(content, s.std),
      agg: countOf(content, s.agg),
    })),
  }));
}

/** 当前策略：standard / aggressive / partial / unknown。 */
export function currentStrategyOf(content) {
  const det = detectBuild(content);
  if (!det) return 'unknown';
  const required = det.build.segments.filter((s) => s.optional !== true);
  const std = required.filter((s) => countOf(content, s.std) === 1).length;
  const agg = required.filter((s) => countOf(content, s.agg) === 1).length;
  if (std === required.length && agg === 0) return 'standard';
  if (agg === required.length && std === 0) return 'aggressive';
  return 'partial';
}

// ---------- 应用 / 还原 ----------

/**
 * 纯函数：算出把 original 变成目标策略后的内容。
 * @returns {{build:string, changed:boolean, content:string, messages:string[]}}
 */
export function planApply(original, strategy) {
  if (strategy !== 'standard' && strategy !== 'aggressive') {
    throw new Error(`未知策略「${strategy}」，只能是 standard 或 aggressive。`);
  }
  const det = detectBuild(original);
  if (!det) {
    throw new Error(
      '未能识别当前 ZCode 构建：补丁锚点一个都匹配不到，目标文件可能已被 ZCode 更新改版。\n' +
        '请运行 status 查看每个锚点的匹配情况，并按《ZCode重试策略修改说明》第十节重新提取锚点。'
    );
  }
  const { build } = det;
  let content = original;
  const messages = [];
  for (const seg of build.segments) {
    const from = strategy === 'aggressive' ? seg.std : seg.agg;
    const to = strategy === 'aggressive' ? seg.agg : seg.std;
    const fromCount = countOf(content, from);
    const toCount = countOf(content, to);
    if (fromCount === 0 && toCount > 0) {
      // 已是目标状态——但目标串必须恰好 1 次；出现多次说明文件被改坏/被篡改，拒绝。
      if (toCount !== 1) {
        throw new Error(
          `[${build.id}] 片段「${seg.name}」已是目标状态，但目标串出现 ${toCount} 次（应为 1 次），` +
            '状态不明，拒绝修改。可运行 status 查看详情。'
        );
      }
      continue; // 已是目标状态
    }
    if (fromCount === 0 && toCount === 0) {
      if (seg.optional === true) continue; // 该构建没有这个可选锚点
      throw new Error(
        `[${build.id}] 片段「${seg.name}」既匹配不到原文也匹配不到目标串，` +
          '目标文件可能已被 ZCode 更新改版。请勿手工强行修改，可运行 status 查看详情。'
      );
    }
    if (fromCount !== 1 || toCount > 0) {
      throw new Error(
        `[${build.id}] 片段「${seg.name}」状态不明（原文 ${fromCount} 次、目标 ${toCount} 次），拒绝修改。`
      );
    }
    content = content.split(from).join(to);
    messages.push(`${seg.name}: 已替换`);
  }
  return { build: build.id, changed: content !== original, content, messages };
}

/** 写入前做编译级语法校验（等价于 node --check），通过后原子替换。
 *  原子性：写同目录 tmp → fsync 落盘 → 继承原文件权限 → rename 覆盖；
 *  任一步失败（如目标被占用）则清理 tmp，目标文件保持原样。 */
export function writeTargetAtomic(target, content) {
  try {
    new vm.Script(content, { filename: 'zcode.cjs' });
  } catch (e) {
    throw new Error(
      `语法校验失败，已回滚，未修改任何文件。\n${String(e && e.message ? e.message : e).slice(0, 800)}`
    );
  }
  const tmp = `${target}.tmp-check`;
  let mode;
  try {
    mode = fs.statSync(target).mode; // 继承原文件权限位
  } catch {
    mode = undefined;
  }
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', mode);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd); // rename 前确保落盘，避免极端掉电产出损坏文件
    fs.renameSync(tmp, target);
  } catch (e) {
    throw new Error(
      `写入失败，已回滚，目标文件保持原样。\n${String(e && e.message ? e.message : e).slice(0, 800)}`
    );
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* 已关闭则忽略 */ }
    try { fs.rmSync(tmp, { force: true }); } catch { /* rename 成功后 tmp 已不存在 */ }
  }
}

/** 对磁盘上的目标文件应用策略。 */
export function applyToState(target, strategy) {
  const original = fs.readFileSync(target, 'utf8');
  const plan = planApply(original, strategy);
  if (plan.changed) writeTargetAtomic(target, plan.content);
  return { target, strategy, build: plan.build, changed: plan.changed, messages: plan.messages };
}
