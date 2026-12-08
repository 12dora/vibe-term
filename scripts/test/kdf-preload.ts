// 单元测试进程的 Argon2 代价压到 assertKdfParamsWithinBudget 接受的下限，断言生产参数的用例自行恢复。
// 相对路径导入：根 node_modules 无 @vibeterm/shared 的 workspace symlink。
import { setDefaultKdfCostForTests } from '../../packages/shared/src/auth/kdf-cost';

setDefaultKdfCostForTests({ memory_kib: 8, iterations: 1, parallelism: 1 });
