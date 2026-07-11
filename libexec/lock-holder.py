#!/usr/bin/env python3
import fcntl
import os
import sys


def main() -> int:
    if len(sys.argv) != 2:
        return 64
    path = sys.argv[1]
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        os.fchmod(fd, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            os.write(1, b"busy\n")
            return 75
        os.write(1, b"locked\n")
        while os.read(0, 4096):
            pass
        return 0
    finally:
        os.close(fd)


if __name__ == "__main__":
    raise SystemExit(main())
