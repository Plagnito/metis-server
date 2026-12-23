"use strict";
const fs = require("node:fs"),
  path = require("node:path");
// Everything the instance writes: documents, session hashes, encrypted secrets and
// the key that opens them. Unix modes have no such meaning on Windows, where the
// account-level permissions of the folder apply.
const FILES = [
  "metis.db",
  "metis.db-wal",
  "metis.db-shm",
  "instance.key",
  ".bootstrap_token",
  "server.pid",
];
function tighten(target, mode) {
  try {
    if (fs.statSync(target).mode & 0o077) fs.chmodSync(target, mode);
  } catch (e) {
    // Folder owned by another account, or file system without modes: start, but say so.
    if (e.code !== "ENOENT")
      console.warn(
        "Droits de " + target + " non resserrés (" + e.code +
          ") : d’autres comptes de cette machine peuvent le lire.",
      );
  }
}
/** Folder 0700, files 0600, including those left open by an earlier version. */
function makePrivate(dir) {
  if (process.platform === "win32") return;
  tighten(dir, 0o700);
  for (const name of FILES) tighten(path.join(dir, name), 0o600);
}
module.exports = { makePrivate };
