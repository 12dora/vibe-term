import type { CommandResult } from '../tmux-client/external/types';

/** 单条外部命令（tmux、vm_stat）的硬超时。 */
export const OVERVIEW_COMMAND_TIMEOUT_MS = 1500;

/** 超时或起不来返回 null；超时的进程直接杀掉，不等它的管道关闭。 */
export async function runBounded(
  argv: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
): Promise<CommandResult | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const child = Bun.spawn(argv, {
      env: options.env ?? process.env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const finished = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]).then(([stdout, stderr, exitCode]) => ({ exitCode, stdout, stderr }));
    const expired = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(null);
      }, options.timeoutMs ?? OVERVIEW_COMMAND_TIMEOUT_MS);
    });
    return await Promise.race([finished, expired]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
