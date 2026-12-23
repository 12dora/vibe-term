// Playwright JSON 报告 → 分片结果。分片进程把它编成一行打到标准输出，汇总方从日志里取回
// （分片可能在别的机器上执行，不共享文件系统）。
export type ShardResult = {
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  /** `文件:行 › 标题` */
  failures: string[];
  /** 不属于任何用例的错误（服务起不来、用例文件加载失败等） */
  errors: string[];
};

type JsonSpec = {
  title: string;
  file: string;
  line: number;
  tests: { status: 'expected' | 'unexpected' | 'flaky' | 'skipped' }[];
};
type JsonSuite = { specs?: JsonSpec[]; suites?: JsonSuite[] };
export type JsonReport = {
  suites: JsonSuite[];
  errors?: { message?: string }[];
  stats: { expected: number; unexpected: number; flaky: number; skipped: number };
};

const RESULT_PREFIX = '@@e2e-shard-result ';

function specsOf(suites: readonly JsonSuite[]): JsonSpec[] {
  return suites.flatMap((suite) => [...(suite.specs ?? []), ...specsOf(suite.suites ?? [])]);
}

export function summarize(report: JsonReport): ShardResult {
  const failed = specsOf(report.suites).filter((spec) =>
    spec.tests.some((test) => test.status === 'unexpected')
  );
  return {
    passed: report.stats.expected,
    failed: report.stats.unexpected,
    flaky: report.stats.flaky,
    skipped: report.stats.skipped,
    failures: failed.map((spec) => `${spec.file}:${spec.line} › ${spec.title}`),
    errors: (report.errors ?? []).map((error) => (error.message ?? '').split('\n')[0] ?? ''),
  };
}

export function encodeResult(result: ShardResult): string {
  return RESULT_PREFIX + JSON.stringify(result);
}

export function decodeResult(output: string): ShardResult | null {
  const at = output.lastIndexOf(RESULT_PREFIX);
  if (at < 0) return null;
  const line = output.slice(at + RESULT_PREFIX.length).split('\n')[0] ?? '';
  try {
    return JSON.parse(line) as ShardResult;
  } catch {
    return null;
  }
}
