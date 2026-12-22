#!/usr/bin/env bash
set -euo pipefail

parent=${1%/}
case "$parent" in
  /mnt/g|/mnt/g/*) ;;
  *) exit 0 ;;
esac

mount_info() {
  findmnt --first-only --noheadings --raw --mountpoint /mnt/g --output FSTYPE,SOURCE,FS-OPTIONS
}

if ! info=$(mount_info); then
  sudo -n /usr/bin/systemctl start mnt-g.mount
  info=$(mount_info)
  restored=true
fi

read -r filesystem source options <<< "$info"
source=${source%\\x5c}
if [[ ! "$source" =~ ^[Gg]:$ ]] ||
  [[ "$filesystem" != drvfs && ( "$filesystem" != 9p || ! "$options" =~ (^|,)aname=drvfs([;,]|$) ) ]]; then
  printf '%s\n' 'Expected the Windows G: drive at /mnt/g.' >&2
  exit 1
fi

drama=$(realpath -e -- "$parent/drama")
if [[ "$drama" != /mnt/g/* || ! -d "$drama" || ! -r "$drama" || ! -w "$drama" || ! -x "$drama" ]]; then
  printf '%s\n' 'The Hub drama directory is not accessible on the mounted G: drive.' >&2
  exit 1
fi

if [[ "${restored:-false}" == true ]]; then
  printf '%s\n' mounted
fi
