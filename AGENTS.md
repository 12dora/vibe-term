# AGENTS.md

- 本项目使用Bun.js作为js运行时：**应用运行时（`apps/gateway`、`apps/fe` 及全部测试）只跑在 Bun 上，不兼容 Node.js**。唯一例外是 `packages/app`（包名 `vibeterm-cli`）的安装/升级 CLI，它刻意保持 Node.js 兼容（`build:cli` 用 `bun build --target node`），以便用户在没有 bun 的机器上用发行 tarball 引导安装（本 fork 不发 npm，装机走 `install.sh`）。根脚本 `build:app*` / `test:app` 对应该包。如果你在调试过程中没有找到`bun`，请先尝试读取`.zshrc`中的PATH。
- 本项目的开发人员均使用简体中文（中国大陆）交流，请使用简体中文（中国大陆）回答。变量命名原则上应使用标准英语，涉及到中国大陆特有的业务场景时，可以适当使用拼音。
- 代码中除非对应业务逻辑或算法过于复杂，否则请避免出现不必要的注释。
- **本机生产 VibeTerm 只读**：即系统安装的常驻服务（监听 9883；macOS launchd label `com.vibeterm.vibeterm`，Linux systemd 用户单元 `vibeterm.service`）及其安装目录 `~/Library/Application Support/vibeterm/`（Linux `~/.local/share/vibeterm/`），含 `resources/`、`data/vibeterm.db`、`app.env`、runtime 产物。排障可读日志（`journalctl --user -u vibeterm` 或安装目录下 `vibeterm.log`）、`/healthz`，可只读打开生产库（bun:sqlite `{ readonly: true }`）；禁止写入/覆盖/删除其中任何文件、禁止 kill 或重启服务进程。验证代码改动一律在仓库内起临时实例（显式覆盖 `VIBETERM_FE_DIST_DIR`、`GATEWAY_PORT`、`VIBETERM_BIND_HOST` 等被 shell 继承的 app.env 变量）；生产更新只走正式发版 + `vibeterm upgrade`。
- **名为 `tmex` 的 tmux session 是日常工作环境**：排障时只允许只读查询（`list-windows`、`list-panes`、`display-message -p`、`show-options`、`capture-pane -p`）；严禁 attach、send-keys、resize、kill 等任何改变其状态或注入输入的操作。测试一律使用独立 tmux socket（如 `tmux -L vibeterm-e2e`）或专用测试 session 名；尤其注意 `kill-server` 作用于整个 socket，绝不允许在默认 socket 上执行。
- **三套环境（`NODE_ENV` = development / test / production）**：开发服务器走 `development`（`env/development.env`），所有测试走 `test`（`env/test.env`），`production` 仅限打包安装的常驻服务（变量来自安装版 `app.env` + `run.sh`，绝不读仓库 env 文件）。配置由共享加载器 `packages/shared/src/env/load-env.ts` 的 `loadEnv()` 在应用启动时统一加载；它是 Node-only，**不要从 `@vibeterm/shared` 浏览器侧主入口导出**（否则进前端 bundle 报 `node:fs externalized`），Node 侧一律相对 import。前端（vite）只读 `VIBETERM_GATEWAY_URL`/`FE_PORT` 两个非密钥接线值，**不加载后端 env**。环境变量前缀统一为 `VIBETERM_*`；2.0.0 升级会把安装版 `app.env` 的 `TMEX_*` 键改写成 `VIBETERM_*`（原文件备份进 `backups/`）。为覆盖未迁移与回退场景，`load-env.ts` 的 `applyLegacyEnvAliases()` 仍在启动时把残留的 `TMEX_X` 别名到未设置的 `VIBETERM_X`，读侧不需要判断前缀。个人临时覆盖写 `env/*.env.local`（已 gitignore）。详见 `docs/development/environments.md`。
- **在 worktree 里起开发服务器（`bun run dev` → `scripts/dev-supervisor.sh`，gateway `--watch` + vite）**：dev 走 `env/development.env`，其 `DATABASE_URL=./vibeterm.db` 被 `loadEnv()` 解析到**当前仓库根**——在 worktree 里即 worktree 根（一个空库），不会自动用主仓的 dev 数据。若要带主仓已有 dev 数据调试，**先从主仓文件系统复制 dev 库**（WAL 模式，三件套一起拷）：`cp <主仓根>/vibeterm.db{,-shm,-wal} <worktree根>/`（主仓根即原始 clone 路径，如 `$HOME/code/vibe-term`；复制前确认无 dev 进程占用主库）。不要把生产库复制进 worktree 当 dev 库（含密钥与会话凭据）；排障按上文只读打开。拷完直接 `bun run dev`，迁移在启动时自动应用（新 schema 会补到拷来的库上）。dev 端口 19663/19883（避开生产 9663/9883）；若主仓 dev 同时在跑，用 `env/development.env.local`（已 gitignore）覆盖 `GATEWAY_PORT`/`FE_PORT`/`VIBETERM_BASE_URL`/`VIBETERM_GATEWAY_URL` 避免端口冲突。
- **干活必须在 worktree 里**：新需求、bug 修复一律开新 worktree（`git worktree add`），**禁止在主仓工作区直接改代码**。唯一例外：对**当前已干完活的工作区**做与该任务直接相关的后续变更（如修 bug、补测试、改文档），则留在原 worktree 里完成，不要再开新 worktree。切换 worktree 前必须检查代码与 commit 的相互依赖：确认目标 worktree 的 base commit 是否包含当前工作所依赖的改动（如共享类型、DB schema、i18n key 的变更是否已落入该 worktree 可见的历史），避免在一个 worktree 里改了被另一个 worktree 依赖的接口却未提交/未同步导致编译或运行断裂。主仓工作区只用于拉取最新、管理 worktree、发版，不用于直接编码。
- **实测（live integration）**：打真实 endpoint 的测试（LLM / 搜索）用 `*.integration.ts` 命名，默认 `bun test` 不发现，只由 `test:live:*` 脚本显式跑；凭证只放 `env/test.env.local`，缺失时守卫 `requireLiveEnv`/`requireAnyLiveEnv` 报错退出（exit 1），不退化成测试 fail。详见 `docs/development/live-integration-tests.md`。
- **永远不要对生成文件跑 lint / format / fix**：包括但不限于 `packages/shared/src/i18n/resources.ts`、`packages/shared/src/i18n/types.ts`、任何 `resources/fe-dist/*`、`dist/*`、`node_modules/*`、`.wasm` 产物。生成文件由对应脚本重建（如 `bun run build:i18n`），人为 lint/format 只会和下一次生成结果打架。如果看到这些文件在 `git status` 里变化，要么是脚本刚跑过，要么是上游源文件被改了——先判断是否属于当前任务范围，不属于就 revert。
- 可用的 skill：`webapp-testing`。skills 用 `npx skills` 管理（不用 `skill-installer`）；安装第三方 skill 前先审阅来源与内容，避免引入不受控的执行逻辑。
- 使用 Plan Mode 生成计划，或实现计划时：
  - plan 中写明背景和注意事项（如参考特定旧分支），方便在没有上下文时重新开启任务
  - **仓库内不保存 prompt / plan 存档**（不要建 `prompt-archives` 之类的目录）。prompt、plan、探索记录、执行结果一律放在会话 scratchpad 或本机记忆里；只有对后续维护有价值的结论才按下方「写文档」规则沉淀到 `docs/`
  - 任务完成后把执行结果摘要写进对应的 `docs/` 文档（无对应文档则不写），不要生成单独的 result 文件
- 写文档：
  - 文档按主题放进 `docs/{architecture,operations,security,development}`，文件名用描述性 kebab-case 英文（如 `peer-direct-connect.md`），不带日期编号；同主题已有文档就更新它而不是另起一篇；新文档要补进所在目录的 `README.md`（该目录的完整清单；`docs/README.md` 只保留「快速定位」，不逐篇列出），顶部一句话说明讲什么、面向谁，不写轮次 / 实测流水
  - 用简体中文（中国大陆）、markdown 和中文标点编写
  - 受众是技术人员：语言简洁专业，阅读门槛保持在初级工程师水平；只写必要的文档，不写重复、冗余的内容（和不在代码里加不必要的注释一个道理）

## 测试入口

- 单测（`scripts/ci/unit-tests.ts`，选测规则见 `docs/development/unit-test-selection.md`）：
  - 日常：`bun run test:changed [--base <ref>]`，只跑受改动影响的单测；`--list` 只打印选中的文件与原因链。
  - 修复后：`bun run test:failed` 只重跑上次失败的目标。
  - 发布 / CI：`bun run test:unit`（全量；本机有 `testq` 时自动并行）。
  - 新增从仓库根扫描、或把目录存进变量后跨包读文件的测试，要在 `scripts/ci/unit-packages.ts` 的 `SCAN_ROOTS` 登记，并单独跑一次 `bun test scripts/ci/unit-graph.test.ts`（这个守卫只在全量时才会被选中）。
  - 不要跑 `bun run --filter '*' test`。
- e2e（Playwright，不在 CI）：`bun run test:e2e:changed [--base <ref>] [--list] [-- <playwright 参数>]` 只跑受改动影响的用例；新增用例要挂进 `apps/fe/tests/e2e-affected.ts` 的映射表（守卫单测会检查）。发版前全量用 `bun run test:e2e:all`（分片并行、末尾一份汇总，见 `docs/development/unit-test-selection.md`）。

## 参考代码和文档，不凭猜测

- 使用库的 API 前，先查本地 `node_modules` 里的源码与类型定义，或 Context7 文档；不确定的行为、参数、返回类型先验证。
- 文档不明确时看源码或示例；找依赖代码先查本地包管理器缓存，再网络搜索（注意版本匹配）。

## 遇到以下情况，先通读相关代码再定方案，并在不影响进度的前提下及时说明方案与风险

- 发现 API 与预期不符或文档有歧义
- 遇到无法自动解决的编译错误
- 业务逻辑迁移存在多种实现方式且影响较大
- 数据模型映射存在不确定性（如枚举值、JSON 结构）
- 缺少必要的数据结构、枚举、关系定义等
- 性能敏感的查询需要确认优化方案

不确定的地方直接说明，不在假设上推进。

## 完成标准

- 一次交付任务需要的全部改动：不留 TODO，不先交付简化版；遇到编译错误先找到根因，不为绕过错误改动代码结构。
