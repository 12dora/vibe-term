export const ARGON2ID_MEMORY_KIB = 65536;
export const ARGON2ID_ITERATIONS = 3;
export const ARGON2ID_PARALLELISM = 1;

export type KdfCost = {
  readonly memory_kib: number;
  readonly iterations: number;
  readonly parallelism: number;
};

const PRODUCTION_KDF_COST: KdfCost = Object.freeze({
  memory_kib: ARGON2ID_MEMORY_KIB,
  iterations: ARGON2ID_ITERATIONS,
  parallelism: ARGON2ID_PARALLELISM,
});

let defaultCost = PRODUCTION_KDF_COST;

/** 新建口令（根密钥、中继口令）与客户端下限校验使用的 Argon2 代价；生产恒为 ARGON2ID_*。 */
export function defaultKdfCost(): KdfCost {
  return defaultCost;
}

/** 仅供测试 preload / 断言生产参数的用例使用；传 null 恢复生产代价。 */
export function setDefaultKdfCostForTests(cost: KdfCost | null): void {
  defaultCost = cost ? Object.freeze({ ...cost }) : PRODUCTION_KDF_COST;
}
