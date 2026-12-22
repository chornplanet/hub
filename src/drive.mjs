import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const drive = "/mnt/g";
const ensureDrive = fileURLToPath(new URL("../scripts/ensure-drive-media.sh", import.meta.url));
const run = promisify(execFile);

function contains(parent, path) {
  return parent === "/" || path === parent || path.startsWith(`${parent}/`);
}

export function usesWindowsDrive(parent) {
  return contains(drive, resolve(parent));
}

export function hasDriveMount(mountInfo, path, expectedTarget) {
  let backingMount;
  for (const line of mountInfo.trim().split("\n")) {
    const [mount, filesystem] = line.split(" - ");
    if (!filesystem) continue;
    const target = mount.split(" ")[4].replace(/\\([0-7]{3})/g, (_, octal) =>
      String.fromCharCode(parseInt(octal, 8)));
    if (contains(target, path) && (!backingMount || target.length >= backingMount.target.length)) {
      backingMount = { target, filesystem };
    }
  }
  if (backingMount?.target !== expectedTarget) return false;
  const [type, source, options] = backingMount.filesystem.split(" ");
  return /^g:(?:\\134)?$/i.test(source) &&
    (type === "drvfs" || (type === "9p" && /(?:^|,)aname=drvfs(?:;|,|$)/.test(options)));
}

export async function verifyDrive(config, drama) {
  if (!usesWindowsDrive(config.HUB_HOST_MEDIA_PARENT ?? config.LOCAL_DIRECTORY_PARENT)) return;
  const target = config.HUB_HOST_MEDIA_PARENT ? join(config.LOCAL_DIRECTORY_PARENT, "drama") : drive;
  if (!hasDriveMount(await readFile("/proc/self/mountinfo", "utf8"), drama, target)) {
    throw new Error("The Hub drama directory is not mounted from the Windows G: drive");
  }
}

export async function mountLocalDrive(config, signal) {
  if (config.HUB_HOST_MEDIA_PARENT || !usesWindowsDrive(config.LOCAL_DIRECTORY_PARENT)) return;
  await run("/bin/bash", [ensureDrive, resolve(config.LOCAL_DIRECTORY_PARENT)], {
    signal,
    timeout: 20_000,
  });
}
