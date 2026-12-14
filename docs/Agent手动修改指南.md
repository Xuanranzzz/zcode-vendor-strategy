# ZCode 重试策略：不依赖插件的手动修改指南（给 Agent）

> 目标读者：**另一个 AI Agent**（或你自己）。本文让 Agent 直接把 ZCode 的模型重试改成「激进」策略，**不安装任何插件**。
>
> 为什么不用插件：ZCode 每次发版都会重新压缩 `zcode.cjs`，压缩后的函数名/变量名全部改名，插件里写死的锚点随之失效，每次更新都要等插件升级。本文的脚本**靠语义和正则自动发现锚点**，更新后通常直接重跑即可。

---

## 0. 一句话任务

把 ZCode 安装目录下 `resources/glm/zcode.cjs` 里的 **12 处重试参数**改成激进值，校验语法，然后重启 ZCode。

| | 标准（ZCode 原版） | 激进（本文目标） |
|---|---|---|
| 模型请求重试间隔 | 指数退避 2s→4s→8s…，封顶 60s，带抖动 | 线性 1-2-3-4-5s，封顶 5s，无抖动 |
| 模型请求最大重试 | 10 次 | 1000 次 |
| 配额/限流（429、`insufficient_quota` 等） | 不重试，直接失败 | 持续重试 |
| 流式恢复（UI「重新连接中 X/10」） | 10 次 | 1001 次 |
| AI SDK 内置退避 / MCP 重连 / step-up 授权 | 2 / 2 / 1 次 | 1001 次 |

> 最坏情况：若真的是「余额耗尽」这类长期错误，激进策略会重试约 83 分钟后才放弃。这是无人值守场景的预期行为。

---

## 1. 原理速览

`zcode.cjs` 是一个约 16MB、单行的压缩 JS 运行时。它里面有**两套互相独立**的重试：

1. **模型请求重试循环**：连接建立后模型返回 429/5xx 时触发，参数是一个对象
   `{backoffFactor, baseDelayMs, jitter, maxAttempts, maxDelayMs}`。
2. **连接层流式恢复**：长连接中途断开时触发，UI 上显示的「重新连接中 X/10」就是它，
   由独立的计数器 `streamRecoveryRetryCount` 和一张延迟表控制，**不受第 1 套的 `maxAttempts` 影响**。

此外还有 3 套更小的重试（AI SDK 内置退避、MCP 传输重连、MCP step-up 授权），本文一并处理。

### 12 个改动点

**必需（4 处）**——缺任何一处都不算改完：

| # | 改动点 | 标准 → 激进 |
|---|---|---|
| 1 | 默认重试参数对象 | `backoffFactor:2, baseDelayMs:2e3, jitter:!0, maxAttempts:11, maxDelayMs:6e4` → `1 / 1e3 / !1 / 1001 / 5e3` |
| 2 | 延迟计算函数 | 指数退避 → 线性 `min(max(0,t),5)*1e3`，封顶 `5e3` |
| 3 | 配额错误分类对象 | 共享类的 `retryable:!1` → `retryable:!0` |
| 4 | 配额码短路集合 | `new Set([18 个配额码])` → `new Set([])` |

**可选（8 处）**——存在就改，不存在跳过（旧版本可能没有）：

| # | 改动点 | 标准 → 激进 |
|---|---|---|
| 5-7 | 限流码 1308 / 1310 / 1313 的内联条目 | `retryable:!1` → `retryable:!0` |
| 8 | 流式恢复重试上限 | `10` → `1001` |
| 9 | 流式恢复/busy 延迟表 | `[1e3,2e3]` → 预填 1001 项的 `[1000,2000,3000,4000,5000,5000,…]` |
| 10 | AI SDK 内置指数退避 | `maxRetries:2` → `1001` |
| 11 | MCP StreamableHTTP 传输重连 | `maxRetries:2` → `1001`（30s 封顶保持不变） |
| 12 | MCP step-up 授权重连 | `1` → `1001` |

**明确不要动**：`1005`（归为 InvalidRequest）、`1304`/`3008`/`3009`/`3010`（ZCode 的显式策略）、上下文压缩重试、本地 `rm`/`git clone` 重试。

---

## 2. 先决条件

- Node.js 18+（`node -v` 能跑即可；ZCode 自带的运行时也能用）。
- 已安装 ZCode。
- **写权限**：如果 ZCode 装在 `Program Files` 之类受保护目录，需要用管理员终端运行。

---

## 3. 操作步骤

### 3.1 定位 `zcode.cjs`

常见默认位置（以实际安装目录为准）：

- Windows：`%LOCALAPPDATA%\Programs\ZCode\resources\glm\zcode.cjs`
- 自定义安装：任务管理器 → 找 `ZCode.exe` → 右键「打开文件所在的位置」，再进 `resources\glm\`。
- macOS：在 `ZCode.app` 包内 `Contents/Resources/glm/zcode.cjs`（同样以进程实际路径为准）。

确认方法：文件大小在 16MB 左右，内容是一行压缩 JS。

### 3.2 备份

脚本 `--apply` 时会自动备份为 `<原文件>.backup-<时间戳>`。想手动备份也可以先复制一份。

### 3.3 保存脚本

把下面代码存成 `patch-zcode-retry.mjs`（**放在独立目录**，不要放进 ZCode 安装目录）：

```js
#!/usr/bin/env node
/**
 * patch-zcode-retry.mjs — 不依赖插件，直接把 ZCode 的模型重试改成「激进」策略。
 *
 * 用法:
 *   node patch-zcode-retry.mjs --file <zcode.cjs> --status      # 只检测并打印状态
 *   node patch-zcode-retry.mjs --file <zcode.cjs> --dry-run     # 打印将要做的替换
 *   node patch-zcode-retry.mjs --file <zcode.cjs> --apply       # 备份 + 应用 + 校验 + 原子写入
 *   node patch-zcode-retry.mjs --file <zcode.cjs> --restore <备份文件>   # 用备份还原
 *
 * 设计:
 *   - 锚点靠「语义 + 正则」自动发现，不硬编码压缩后的函数名，ZCode 更新改名后通常无需改脚本；
 *   - 每个改动点都要求唯一匹配：匹配到 0 处（可选项）跳过，匹配到多处直接拒绝；
 *   - 写入前做编译校验 + 反向替换逐字节比对 + fsync 原子替换，失败不改动原文件。
 */
import fs from 'node:fs';
import vm from 'node:vm';

// ---------------- 参数 ----------------
const argv = process.argv.slice(2);
const getArg = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const target = getArg('--file') || process.env.ZCODE_CJS;
const restoreFrom = getArg('--restore');
const dryRun = argv.includes('--dry-run');
const apply = argv.includes('--apply');
const statusOnly = argv.includes('--status');

if (!target || (!statusOnly && !dryRun && !apply && !restoreFrom)) {
  console.error('用法: node patch-zcode-retry.mjs --file <zcode.cjs> [--status|--dry-run|--apply|--restore <备份>]');
  process.exit(2);
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const count = (s, n) => {
  if (!n) return 0;
  let k = 0, i = s.indexOf(n);
  while (i !== -1) { k++; i = s.indexOf(n, i + n.length); }
  return k;
};

/** 唯一匹配，否则抛错；optional 时 0 处返回 null。 */
function findOne(content, re, label, optional = false) {
  const g = re.global ? re : new RegExp(re.source, re.flags + 'g');
  const all = [...content.matchAll(g)];
  if (all.length === 0) {
    if (optional) return null;
    throw new Error(`[${label}] 匹配不到。ZCode 结构可能变了，请按文档「重新适配」一节检查。`);
  }
  if (all.length > 1) throw new Error(`[${label}] 匹配到 ${all.length} 处，锚点不唯一，拒绝继续。`);
  return all[0];
}

// ---------------- 原子写入 ----------------
function writeAtomic(file, content) {
  try {
    new vm.Script(content, { filename: 'zcode.cjs' });
  } catch (e) {
    throw new Error(`语法校验失败，已中止，未写文件。\n${String(e && e.message).slice(0, 500)}`);
  }
  const tmp = `${file}.tmp-check`;
  const mode = fs.statSync(file).mode;
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

// ---------------- 还原 ----------------
if (restoreFrom) {
  if (!fs.existsSync(restoreFrom)) {
    console.error(`备份文件不存在: ${restoreFrom}`);
    process.exit(2);
  }
  const backupContent = fs.readFileSync(restoreFrom, 'utf8');
  writeAtomic(target, backupContent);
  console.log(JSON.stringify({ ok: true, target, restoredFrom: restoreFrom, bytes: Buffer.byteLength(backupContent) }, null, 2));
  process.exit(0);
}

const original = fs.readFileSync(target, 'utf8');

// ---------------- 12 个改动点：自动发现 ----------------
const SEGS = [];

// 1) 默认重试参数对象（只替换对象字面量，后面的 `},` / `};` 原样保留）
{
  const std = '{backoffFactor:2,baseDelayMs:2e3,jitter:!0,maxAttempts:11,maxDelayMs:6e4}';
  const agg = '{backoffFactor:1,baseDelayMs:1e3,jitter:!1,maxAttempts:1001,maxDelayMs:5e3}';
  const n = count(original, std) + count(original, agg);
  if (n !== 1) throw new Error(`[默认重试参数] 标准+激进形态合计匹配 ${n} 处（应为 1）`);
  SEGS.push({ name: '默认重试参数', std, agg });
}

// 2) 延迟计算函数：三种形态（标准+Retry-After / 标准无 Retry-After / 激进）
{
  const stdWithRetryAfter = /\bfunction ([\w$]+)\(e,t,n\)\{let o=e\.baseDelayMs\*e\.backoffFactor\*\*Math\.max\(0,t-1\),i=Math\.min\(o,e\.maxDelayMs\);return ([\w$]+)\(n,o\)\?e\.jitter\?n\+Math\.round\(Math\.random\(\)\*([\w$]+)\(n\)\):n:!e\.jitter\|\|i===0\?i:Math\.round\(i\*\(\.5\+Math\.random\(\)\*\.5\)\)\}/;
  const stdPlain = /\bfunction ([\w$]+)\(e,t,n\)\{let o=e\.baseDelayMs\*e\.backoffFactor\*\*Math\.max\(0,t-1\),([is])=Math\.min\(o,e\.maxDelayMs\);return ([\w$]+)\(n,o\)\?n:!e\.jitter\|\|\2===0\?\2:Math\.round\(\2\*\(\.5\+Math\.random\(\)\*\.5\)\)\}/;
  const aggRe = /\bfunction ([\w$]+)\(e,t,n\)\{let s=Math\.min\(Math\.max\(0,t\),5\)\*1e3;return Math\.min\(([\w$]+)\(n,s\)\?n:s,5e3\)\}/;
  const m1 = findOne(original, stdWithRetryAfter, '延迟计算函数', true);
  if (m1) {
    SEGS.push({
      name: '延迟计算函数',
      std: m1[0],
      agg: `function ${m1[1]}(e,t,n){let s=Math.min(Math.max(0,t),5)*1e3;return Math.min(${m1[2]}(n,s)?n:s,5e3)}`,
    });
  } else {
    const m2 = findOne(original, stdPlain, '延迟计算函数', true);
    if (m2) {
      SEGS.push({
        name: '延迟计算函数',
        std: m2[0],
        agg: `function ${m2[1]}(e,t,n){let s=Math.min(Math.max(0,t),5)*1e3;return Math.min(${m2[3]}(n,s)?n:s,5e3)}`,
      });
    } else {
      // 已是激进态：激进形态可识别，但标准形态（含抖动辅助函数名）无法反推，故 std 置空
      const m3 = findOne(original, aggRe, '延迟计算函数');
      SEGS.push({ name: '延迟计算函数', std: null, agg: m3[0] });
    }
  }
}

// 3) 配额类错误分类：先用语义锚点（配额码 map 循环）发现共享类名
{
  const loop = findOne(
    original,
    /for\(let ([\w$]+) of\[[^\]]*"insufficient_quota"[^\]]*\]\)[\w$]+\.set\(\1,([\w$]+)\)/,
    '配额码循环'
  );
  const name = loop[2];
  const def = findOne(
    original,
    new RegExp(`${esc(name)}=\\{code:([\\w$]+)\\.ModelRateLimited,reason:([\\w$]+)\\.RateLimited,retryReason:([\\w$]+)\\.RateLimited,retryable:(!1|!0)\\}`),
    '配额错误分类'
  );
  const [, code, reason, retryReason] = def;
  const std = `${name}={code:${code}.ModelRateLimited,reason:${reason}.RateLimited,retryReason:${retryReason}.RateLimited,retryable:!1}`;
  SEGS.push({ name: '配额错误分类', std, agg: std.replace('retryable:!1', 'retryable:!0') });
}

// 4) 配额码短路集合：用语义锚点（决策为 stop/quota 的 .has 判断）发现集合名
{
  const m = findOne(original, /([\w$]+)\.has\([\w$]+\)\?\{decision:"stop",kind:"quota"\}/, '配额码短路集合');
  const name = m[1];
  const CODES = '"1005","1308","1310","1313","1316","1317","1318","1319","1320","1321","2056","20097","insufficient_quota","credit_balance_exhausted","organization_spend_limit_exceeded","project_spend_limit_exceeded","organization_usage_limit_exceeded","exceeded_current_quota_error"';
  SEGS.push({ name: '配额码短路集合', std: `${name}=new Set([${CODES}])`, agg: `${name}=new Set([])` });
}

// 5~7) 限流码 1308/1310/1313 的内联条目（不存在则跳过）
for (const code of ['1308', '1310', '1313']) {
  const m = findOne(
    original,
    new RegExp(`\\["${code}",\\{code:[\\w$]+\\.ModelRateLimited,reason:[\\w$]+\\.RateLimited,retryReason:[\\w$]+\\.RateLimited,retryable:(!1|!0)\\}\\]`),
    `限流码 ${code}`,
    true
  );
  if (!m) continue;
  SEGS.push({
    name: `限流码 ${code}`,
    std: m[0].replace(/retryable:(!0|!1)/, 'retryable:!1'),
    agg: m[0].replace(/retryable:(!0|!1)/, 'retryable:!0'),
  });
}

// 8) 流式恢复重试上限：从 `streamRecoveryRetryCount<X` 发现上限变量名
{
  const ref = findOne(original, /streamRecoveryRetryCount<([\w$]+)/, '流式恢复上限引用', true);
  if (ref) {
    const name = ref[1];
    SEGS.push({ name: '流式恢复重试上限', std: `${name}=10,`, agg: `${name}=1001,` });
  }
}

// 9) 流式恢复/busy 延迟表：从 `maxRetries:X.length` 发现表名
{
  const ref = findOne(original, /maxRetries:([\w$]+)\.length\}/, '流式恢复延迟表引用', true);
  if (ref) {
    const name = ref[1];
    const table = JSON.stringify(Array.from({ length: 1001 }, (_, i) => Math.min(i, 4) * 1000 + 1000));
    SEGS.push({ name: '流式恢复延迟表', std: `,${name}=[1e3,2e3]`, agg: `,${name}=${table}` });
  }
}

// 10) AI SDK 内置指数退避
{
  const m = findOne(original, /([\w$]+)=r\(\(\{maxRetries:e=(2|1001),initialDelayInMs:t=2e3,backoffFactor:n=2,abortSignal:o\}=\{\}\)/, 'AI SDK 内置重试', true);
  if (m) {
    SEGS.push({
      name: 'AI SDK 内置重试',
      std: m[0].replace('maxRetries:e=1001', 'maxRetries:e=2'),
      agg: m[0].replace('maxRetries:e=2,', 'maxRetries:e=1001,'),
    });
  }
}

// 11) MCP StreamableHTTP 传输重连（30s 封顶不变）
{
  const m = findOne(original, /maxReconnectionDelay:3e4,reconnectionDelayGrowFactor:1\.5,maxRetries:(2|1001)\}/, 'MCP 传输重连', true);
  if (m) {
    SEGS.push({
      name: 'MCP 传输重连',
      std: m[0].replace('maxRetries:1001}', 'maxRetries:2}'),
      agg: m[0].replace('maxRetries:2}', 'maxRetries:1001}'),
    });
  }
}

// 12) MCP step-up 授权重连：从 `_maxStepUpRetries=Math.max(0,x?.y??Z)` 发现默认值变量名
{
  const ref = findOne(original, /_maxStepUpRetries=Math\.max\(0,[\w$]+\?\.[\w$]+\?\?([\w$]+)\)/, 'step-up 默认重试', true);
  if (ref) {
    const name = ref[1];
    SEGS.push({ name: 'step-up 授权重连', std: `,${name}=1,`, agg: `,${name}=1001,` });
  }
}

// ---------------- 状态判定 ----------------
const rows = SEGS.map((s) => ({
  name: s.name,
  std: count(original, s.std),
  agg: count(original, s.agg),
  optional: !s.std || !s.agg ? true : undefined,
}));
const allStd = rows.every((r) => r.std === 1 && r.agg === 0);
const allAgg = rows.every((r) => r.agg === 1 && r.std === 0);
const state = allStd ? 'standard' : allAgg ? 'aggressive' : 'mixed/unknown';
const report = { target, bytes: Buffer.byteLength(original), state, segments: rows };

if (statusOnly) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(state === 'mixed/unknown' ? 1 : 0);
}
if (state === 'mixed/unknown') {
  console.error(JSON.stringify(report, null, 2));
  console.error('\n状态不明：各片段计数不一致。请勿手工修改，按文档「故障排查」处理。');
  process.exit(1);
}

if (state === 'aggressive') {
  console.log(JSON.stringify({ ...report, note: '已是激进策略，无需修改。还原请用 --restore <备份文件>。' }, null, 2));
  process.exit(0);
}

// ---------------- 执行 ----------------
if (dryRun) {
  console.log(JSON.stringify({ ...report, plan: SEGS.map((s) => s.name), note: '--dry-run：未写入任何文件。' }, null, 2));
  process.exit(0);
}

let content = original;
const changed = [];
for (const s of SEGS) {
  if (count(content, s.std) !== 1) throw new Error(`[${s.name}] 替换前标准形态出现 ${count(content, s.std)} 次（应为 1）`);
  content = content.split(s.std).join(s.agg);
  changed.push(s.name);
}

// 反向替换必须逐字节还原
let back = content;
for (const s of SEGS) back = back.split(s.agg).join(s.std);
if (back !== original) throw new Error('往返校验失败：反向替换不能逐字节还原，已中止，未写文件。');

// 备份 + 原子写入
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const backup = `${target}.backup-${stamp}`;
fs.copyFileSync(target, backup);
writeAtomic(target, content);

console.log(JSON.stringify({
  ok: true,
  target,
  strategy: 'aggressive',
  changed,
  backup,
  bytes: Buffer.byteLength(content),
  note: '重启 ZCode 后生效。',
}, null, 2));
```

### 3.4 检测当前状态

```bash
node patch-zcode-retry.mjs --file "<zcode.cjs 路径>" --status
```

期望输出（未打过补丁的官方版本）：

```json
{
  "state": "standard",
  "segments": [ /* 12 条，每条 std=1, agg=0 */ ]
}
```

- `state: "standard"` → 继续第 3.5 步。
- `state: "aggressive"` → 已经改过，无需操作。
- 报错「匹配不到 / 匹配到 N 处」或 `state: "mixed/unknown"` → 停止，按第 6 节排查。

> 片段总数在 **8~12** 之间：旧构建可能缺少部分可选机制（如没有 AI SDK/MCP 重连），脚本会自动跳过。只要 `state` 判定正常即可，不必强求 12 条。

### 3.5 预演（可选但推荐）

```bash
node patch-zcode-retry.mjs --file "<zcode.cjs 路径>" --dry-run
```

输出会列出 12 个改动点，且**不写任何文件**。

### 3.6 应用

```bash
node patch-zcode-retry.mjs --file "<zcode.cjs 路径>" --apply
```

脚本会依次完成：

1. 逐片段要求「标准形态恰好 1 处」；
2. 替换；
3. **反向替换并与原文件逐字节比对**（保证可完全还原）；
4. `new vm.Script()` 编译校验（等价 `node --check`）；
5. 备份为 `zcode.cjs.backup-<时间戳>`；
6. `fsync` + `rename` 原子写入（失败则原文件保持原样）。

成功输出里 `"ok": true`，并给出 `backup` 路径。

### 3.7 验证

```bash
node patch-zcode-retry.mjs --file "<zcode.cjs 路径>" --status
# 期望 "state": "aggressive"，12 条全部 std=0, agg=1

node --check "<zcode.cjs 路径>"
# 期望退出码 0、无输出
```

然后**重启 ZCode**（正在运行的进程用的是内存里的旧代码）。

---

## 4. ZCode 更新后怎么办

ZCode 更新会把 `zcode.cjs` 覆盖回原版，于是：

1. 重新执行 3.4 的 `--status`，大概率显示 `standard`；
2. 直接执行 3.6 的 `--apply` 即可。

脚本不依赖任何写死的函数名，**通常不需要改代码**。只有当你看到「匹配不到 / 不唯一」时才进入第 6 节。

---

## 5. 还原

```bash
node patch-zcode-retry.mjs --file "<zcode.cjs 路径>" --restore "<备份文件>"
```

或直接把备份文件复制回 `zcode.cjs`（复制前先退出 ZCode 更稳妥）。备份文件建议保留，直到确认新版本没问题。

---

## 6. 重新适配（脚本报「匹配不到 / 不唯一」时）

说明 ZCode 的结构真的变了。按下面顺序处理：

### 6.1 先看是哪个片段

`--status` 会把 12 个片段逐个列出来。找到 `std` 与 `agg` 都为 0 的那一行（必需片段会直接抛错并给出名字）。

### 6.2 用稳定字符串手动定位

在 `zcode.cjs` 里搜索这些**语义稳定**的字符串（函数名会变，这些不会）：

| 改动点 | 搜索特征 | 定位技巧 |
|---|---|---|
| 默认重试参数 | `backoffFactor:2,baseDelayMs:2e3` | 找到后确认对象以 `},` 还是 `};` 结尾；脚本只替换对象字面量，结尾不受影响 |
| 延迟计算函数 | `baseDelayMs*e.backoffFactor` | 全文应只有 1 处；函数形如 `function XXX(e,t,n){let o=e.baseDelayMs*...}` |
| 配额错误分类 | `ModelRateLimited,reason:` | 用「配额码 map 循环」定位共享类：搜 `insufficient_quota`，附近应有 `for(let e of[...])X.set(e,类名)` |
| 配额码短路集合 | `"insufficient_quota"` + `new Set([` | 或用语义锚点 `decision:"stop",kind:"quota"` 找到 `.has(...)` 的集合名 |
| 限流码 1308/1310/1313 | `["1308",{code:` | 内联条目，`retryable:!1` 改成 `!0` |
| 流式恢复上限 | `streamRecoveryRetryCount<` | 比较号右边就是上限变量名，再去搜 `,变量名=10,` |
| 流式恢复延迟表 | `streamRecoveryRetryCount]` | 取表变量名，搜 `,变量名=[1e3,2e3]` |
| AI SDK 退避 | `initialDelayInMs:t=2e3` | 形如 `X=r(({maxRetries:e=2,...})` |
| MCP 传输重连 | `reconnectionDelayGrowFactor:1.5` | 同一对象里的 `maxRetries:2` |
| step-up 授权 | `_maxStepUpRetry` | 找 `Math.max(0,x?.y??变量)`，变量默认值 `1` 改成 `1001` |

### 6.3 确认唯一性

每个锚点在全文必须**恰好出现 1 次**。压缩代码里变量名可能复用，务必用「全文件计数」确认；不唯一就加上下文（比如 `,` 前缀、`}` 后缀）再缩窄。

### 6.4 改脚本并重新验证

把新的正则/常量填回脚本对应位置，然后**必须**重跑：

```bash
node patch-zcode-retry.mjs --file "<zcode.cjs>" --status    # 12 条 std=1
node patch-zcode-retry.mjs --file "<zcode.cjs>" --apply     # 往返校验 + 编译校验
node patch-zcode-retry.mjs --file "<zcode.cjs>" --status    # 12 条 agg=1
```

---

## 7. 故障排查

| 现象 | 原因 / 处理 |
|---|---|
| `EACCES` / `EPERM` | 目标目录需要管理员权限；用管理员终端重跑 |
| `EBUSY` / rename 失败 | 文件被占用（杀毒、更新程序）。退出 ZCode 后重试 |
| `state: "mixed/unknown"` | 有的片段标准、有的激进，文件可能被别的方式改过。用备份还原后重跑；不要手工拼接 |
| 补丁后 ZCode 起不来 | 立即用 `--restore <备份>` 还原，并反馈具体报错 |
| 补丁成功但仍频繁失败 | 确认已**重启** ZCode；再看失败是否属于「余额耗尽」等不可恢复错误（激进策略也会在约 83 分钟后放弃） |
| 看到「重新连接中 X/10」 | 这是连接层流式恢复，改完应为 /1001；若仍是 /10，说明第 8 个片段没改成功 |

**安全底线**：只允许对上述 12 个精确字符串做替换。不要整段重写、不要 `eval`、不要关闭校验。任何「为了绕过报错」的改动都应停止。

---

## 8. 验证记录（2026-12-14 实测）

在 ZCode 2026-12-14 构建（`zcode.cjs` 16,198,741 字节）上实测：

| 检查 | 结果 |
|---|---|
| `--status`（原版） | `state: "standard"`，12 个片段全部 `std=1, agg=0` |
| `--apply` | 12 处替换，往返逐字节校验通过，编译校验通过 |
| 文件大小 | 16,198,741 → 16,203,358 字节（+4,617，主要是延迟表扩到 1001 项） |
| `--status`（补丁后） | `state: "aggressive"`，12 个片段全部 `agg=1, std=0` |
| 与插件版输出比对 | 逐字节一致 |
| `--restore <备份>` | 恢复为 16,198,741 字节，与原文件逐字节一致 |
| `--dry-run` | 不修改文件 |
| `node --check` | 退出码 0 |

---

## 9. 已知限制

- 这是对**非官方运行时**的直接修改，ZCode 升级会覆盖，需要重跑本文流程。
- 激进策略会放大大范围故障时的请求量；请只在个人使用、且理解后果的前提下使用。
- 脚本按「结构 + 语义」发现锚点，但 ZCode 若大改重试实现（例如重写为别的机制），仍可能需要人工适配。
- 修改后若出现异常，优先用备份还原并检查 ZCode 更新日志。
