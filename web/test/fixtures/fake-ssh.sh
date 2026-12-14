#!/bin/bash
# Stands in for ssh in tests. Mode comes from FAKE_SSH_MODE.
# Like real ssh, the words after the host are joined and parsed by a shell.
while [ $# -gt 0 ] && [[ "$1" != root@* ]]; do shift; done; shift
[ -n "${FAKE_SSH_LOG:-}" ] && echo "spawn" >> "$FAKE_SSH_LOG"
case "${FAKE_SSH_MODE:-}" in
  status) printf 'TV:      192.168.1.60:5555 (BRAVIA 4K 2015, Android 7.0)\nscreen:  Awake\non top:  com.sony.dtv.tvx\n' ;;
  fail)   echo "TV not reachable at 192.168.1.60:5555 (error: no devices)" >&2; exit 1 ;;
  echo)   eval "set -- $*"; for a in "$@"; do echo "[$a]"; done ;;
  sleep)  sleep 5 ;;
  serial) echo "192.168.1.60:5555" ;;
  exit)   exit 0 ;;
esac
