# AGENTS.md

- 本项目使用Bun.js作为js运行时：**应用运行时（`apps/gateway`、`apps/fe` 及全部测试）只跑在 Bun 上，不兼容 Node.js**。唯一例外是 `packages/app`（包名 `vibeterm-cli`）的安装/升级 CLI，它刻意保持 Node.js 兼容（`build:cli` 用 `bun build --target node`），以便用户在没有 bun 的机器上用发行 tarball 引导安装（本 fork 不发 npm，装机走 `install.sh`）。根脚本 `build:app*` / `test:app` 对应该包。如果你在调试过程中没有找到`bun`，请先尝试读取`.zshrc`中的PATH。
- 本项目的开发人员均使用简体中文（中国大陆）交流，请使用简体中文（中国大陆）回答。变量命名原则上应使用标准英语，涉及到中国大陆特有的业务场景时，可以适当使用拼音。
- 代码中除非对应业务逻辑或算法过于复杂，否则请避免出现不必要的注释。
- LLM思考过程应尽量用中文展示。
- **本机生产 VibeTerm 只读**：即系统安装的常驻服务（监听 9883；macOS launchd label `com.vibeterm.vibeterm`，Linux systemd 用户单元 `vibeterm.service`）及其安装目录 `~/Library/Application Support/vibeterm/`（Linux `~/.local/share/vibeterm/`），含 `resources/`、`data/vibeterm.db`、`app.env`、runtime 产物。排障可读日志（`journalctl --user -u vibeterm` 或安装目录下 `vibeterm.log`）、`/healthz`，可只读打开生产库（bun:sqlite `{ readonly: true }`）；禁止写入/覆盖/删除其中任何文件、禁止 kill 或重启服务进程。验证代码改动一律在仓库内起临时实例（显式覆盖 `VIBETERM_FE_DIST_DIR`、`GATEWAY_PORT`、`VIBETERM_BIND_HOST` 等被 shell 继承的 app.env 变量）；生产更新只走正式发版 + `vibeterm upgrade`。
- **名为 `tmex` 的 tmux session 是日常工作环境**：排障时只允许只读查询（`list-windows`、`list-panes`、`display-message -p`、`show-options`、`capture-pane -p`）；严禁 attach、send-keys、resize、kill 等任何改变其状态或注入输入的操作。测试一律使用独立 tmux socket（如 `tmux -L vibeterm-e2e`）或专用测试 session 名；尤其注意 `kill-server` 作用于整个 socket，绝不允许在默认 socket 上执行。
- **三套环境（`NODE_ENV` = development / test / production）**：开发服务器走 `development`（`env/development.env`），所有测试走 `test`（`env/test.env`），`production` 仅限打包安装的常驻服务（变量来自安装版 `app.env` + `run.sh`，绝不读仓库 env 文件）。配置由共享加载器 `packages/shared/src/env/load-env.ts` 的 `loadEnv()` 在应用启动时统一加载；它是 Node-only，**不要从 `@vibeterm/shared` 浏览器侧主入口导出**（否则进前端 bundle 报 `node:fs externalized`），Node 侧一律相对 import。前端（vite）只读 `VIBETERM_GATEWAY_URL`/`FE_PORT` 两个非密钥接线值，**不加载后端 env**。环境变量前缀统一为 `VIBETERM_*`；2.0.0 升级会把安装版 `app.env` 的 `TMEX_*` 键改写成 `VIBETERM_*`（原文件备份进 `backups/`）。为覆盖未迁移与回退场景，`load-env.ts` 的 `applyLegacyEnvAliases()` 仍在启动时把残留的 `TMEX_X` 别名到未设置的 `VIBETERM_X`，读侧不需要判断前缀。个人临时覆盖写 `env/*.env.local`（已 gitignore）。详见 `docs/development/environments.md`。
- **在 worktree 里起开发服务器（`bun run dev` → `scripts/dev-supervisor.sh`，gateway `--watch` + vite）**：dev 走 `env/development.env`，其 `DATABASE_URL=./vibeterm.db` 被 `loadEnv()` 解析到**当前仓库根**——在 worktree 里即 worktree 根（一个空库），不会自动用主仓的 dev 数据。若要带主仓已有 dev 数据调试，**先从主仓文件系统复制 dev 库**（WAL 模式，三件套一起拷）：`cp <主仓根>/vibeterm.db{,-shm,-wal} <worktree根>/`（主仓根即原始 clone 路径，如 `$HOME/code/vibe-term`；复制前确认无 dev 进程占用主库）。不要把生产库复制进 worktree 当 dev 库（含密钥与会话凭据）；排障按上文只读打开。拷完直接 `bun run dev`，迁移在启动时自动应用（新 schema 会补到拷来的库上）。dev 端口 19663/19883（避开生产 9663/9883）；若主仓 dev 同时在跑，用 `env/development.env.local`（已 gitignore）覆盖 `GATEWAY_PORT`/`FE_PORT`/`VIBETERM_BASE_URL`/`VIBETERM_GATEWAY_URL` 避免端口冲突。
- **干活必须在 worktree 里**：新需求、bug 修复一律开新 worktree（`git worktree add`），**禁止在主仓工作区直接改代码**。唯一例外：对**当前已干完活的工作区**做与该任务直接相关的后续变更（如修 bug、补测试、改文档），则留在原 worktree 里完成，不要再开新 worktree。切换 worktree 前必须检查代码与 commit 的相互依赖：确认目标 worktree 的 base commit 是否包含当前工作所依赖的改动（如共享类型、DB schema、i18n key 的变更是否已落入该 worktree 可见的历史），避免在一个 worktree 里改了被另一个 worktree 依赖的接口却未提交/未同步导致编译或运行断裂。主仓工作区只用于拉取最新、管理 worktree、发版，不用于直接编码。
- **实测（live integration）**：打真实 endpoint 的测试（LLM / 搜索）用 `*.integration.ts` 命名，默认 `bun test` 不发现，只由 `test:live:*` 脚本显式跑；凭证只放 `env/test.env.local`，缺失时守卫 `requireLiveEnv`/`requireAnyLiveEnv` 报错退出（exit 1），不退化成测试 fail。详见 `docs/development/live-integration-tests.md`。
- **永远不要对生成文件跑 lint / format / fix**：包括但不限于 `packages/shared/src/i18n/resources.ts`、`packages/shared/src/i18n/types.ts`、任何 `resources/fe-dist/*`、`dist/*`、`node_modules/*`、`.wasm` 产物。生成文件由对应脚本重建（如 `bun run build:i18n`），人为 lint/format 只会和下一次生成结果打架。如果看到这些文件在 `git status` 里变化，要么是脚本刚跑过，要么是上游源文件被改了——先判断是否属于当前任务范围，不属于就 revert。
- 可用的skills：`frontend-design`、`webapp-testing`、`fullstack-developer`。
- 使用Plan Mode生成计划，或尝试实现计划时：
  - plan中需要介绍背景和注意事项（如参考特定旧分支），方便没有上下文的情况重新开启任务
  - **仓库内不保存 prompt / plan 存档**（不要建 `prompt-archives` 之类的目录）。prompt、plan、探索记录、执行结果一律放在会话 scratchpad 或本机记忆里；只有对后续维护有价值的结论才按下方「写文档」规则沉淀到 `docs/`
  - 任务完成后把执行结果摘要写进对应的 `docs/` 文档（无对应文档则不写），不要生成单独的 result 文件
- 写文档：
  - 文档按主题放进 `docs/{architecture,operations,security,development}`，文件名用描述性 kebab-case 英文（如 `peer-direct-connect.md`），不带日期编号；同主题已有文档就更新它而不是另起一篇；新文档要补进所在目录的 `README.md`（该目录的完整清单；`docs/README.md` 只保留「快速定位」，不再逐篇列出），顶部一句话说明讲什么、面向谁，不写轮次 / 实测流水
  - 文档内容应该同时使用简体中文（中国大陆）编写，使用markdown格式，并使用中文标点符号
  - 文档的预期受众为技术人员，应使用简洁、专业的语言，尽量使用专业术语，避免使用过于复杂的句式和词汇
  - 原则上文档应包含背景、目标、设计思路、任务清单、验收标准、风险评估、迁移计划、注意事项等内容，但内容应由实际情况决定，不要生搬硬套。
  - 文档的阅读门槛保持在初级工程师水平，只写专业、必要的文档，不要写无用、重复、冗余的文档（和不要在代码中加入不必要的注释一个道理）。

## 执行原则（重要）

- 单测入口（`scripts/ci/unit-tests.ts`）：
  - 日常：`bun run test:changed [--base <ref>]`（改动 = 工作区相对 HEAD + 未跟踪文件，给 `--base` 时并入 `<ref>...HEAD` 的已提交改动，如分支对 `origin/main`）。改名同时计旧路径。按全仓文件级反向导入图（相对导入、`import.meta.dir`/`import.meta.url` 路径引用、workspace 包名 / tsconfig 别名经 `exports` 解析到源文件，包名导入另连该包 `package.json`）只选闭包内的单测文件；按运行时位置（`import.meta.dir`/`url`、`process.cwd()`）读文件且路径不全是字面量的测试依赖本包全部源文件（全字面量的精确连边），越出本包且导入图看不到读取范围的（从仓库根扫描、目录存进变量后再拼）须在 `scripts/ci/unit-packages.ts` 的 `SCAN_ROOTS` 登记（守卫单测强制）；包的 `package.json`/`bunfig.toml`（含 preload 及其导入链）/`tsconfig*.json` 改动跑该包全部单测；`apps/fe/tests/**`（Playwright）改动只带上 e2e 映射守卫单测；无改动立刻退出 0。`--list` 只打印选中的测试文件与原因链。详见 `docs/development/unit-test-selection.md`。
  - 修复后：`bun run test:failed` 只重跑上次失败的目标（记录在 `node_modules/.cache/vibeterm-unit/last.json`，每个目标结束即落盘；中断时未跑完的目标也算失败）。
  - 发布 / CI：`bun run test:unit`（全量）。本机 PATH 上有 `testq` 且未给 `--jobs` 时自动持有一个授权并按授权数并行，否则串行（CI）；也可显式 `--jobs N`；并行时 gateway、`packages/app`、`packages/cli` 每个测试文件一个进程。只有一个目标时直接串行；并行第一轮失败的目标会串行重跑一次，以重跑结果为准。
  - 不要跑 `bun run --filter '*' test`。
  - e2e（Playwright，不在 CI）：`bun run test:e2e:changed [--base <ref>] [--list] [-- <playwright 参数>]`（根与 `apps/fe` 均可）只跑受改动影响的用例，改动口径同 `test:changed`（`--base` 并入 `<ref>...HEAD`）；用例改动 → 自身，`tests/helpers` 等 → 导入它的用例，源码 → `apps/fe/tests/e2e-affected.ts` 的映射表，运行时共用代码与未映射源码 → 冒烟集；mesh 用例自动分组并带 `--project=mesh`。新增用例必须挂进映射表（`src/e2e-affected.test.ts` 守卫）。发版前全量仍用 `cd apps/fe && bun run test:e2e`。

## **始终参考代码和文档，禁止猜测**

- 每次使用各种库的 API 前，必须查阅源码 docs.rs 或 Context7 文档
- 不确定的 API 行为、参数、返回类型必须先验证
- 遇到文档不明确的情况，优先查看源码或示例
- **查找依赖代码的优先顺序**：
  1. 本地包管理器的缓存
  2. 网络搜索（注意版本匹配）

## Skills 管理（重要）

- 本项目的 skills 统一使用 `npx skills` 管理，禁止再使用/提及 `skill-installer`。
- 常用命令（按需选择项目级或全局）：
  - 列表：`npx --yes skills list`（全局：`npx --yes skills list -g`）
  - 搜索：`npx --yes skills find <keyword>`
  - 安装：`npx --yes skills add <owner/repo@skill> -y`（全局：加 `-g`）
  - 移除：`npx --yes skills remove <skillName> -y`
  - 检查更新：`npx --yes skills check`
  - 更新：`npx --yes skills update`
- 注意：安装第三方 skills 前先审阅来源与内容，避免引入不受控的执行逻辑。

## 遇到以下情况请**全局分析代码并结合上下文结构性思考解决方案**，并在不影响进度的前提下将解决方案和风险及时输出

- 发现 API 与预期不符或文档有歧义
- 遇到无法自动解决的编译错误
- 业务逻辑迁移存在多种实现方式且影响较大
- 数据模型映射存在不确定性（如枚举值、JSON 结构）
- 缺少必要的数据结构、枚举、关系定义等
- 性能敏感的查询需要确认优化方案

## **透明沟通**

- 明确说明当前进度和遇到的问题
- 提供足够的上下文信息供决策
- 不隐藏不确定性，不做假设性推进

## 保持专业、高效执行

- 尽量一次性完成任务，不要老扯什么工作量大，如果觉得工作量大就自己开subagent拆解任务，停下来就是浪费所有人的时间。
- **严禁有任何偷懒行为，包括但不限于不想做、留todo、先写简单版本、因为暂时解决不了编译问题乱改代码结构等等**
