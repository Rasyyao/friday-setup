"""Imitates a waiting agent in a throwaway terminal: shows a recorded screen, reports a status, logs each key.

imitate.py SCREEN LOG [--state blocked|error] [--msg TEXT] [--next SCREEN]
--next: the screen that replaces the first one, without a new status, on SIGUSR1 or after a key.
"""
import argparse, base64, os, signal, sys, termios, tty

p = argparse.ArgumentParser()
p.add_argument("screen"), p.add_argument("log")
p.add_argument("--state", default="blocked"), p.add_argument("--msg", default="needs your permission")
p.add_argument("--next")
a = p.parse_args()


def show(path):
    text = open(path, encoding="utf-8").read().rstrip("\n").replace("\n", "\r\n")
    sys.stdout.write("\x1b[2J\x1b[3J\x1b[H" + text)
    sys.stdout.flush()


def report(state):
    msg = base64.b64encode(a.msg.encode()).decode()
    sys.stdout.write(f"\x1b]7501;state={state}:app=claude-code:msg={msg}\x1b\\")


def advance(*_):
    if a.next:
        show(a.next)
    else:
        report("working")
        show(os.devnull)


tty.setraw(0, termios.TCSANOW)
signal.signal(signal.SIGUSR1, advance)
report(a.state)
show(a.screen)
open(a.log, "w").close()
while key := os.read(0, 64):
    with open(a.log, "a") as f:
        f.write(repr(key) + "\n")
    advance()
