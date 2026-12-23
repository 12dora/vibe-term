# 单测入口与改动选择

说明 `scripts/ci/unit-tests.ts`（`test:unit` / `test:changed` / `test:failed`）如何选测试、如何切进程，以及 e2e 全量入口 `test:e2e:all`，面向改运行器或排查「为什么跑了 / 没跑某个测试」的开发者。

## 命令

| 命令 | 作用 |
| --- | --- |
| `bun run test:changed` | 工作区相对 HEAD 的改动 + 未跟踪文件 → 受影响的单测文件（`--no-renames`：改名同时计新旧路径；e2e 的 `test:e2e:changed` 共用同一口径，见 `scripts/ci/unit-changed.ts`） |
| `bun run test:changed --base origin/main` | 另并入 `origin/main...HEAD` 的已提交改动（分支整体自测；`--base` 隐含 `--changed`） |
| `… --list` | 只打印选中的测试文件与原因链，不执行 |
| `bun run test:failed` | 只重跑上次记录里失败 / 未跑完的进程 |
| `bun run test:unit` | 全量（CI 与发版用），语义不随改动选择变化 |

## 选择规则

1. **全量触发**：`bun.lock`、根 `package.json` / `tsconfig.json` / `bunfig.toml` / `biome.json`、`scripts/test/preload.ts`、`scripts/test/kdf-preload.ts`、`scripts/test/memory-db-preload.ts`、运行器自身 `scripts/ci/unit-*.ts`（不含其测试文件）。
2. **文件级反向导入图**：扫描全部 workspace 包与根 `scripts/` 的 ts/tsx（正则，不解析 AST），边包括：
   - 相对导入、`export … from`、动态 `import()`、`require`、`mock.module`；
   - 按路径引用：`resolve/join(<本文件目录>, '…', '…')`（`import.meta.dir`、`import.meta.dirname`、`dirname(fileURLToPath(import.meta.url))`，全部字面量参数依次拼接）、`new URL('…', import.meta.url)`、`` `${import.meta.dir}/…` ``；测试文件里 `./`、`../` 开头且带具体路径段的字符串字面量也算。指向文件的只精确匹配，指向目录（含 `.css`、`.json` 等非 ts 资源、迁移目录）的按前缀匹配，目录不会塌缩成其 `index.ts`；
   - 裸说明符：先按导入方所在包 `tsconfig.json` 的 `paths`（如 `apps/fe` 的 `@/*`），落不到文件时再按 workspace 包名经 `package.json` 的 `exports`（含 `*` 模式与条件导出）解析到源文件；子路径解析不到时落到包入口，绝不退化成「依赖者全部测试」。经包名导入的文件同时依赖该包 `package.json`，改 `exports` / `main` 会带上导入方的测试；
   - 测试文件按运行时位置读文件（`import.meta.dir` / `dirname` / `url`、`process.cwd()`）时：全字面量的写法按上面的路径引用精确连边；路径不全是字面量的（目录存进变量再拼、参数非字面量等）依赖本包全部非测试、非 `.md` 文件；
   - 测试文件（`*.test.ts(x)`）的改动只经导入与精确文件边传播，不经目录前缀与包级依赖（打包、扫描脚本都不读测试）；
   - 指向仓库根的路径引用不参与（运行器、dev 入口都会算仓库根）。导入图看不到读取范围的测试——从仓库根扫描源码的（`boot-graph`、`boot-lazy-imports`、`core-coverage`），以及把目录存进变量后越出本包读文件的——在 `scripts/ci/unit-packages.ts` 的 `SCAN_ROOTS` 登记所读目录或文件，只有其中非测试、非 `.md` 文件的改动会选中它们；漏登记时 `unit-graph.test.ts` 的守卫失败。

   选中 = 改动文件的反向闭包里、落在各目标单测根（如 `packages/app/src`、`apps/fe/src/`）下的 `*.test.ts(x)`，含改动的测试文件本身。
3. **包级配置**：包的 `package.json`、`bunfig.toml`、`tsconfig*.json`、bunfig 里的 preload 文件，以及 gateway 的 `drizzle/`、`drizzle.config.ts`、`env/test.env` 落入闭包时，该包全部单测都跑（preload 按导入链判断，例如改 `packages/shared/src/auth/root-key.ts` 会经 `kdf-preload.ts` 带上所有挂了它的包）。
4. `apps/fe/tests/**`（Playwright e2e）不属于单测目标，改动经 `apps/fe/scripts/e2e-affected.ts` 对 `../tests` 的目录引用只带上映射守卫 `apps/fe/src/e2e-affected.test.ts`；e2e 用例选择见 `test:e2e:changed`。

## 执行

- 选中文件按目标分组，`cwd` 为包目录（包自己的 `bunfig.toml` preload 生效）。gateway 仍按 `src` 一级目录分组。
- 串行（CI 默认 `jobs=1`）：同一目标的选中文件合成一个 `bun test` 进程，含 `mock.module(` 的文件各自独立进程。
- 并行（`--jobs N` 或 testq 授权）：gateway、`packages/app`、`packages/cli` 每个测试文件一个进程，其余包同串行规则。
- gateway 失败重试、并行失败串行复跑、`last.json` 记录与 `--failed` 规则不变。

## 局限

- 正则扫描看不到非测试文件里经变量拼出的路径（如 gateway `version.ts` 的 `resolve(dir, '../../../../packages/app/package.json')`）和子进程按命令行拉起的入口；测试经 helper 间接扫描仓库时守卫也看不到。这类依赖漏选时由 CI 全量兜底，必要时改成 `resolve(import.meta.dir, '…')` 形式或登记 `SCAN_ROOTS`。
- 枢纽文件（barrel `index.ts`、`mesh-egress.ts` 一类）的闭包天然很大，选中数会接近按目录选。
- 新增跨包读取文件的测试（或改动 `SCAN_ROOTS`）时，提交前单独跑一次 `bun test scripts/ci/unit-graph.test.ts`：它的守卫只在全量运行时才会被选中。

## e2e 全量（`test:e2e:all`）

`bun run test:e2e:all [--shards N] [--jobs N] [-- <playwright 参数>]`（`apps/fe/scripts/e2e-all.ts`）用于发版前跑完整 Playwright 用例：

- **分片**：standalone 用例默认切 8 片，`mesh-*` 单独一片。每片由 `apps/fe/scripts/e2e-shard.ts` 执行。
- **调度**：PATH 上有 `testq` 时每片各自经 `testq auto` 排队；没有则在本机并行，并行度按核数折算。`--jobs N` 限制同时执行的片数。
- **隔离**：每片独占端口段、`TMUX_TMPDIR`、数据库、vite 预构建缓存与产物目录，同一工作树可并行；会清掉 `CI`，失败不自动重试。mesh 分片用 `flock` 全机串行（没有 `flock` 时不加锁）。
- **浏览器**：没装当前 Playwright 锁定的 headless Chromium 时，改用本机版本最接近的一份（`e2e-browser.ts`），不下载；一份都没有则报错并给出安装命令。
- **结果**：末尾只有一份汇总，列出失败用例的 `文件:行 › 标题`；有失败、有分片未产出结果、或一个用例都没执行时退出码非 0。各片完整输出在 `apps/fe/test-results/e2e-all-logs/`。

e2e 用例不要依赖机器上装了哪些终端程序（vim 等）：需要全屏 TUI 时用 `apps/fe/tests/helpers/fullscreen-tui.ts`，夹具只要求 `python3`。
