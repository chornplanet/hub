import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hasDriveMount, usesWindowsDrive } from "../src/drive.mjs";
import { mediaRoot } from "../src/media.mjs";

test("recognizes G: drvfs mounts on WSL and Docker bind mounts", () => {
  const hostMount = String.raw`50 20 0:55 / /mnt/g rw - 9p G:\134 rw,aname=drvfs;path=G:\;uid=1000`;
  const dockerMount = String.raw`61 30 0:55 /Media/Drama\040files/drama /media/drama rw - 9p G:\134 rw,aname=drvfs;path=G:\;uid=1000`;
  const nestedMount = "70 50 7:3 / /mnt/g/other rw - ext4 /dev/loop0 rw";
  assert.equal(usesWindowsDrive("/mnt/g"), true);
  assert.equal(usesWindowsDrive("/mnt/garage"), false);
  assert.equal(hasDriveMount(hostMount, "/mnt/g/Media/drama", "/mnt/g"), true);
  assert.equal(hasDriveMount(dockerMount, "/media/drama", "/media/drama"), true);
  assert.equal(hasDriveMount(hostMount.replaceAll("G:", "C:"), "/mnt/g/drama", "/mnt/g"), false);
  assert.equal(hasDriveMount(hostMount.replace("aname=drvfs", "aname=drivers"), "/mnt/g/drama", "/mnt/g"), false);
  assert.equal(hasDriveMount(`${hostMount}\n${nestedMount}`, "/mnt/g/other/drama", "/mnt/g"), false);
});

test("rejects a plain directory as the Docker G: bind even when drama exists", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hub-drive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "drama"));
  assert.equal(await mediaRoot({ LOCAL_DIRECTORY_PARENT: root }), root);
  await assert.rejects(
    mediaRoot({ LOCAL_DIRECTORY_PARENT: root, HUB_HOST_MEDIA_PARENT: "/mnt/g/media" }),
    /not mounted from the Windows G: drive/,
  );
});
