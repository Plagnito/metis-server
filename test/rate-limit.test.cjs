"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { instance, temp } = require("./helpers.cjs");
const { openStore } = require("../src/store.cjs");
const { createAuth, createOAuth } = require("../src/auth.cjs");
const { quotaKey } = require("../src/client-ip.cjs");

const CREDENTIALS = { username: "tester", password: "test-password-long-enough" };

/** Appel qui arrive par un proxy de confiance, avec l'adresse de client voulue. */
function via(base, client) {
  return (route, input, { cookie, form } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(base + route, {
        method: "POST",
        headers: {
          "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json",
          Origin: base,
          "X-Metis-Request": "1",
          "X-Forwarded-For": client,
          ...(cookie && { Cookie: cookie }),
        },
      }, (res) => {
        let raw = "";
        res.on("data", (chunk) => { raw += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, cookies: res.headers["set-cookie"] || [], value: JSON.parse(raw) }));
      });
      req.on("error", reject);
      req.end(form ? input : JSON.stringify(input));
    });
}

test("Changing address inside one IPv6 /64 does not reset the quota", async (t) => {
  const x = await instance(t, { trustedProxyIps: ["127.0.0.1"] });
  assert.equal((await x.call("/api/bootstrap", "POST", {
    code: require("node:fs").readFileSync(require("node:path").join(x.app.store.dir, ".bootstrap_token"), "utf8").trim(),
    ...CREDENTIALS,
  }, { "X-Forwarded-For": "198.51.100.1" })).status, 200);
  for (let i = 1; i <= 9; i++)
    assert.equal((await via(x.base, "2001:db8:1:2::" + i.toString(16))("/api/login", {})).status, i <= 8 ? 400 : 429, "essai " + i);
  assert.equal((await via(x.base, "2001:db8:1:2:ffff:ffff:ffff:ffff")("/api/login", {})).status, 429);
  assert.equal((await via(x.base, "2001:db8:1:3::1")("/api/login", {})).status, 400, "un autre /64 garde son quota");
  for (let i = 1; i <= 6; i++)
    assert.equal((await via(x.base, "2001:db8:1:4::" + i)("/oauth/register", {})).status, i <= 5 ? 400 : 429);
  for (let i = 1; i <= 11; i++)
    assert.equal((await via(x.base, "2001:db8:1:5::" + i.toString(16))("/oauth/revoke", "token=x", { form: true })).status, i <= 10 ? 200 : 429);

  // IPv4 écrit en IPv6 : une adresse IPv4 par client, et la même quelle que soit l'écriture.
  for (let i = 0; i < 9; i++)
    assert.equal((await via(x.base, i % 2 ? "203.0.113.7" : "::ffff:203.0.113.7")("/api/login", {})).status, i < 8 ? 400 : 429);
  assert.equal((await via(x.base, "::ffff:203.0.113.8")("/api/login", {})).status, 400);
});

test("Quota keys group IPv6 by /64 and keep every IPv4 client apart", () => {
  assert.equal(quotaKey("203.0.113.7"), "203.0.113.7");
  assert.equal(quotaKey("::ffff:cb00:7107"), "203.0.113.7");
  assert.equal(quotaKey("64:ff9b::203.0.113.7"), "203.0.113.7", "NAT64");
  assert.notEqual(quotaKey("64:ff9b::203.0.113.8"), quotaKey("64:ff9b::203.0.113.7"));
  assert.equal(quotaKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(quotaKey("2001:db8::ffff:0:0:1"), "2001:db8:0:0::/64");
  assert.equal(quotaKey("2001:0db8:0000:0001::"), "2001:db8:0:1::/64");
  assert.equal(quotaKey("::1"), "::1");
  assert.equal(quotaKey("unknown"), "unknown");
});

test("A distributed attack hits a global limit without locking the owner out", async (t) => {
  const x = await instance(t, { trustedProxyIps: ["127.0.0.1"] });
  const code = require("node:fs").readFileSync(require("node:path").join(x.app.store.dir, ".bootstrap_token"), "utf8").trim();
  const setup = await via(x.base, "198.51.100.1")("/api/bootstrap", { code, ...CREDENTIALS });
  assert.equal(setup.status, 200);
  const device = setup.cookies.find((c) => c.startsWith("metis_device="));
  assert.ok(device, "le navigateur qui s'est connecté est reconnu");
  assert.match(device, /HttpOnly/);
  assert.match(device, /SameSite=Strict/);
  const cookie = device.split(";")[0];

  const wrong = { username: "tester", password: "wrong-password" };
  const attack = (n) => via(x.base, "2001:db8:" + n.toString(16) + "::1")("/api/login", wrong);
  const statuses = [];
  for (let i = 0; i < 130; i += 10)
    statuses.push(...(await Promise.all(Array.from({ length: 10 }, (_, j) => attack(i + j + 1)))).map((r) => r.status));
  assert.equal(statuses.filter((s) => s === 401).length, 100, "essais admis pour tous les réseaux inconnus réunis");
  assert.equal(statuses.filter((s) => s === 429).length, 30);

  // Le propriétaire : son navigateur habituel, depuis un réseau quelconque.
  const owner = await via(x.base, "192.0.2.50")("/api/login", CREDENTIALS, { cookie });
  assert.equal(owner.status, 200, "appareil déjà connecté");

  // Un cookie inventé, ou celui d'une autre instance, ne donne rien.
  const forged = await via(x.base, "192.0.2.51")("/api/login", CREDENTIALS, { cookie: "metis_device=" + "A".repeat(43) + "." + "B".repeat(43) });
  assert.equal(forged.status, 429);
  // Un cookie volé reste borné : 8 essais, puis plus rien, d'où qu'ils viennent.
  const stolen = [];
  for (let i = 0; i < 9; i++) stolen.push((await via(x.base, "192.0.2." + (60 + i))("/api/login", wrong, { cookie })).status);
  assert.deepEqual(stolen, [...Array(8).fill(401), 429]);
});

test("Login from the machine itself stays possible during an attack", async (t) => {
  const store = openStore(temp());
  t.after(() => store.close());
  const auth = createAuth(store);
  const code = require("node:fs").readFileSync(require("node:path").join(store.dir, ".bootstrap_token"), "utf8").trim();
  await auth.bootstrap({ code, ...CREDENTIALS }, "127.0.0.1");
  const wrong = { username: "tester", password: "wrong-password" };
  await Promise.all(Array.from({ length: 100 }, (_, i) => assert.rejects(auth.login(wrong, "203.0.113." + i), { status: 401 })));
  await assert.rejects(auth.login(CREDENTIALS, "192.0.2.1"), { status: 429 });
  assert.ok((await auth.login(CREDENTIALS, "127.0.0.1")).value);
  assert.ok((await auth.login(CREDENTIALS, "::1")).value);
});

test("OAuth registration purges inactive clients and never fills up", (t) => {
  const store = openStore(temp());
  t.after(() => store.close());
  const auth = createAuth(store);
  const origin = () => "http://localhost:4880";
  const oauth = createOAuth(store, auth, origin);
  const DAY = 86400000, start = Date.now();
  let now = start, network = 0;
  t.mock.method(Date, "now", () => now);
  const register = (name = "Client") => oauth.register(
    { client_name: name, redirect_uris: ["http://127.0.0.1:5000/callback"] }, "net-" + ++network).client_id;
  const approve = (id) => oauth.consent({
    client_id: id, redirect_uri: "http://127.0.0.1:5000/callback", response_type: "code",
    code_challenge_method: "S256", code_challenge: "A".repeat(43), decision: "allow",
  }, { id: "admin" });
  const known = (id) => !!store.db.prepare("SELECT 1 FROM oauth_clients WHERE id=?").get(id);
  const count = () => store.db.prepare("SELECT COUNT(*) n FROM oauth_clients").get().n;

  const mine = register("Mon client");
  approve(mine);
  const flood = [];
  for (let i = 0; i < 600; i++) { now += 1000; flood.push(register("Inondation")); }
  assert.ok(count() <= 500, "plafond : " + count());
  assert.ok(known(mine), "un client approuvé n'est jamais évincé par des inconnus");
  assert.ok(!known(flood[0]) && known(flood.at(-1)));
  const late = register("Nouveau client du propriétaire");
  approve(late);
  assert.ok(known(late));

  now = start + 3 * DAY;
  register();
  assert.equal(count(), 3, "les clients jamais approuvés partent au bout d'un jour");
  now = start + 100 * DAY;
  approve(mine);
  now = start + 190 * DAY;
  register();
  assert.ok(known(mine), "utilisé il y a 90 jours");
  assert.ok(!known(late), "inutilisé depuis plus de 180 jours");
});

test("Clients authorized before this version survive the first purge", (t) => {
  const dir = temp();
  let store = openStore(dir);
  const old = Date.now() - 30 * 86400000;
  for (const id of ["ancien-actif", "ancien-jamais-approuve"])
    store.db.prepare("INSERT INTO oauth_clients VALUES(?,?,?)").run(id, JSON.stringify({ client_id: id, client_name: id, redirect_uris: [] }), old);
  store.db.prepare("INSERT INTO tokens VALUES(?,?,?,?,?,?,?)").run("t", "h", "OAuth", "[]", old, "ancien-actif", "a");
  store.db.exec("DROP TABLE IF EXISTS oauth_client_use");
  store.close();
  store = openStore(dir);
  t.after(() => store.close());
  createOAuth(store, createAuth(store), () => "http://localhost:4880")
    .register({ redirect_uris: ["http://127.0.0.1:5000/callback"] }, "net");
  const ids = store.db.prepare("SELECT id FROM oauth_clients").all().map((r) => r.id);
  assert.ok(ids.includes("ancien-actif"));
  assert.ok(!ids.includes("ancien-jamais-approuve"));
});
