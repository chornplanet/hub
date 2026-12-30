import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mediaRoot } from "../src/media.mjs";

test("requires an actual directory for each media workflow", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hub-drive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "drama"));
  const config = { LOCAL_DIRECTORY_PARENT: root };
  assert.equal(await mediaRoot(config), root);
  await assert.rejects(mediaRoot(config, "people"), { code: "ENOENT" });
  await symlink(join(root, "drama"), join(root, "people"));
  await assert.rejects(mediaRoot(config, "people"), /Media directory is unavailable/);
});
