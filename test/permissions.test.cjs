"use strict";
// La base contient sessions, empreintes et documents ; la clé d'instance est à côté. Sur un système à
// droits POSIX, les autres comptes de la machine ne doivent rien lire. Sous Windows, on vérifie
// seulement que rien ne casse.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { openStore } = require("../src/store.cjs");
const { backup } = require("../scripts/backup.cjs");
const { restore } = require("../scripts/restore.cjs");

const POSIX = process.platform !== "win32";
if (POSIX) process.umask(0o022);
const mode = (file) => (fs.statSync(file).mode & 0o777).toString(8);
function base(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metis-perm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function assertPrivate(dir, expected = []) {
  if (!POSIX) return;
  const files = fs.readdirSync(dir);
  for (const name of expected) assert.ok(files.includes(name), name + " absent : " + files);
  assert.equal(mode(dir), "700", "dossier");
  for (const name of files) assert.equal(mode(path.join(dir, name)), "600", name);
}

test("A new instance keeps its database and WAL private", (t) => {
  const dir = path.join(base(t), "data");
  const store = openStore(dir);
  assertPrivate(dir, ["metis.db", "metis.db-wal", "instance.key", ".bootstrap_token"]);
  store.close();
});

test("An existing data folder left too open is tightened at startup", (t) => {
  const dir = path.join(base(t), "data");
  const before = openStore(dir);
  before.set("temoin", "conservé");
  if (POSIX) {
    fs.chmodSync(dir, 0o755);
    for (const name of fs.readdirSync(dir)) fs.chmodSync(path.join(dir, name), 0o644);
  }
  const after = openStore(dir);
  assertPrivate(dir, ["metis.db", "metis.db-wal", "instance.key"]);
  assert.equal(after.get("temoin"), "conservé");
  after.close();
  before.close();
});

test("Permissions that cannot be changed do not prevent startup", (t) => {
  const dir = path.join(base(t), "data");
  openStore(dir).close();
  if (POSIX) fs.chmodSync(dir, 0o755);
  t.mock.method(fs, "chmodSync", () => {
    throw Object.assign(new Error("EPERM"), { code: "EPERM" });
  });
  const warnings = t.mock.method(console, "warn", () => {});
  openStore(dir).close();
  assert.equal(warnings.mock.callCount() > 0, POSIX);
});

test("Backups and restored instances are private too", async (t) => {
  const root = base(t), dir = path.join(root, "data");
  openStore(dir).close();
  await backup(dir, path.join(root, "copie"));
  assertPrivate(path.join(root, "copie"), ["metis.db", "instance.key", "manifest.json"]);
  await restore(path.join(root, "copie"), path.join(root, "retour"));
  assertPrivate(path.join(root, "retour"), ["metis.db", "instance.key"]);
});

test("The real server starts on a folder that was too open", async (t) => {
  const dir = path.join(base(t), "data");
  fs.mkdirSync(dir);
  if (POSIX) fs.chmodSync(dir, 0o755);
  const probe = require("node:net").createServer();
  const port = await new Promise((resolve) => probe.listen(0, "127.0.0.1", () => resolve(probe.address().port)));
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ["--no-warnings", path.join(__dirname, "../src/main.cjs")], {
    env: { ...process.env, METIS_DATA_DIR: dir, PORT: String(port), METIS_HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("close", (code) => reject(new Error("arrêt " + code)));
  });
  assertPrivate(dir, ["metis.db", "server.pid"]);
  child.kill();
  await new Promise((resolve) => child.once("close", resolve));
});
