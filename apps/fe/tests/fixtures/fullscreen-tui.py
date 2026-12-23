#!/usr/bin/env python3
# 全屏 TUI 替身：备用屏 + SGR 鼠标上报，首行标记、其余行以「~」开头铺满，尺寸变化即重绘；
# 收到 q 还原终端并退出。替代 vim / opencode，不依赖测试机装了哪些程序。
import os
import select
import shutil
import signal
import sys
import termios
import tty

ENTER = "\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1006h"
LEAVE = "\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?1049l"


def draw() -> None:
    cols, rows = shutil.get_terminal_size()
    lines = ["FULLSCREEN_TUI_READY"[:cols]]
    lines += [("~ %02d " % row + "#" * cols)[:cols] for row in range(2, rows + 1)]
    body = "".join("\x1b[%d;1H%s" % (i + 1, line) for i, line in enumerate(lines))
    os.write(1, ("\x1b[2J" + body).encode())


def main() -> None:
    fd = sys.stdin.fileno()
    saved = termios.tcgetattr(fd)
    wake_read, wake_write = os.pipe()
    os.set_blocking(wake_write, False)
    signal.set_wakeup_fd(wake_write)
    signal.signal(signal.SIGWINCH, lambda *_: None)
    tty.setraw(fd)
    os.write(1, ENTER.encode())
    try:
        draw()
        while True:
            ready, _, _ = select.select([fd, wake_read], [], [])
            if wake_read in ready:
                os.read(wake_read, 1024)
                draw()
            if fd in ready:
                data = os.read(fd, 1024)
                if not data or b"q" in data:
                    return
    finally:
        os.write(1, LEAVE.encode())
        termios.tcsetattr(fd, termios.TCSADRAIN, saved)


main()
