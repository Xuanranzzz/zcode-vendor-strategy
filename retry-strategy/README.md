# retry-strategy 插件

在 ZCode 的「标准 / 激进」两套模型请求重试策略之间切换，并在每次启动时自动保持所选策略。

## 两个策略

| | 标准（原版） | 激进 |
|---|---|---|
| 重试间隔 | 指数退避 2s→4s→8s…，封顶 60s，带 50%~100% 抖动 | 线性 1-2-3-4-5s，封顶 5s，无抖动 |
| 最大重试次数 | 10 次 | 1000 次 |
| 配额类限流错误（429 / insufficient_quota 等） | 不重试，直接失败 | 持续重试（长期性配额耗尽最坏约 83 分钟后放弃） |

## 支持的 ZCode 构建

ZCode 每次发版都会重新压缩打包，压缩后的函数名/变量名会全部改名，所以锚点是**按构建分组**的，脚本先识别目标文件属于哪个构建再动手。当前支持（新→旧）：

| 构建 | 锚点 | 说明 |
|---|---|---|
| 2026-12-07 | 4 处必需 + 8 处可选 | 最新版本（`_le`/`v8e`/`nAa`/`ZPa`，枚举 `Zi`/`gs`/`Wc`）；除限流码外，另含 5 处**其它重试机制**（见下） |
| 2026-11-30 | 4 处必需 + 3 处可选 | 延迟函数新增 Retry-After 抖动分支（`Nce`/`v3e`/`Pba`/`kka`，枚举 `Ki`/`gs`/`Wc`） |
| 2026-10-19 | 4 处必需 + 3 处可选 | `_ie`/`$Le`/`Z9s`/`FHs`，枚举 `as`/`bs`/`tl`；子代理退避实现不存在 |
| 2026-10-10 | 4 处必需 + 3 处可选 | 上一版本，保留兼容 |
| 2026-09-22 | 6 处 | 旧版本，保留兼容 |

> 当前支持的构建以 `scripts/retry-patch.mjs` 的 `BUILDS` 表为准（新版本会在此追加）。脚本按目标文件自动识别属于哪一组，无需手动指定。

「可选」= 该构建里存在才替换,条目不存在时自动跳过,不影响其余片段。

- **限流码 1308/1310/1313**(2026-10-10 起):这三个限流码被拆成独立条目且仍是 `retryable:!1`,不补的话这三类限流仍会立即失败。
- **其它重试机制**(仅 2026-12-07,v0.7.0 新增):把面向瞬时/断连错误的几套独立重试上限也提到 ~1000 次,供无人值守场景——
  - 流式恢复重试上限(模型流中途断开重连,UI「重新连接中 X/10」的真身)`10 → 1001`
  - 流式恢复/busy 延迟表 `jpi` 2 项 → 预填 1001 项线性 1-5s(封顶 5s)
  - AI SDK 内置指数退避 `maxRetries 2 → 1001`
  - MCP StreamableHTTP 传输重连 `maxRetries 2 → 1001`(30s 封顶不变)
  - MCP step-up 授权重连 `1 → 1001`

识别不出构建、或任一必需片段状态不明（找不到 / 出现多次）时，脚本**拒绝修改**并报错，绝不写坏文件。届时按 `docs/ZCode重试策略修改说明.md` 最新一节重新提取锚点。

## 用法

1. 安装插件后，在输入框输入 `/retry-strategy`（或 `/retry-strategy 激进`），按提示选择「标准」或「激进」。
2. 脚本会对 `zcode.cjs` 做**精确字符串替换**(按构建自动识别;最新构建为 4 处必需 + 8 处可选),写入前做编译级语法校验,通过后原子写入。
3. **重启 ZCode 后生效**（正在运行的进程内存里仍是旧代码）。
4. 之后每次启动 ZCode，SessionStart 钩子会按上次的选择自动保持状态——即使 ZCode 更新把 `zcode.cjs` 覆盖回原版，也会自动重新应用。

## 配置目标文件

脚本默认不知道 `zcode.cjs` 在哪（不同机器安装目录不同），按以下顺序定位，满足其一即可：

1. 命令行 `--file <zcode.cjs 路径>`；
2. 环境变量 `ZCODE_RETRY_TARGET=<zcode.cjs 路径>`；
3. 用户配置文件 `~/.zcode/retry-strategy-config.json`：
   ```json
   { "zcodeCjs": "<ZCode安装目录>\\resources\\glm\\zcode.cjs" }
   ```

推荐方式 3：配置文件在用户数据目录，不随 ZCode 更新/插件更新丢失，钩子（`auto` 模式）也会自动读取。

## 目录结构

- `commands/retry-strategy.md` — `/retry-strategy` 命令：交互式选择并应用策略。
- `hooks/hooks.json` — SessionStart 钩子（matcher: startup）：启动时经 `run-apply.ps1` 以 `auto` 模式运行脚本。
- `scripts/run-apply.ps1` — 钩子启动器：优先用 `node`，没有 node 时回退到 ZCode 自带的 Electron 运行时（`ZCode.exe` + `ELECTRON_RUN_AS_NODE=1`），保证无 node 电脑上也能自动保持策略。
- `scripts/apply-retry.mjs` — 命令行入口，三种模式：
  - `apply <standard|aggressive> [--file <路径>]`：应用策略并把选择存入目标目录的 `retry-strategy-choice.json`。
  - `auto [--file <路径>]`：按已保存的选择保持状态；无选择/出错时不动文件、退出码 0、无输出。
  - `status [--file <路径>]`：只读查看当前状态，并列出每个构建、每个锚点的匹配计数。
- `scripts/retry-patch.mjs` — 补丁锚点表（按构建分组）+ 构建识别 + 替换/还原逻辑。
- `scripts/selftest.mjs` — 离线自测：不需要安装 ZCode，验证各构建的往返逐字节一致、幂等、可选锚点缺失、认不出内容时拒绝修改。

## 涉及文件

- 目标：`<ZCode安装目录>\resources\glm\zcode.cjs`（重试参数硬编码在打包的运行时里，无 JSON 配置可改）。
- 选择记录：目标同目录的 `retry-strategy-choice.json`
- 状态记录：目标同目录的 `retry-strategy-status.json`

## 安全机制

- 每个补丁片段必须精确唯一匹配；状态不明（找不到/多次出现）时拒绝修改并报错，绝不强行替换。
- 修改前用 `vm.Script` 做编译级语法校验，失败则回滚（不写入）。
- 标准 ↔ 激进互为逆操作，随时可切换回来；切换标准后与安装原版**逐字节一致**（`selftest.mjs` 与真实文件均已验证）。

## 注意事项

- 钩子通过 `scripts/run-apply.ps1` 启动脚本运行，**不要求电脑装了 node**：它优先用 PATH 上的 `node`，没有 node 时自动回退到 ZCode 自带的 Electron 运行时（`ZCode.exe` + `ELECTRON_RUN_AS_NODE=1`，已验证可跑本插件的 `.mjs`）。三种运行时定位方式：PATH 上的 `node` → 配置文件 `zcodeCjs` 反推出的 `<ZCode安装目录>\ZCode.exe` → 环境变量 `ZCODE_ELECTRON`；都找不到则静默跳过，绝不阻塞 ZCode 启动。
- 若 ZCode 更新后补丁片段匹配不上，脚本会安全地报「未能识别当前 ZCode 构建」或「片段状态不明」并拒绝修改——届时运行 `/retry-strategy` 查看具体报错，不要手工乱改打包文件。
- 应用更新不会覆盖插件（插件安装在用户数据目录，不在 ZCode 安装目录内）；但更新会覆盖 `zcode.cjs`，这正是钩子自动重新应用的原因。
