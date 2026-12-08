import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { AsyncMutex } from './async-mutex';
import { type KdfParams, randomBytes } from './encoding';
import { defaultKdfCost } from './kdf-cost';

export {
  ARGON2ID_ITERATIONS,
  ARGON2ID_MEMORY_KIB,
  ARGON2ID_PARALLELISM,
  defaultKdfCost,
  setDefaultKdfCostForTests,
} from './kdf-cost';
export type { KdfCost } from './kdf-cost';

const kdfMutex = new AsyncMutex();

type HashWasm = typeof import('hash-wasm');
let hashWasmPending: Promise<HashWasm> | null = null;

/** hash-wasm（Argon2 WASM）首次 KDF 时才加载；失败不缓存，下次重试。 */
function loadHashWasm(): Promise<HashWasm> {
  hashWasmPending ??= import('hash-wasm').catch((err: unknown) => {
    hashWasmPending = null;
    throw err;
  });
  return hashWasmPending;
}

export type KdfLockHook = {
  onEnter?: () => void;
  onLeave?: () => void;
};

let kdfLockHook: KdfLockHook | null = null;

export function setKdfLockHookForTests(hook: KdfLockHook | null): void {
  kdfLockHook = hook;
}

export const ARGON2ID_HASH_LENGTH = 32;
export const KDF_SALT_LENGTH = 16;
export const KDF_BUDGET_MEMORY_KIB_MAX = 262_144;
export const KDF_BUDGET_ITERATIONS_MAX = 10;
export const KDF_BUDGET_PARALLELISM_MAX = 4;

export class KdfParamsBudgetError extends Error {
  constructor(message = 'kdf params exceed client budget') {
    super(message);
    this.name = 'KdfParamsBudgetError';
  }
}

/** Argon2 调用前的客户端资源预算：超限直接拒绝，避免匿名 KDF 响应迫使 OOM。 */
export function assertKdfParamsWithinBudget(params: KdfParams): void {
  if (
    params.salt.byteLength !== KDF_SALT_LENGTH ||
    params.memory_kib < 8 ||
    params.memory_kib > KDF_BUDGET_MEMORY_KIB_MAX ||
    params.iterations < 1 ||
    params.iterations > KDF_BUDGET_ITERATIONS_MAX ||
    params.parallelism < 1 ||
    params.parallelism > KDF_BUDGET_PARALLELISM_MAX
  ) {
    throw new KdfParamsBudgetError();
  }
}

export interface RootKey {
  readonly publicKey: Uint8Array;
  readonly seed: Uint8Array;
  sign(message: Uint8Array): Uint8Array;
}

export interface Ed25519KeyPair {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

export interface X25519KeyPair {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

export function generateKdfParams(): KdfParams {
  return {
    salt: randomBytes(KDF_SALT_LENGTH),
    ...defaultKdfCost(),
  };
}

export async function deriveSeed(password: string, kdfParams: KdfParams): Promise<Uint8Array> {
  assertKdfParamsWithinBudget(kdfParams);
  const normalized = password.normalize('NFKC');
  const { argon2id } = await loadHashWasm();
  return kdfMutex.runExclusive(async () => {
    kdfLockHook?.onEnter?.();
    try {
      return await argon2id({
        password: new TextEncoder().encode(normalized),
        salt: new Uint8Array(kdfParams.salt),
        parallelism: kdfParams.parallelism,
        iterations: kdfParams.iterations,
        memorySize: kdfParams.memory_kib,
        hashLength: ARGON2ID_HASH_LENGTH,
        outputType: 'binary',
      });
    } finally {
      kdfLockHook?.onLeave?.();
    }
  });
}

export function rootKeyFromSeed(seed: Uint8Array): RootKey {
  if (seed.length !== 32) {
    throw new Error('Ed25519 seed must be 32 bytes');
  }
  const owned = new Uint8Array(seed);
  const publicKey = ed25519.getPublicKey(owned);
  return {
    publicKey,
    seed: owned,
    sign(message: Uint8Array): Uint8Array {
      return ed25519.sign(message, owned);
    },
  };
}

export function signEd25519(secretKey: Uint8Array, message: Uint8Array): Uint8Array {
  return ed25519.sign(message, secretKey);
}

export function verifyEd25519(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array
): boolean {
  try {
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}

export function generateEd25519KeyPair(): Ed25519KeyPair {
  return ed25519.keygen();
}

export function generateX25519KeyPair(): X25519KeyPair {
  return x25519.keygen();
}
