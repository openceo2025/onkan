// deploy/onkan-release.sh（版を入れる・戻す）を、root 無しで本当に流す（WP-5 の確認の A）。
//
// 置き場の定数を一時フォルダへ置き換えた写しを、偽の systemctl・sudo・id・install・chown と一緒に流す。サーバーと
// DB と scripts/backup.js は本物なので、「マイグレーションの後に起動に失敗した」なども本当に起こせる。
//
// Linux だけで走る（CI）。Windows の bash は WSL や Git Bash を指すことがあり、パスの形も違う。

const test = require("node:test");
const { after, before } = test;
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawn, spawnSync } = require("node:child_process");
const { backupDatabase, inspectDatabase, openDatabase } = require("../server/db");

const REPO = path.resolve(__dirname, "..");
const SKIP = process.platform === "linux" ? false : "Linux だけで走る";
const VARIANTS = ["A", "B", "S4", "S4CRASH", "NOEXEC", "HANG", "FLAP", "UNIT"];
const sha = (variant) => String(VARIANTS.indexOf(variant) + 1).repeat(40);
let work;

function edit(file, find, replace) {
  const text = fs.readFileSync(file, "utf8");
  const next = text.replace(find, replace);
  assert.notEqual(next, text, `${file} was changed for the test release`);
  fs.writeFileSync(file, next);
}

function buildRelease(variant) {
  const tree = path.join(work, "tree", variant);
  fs.mkdirSync(tree, { recursive: true });
  for (const dir of ["server", "scripts", "deploy", "config", "ui"]) fs.cpSync(path.join(REPO, dir), path.join(tree, dir), { recursive: true });
  const db = path.join(tree, "server", "db.js");
  const server = path.join(tree, "server", "server.js");
  if (variant.startsWith("S4")) {
    edit(db, "const LATEST_VERSION =", 'MIGRATIONS.push({ version: MIGRATIONS[MIGRATIONS.length - 1].version + 1, name: "probe", sql: "CREATE TABLE probe (x TEXT)" });\nconst LATEST_VERSION =');
  }
  if (variant === "S4CRASH") edit(server, "  server.listen(PORT", '  throw new Error("probe: crash after the migration");\n  server.listen(PORT');
  if (variant === "HANG") edit(server, "  server.listen(PORT", '  server.removeAllListeners("request"); server.on("request", () => {});\n  server.listen(PORT');
  if (variant === "FLAP") edit(server, "  server.listen(PORT", '  setTimeout(() => { throw new Error("probe: dies soon after the start"); }, 2500);\n  server.listen(PORT');
  if (variant === "UNIT") {
    // ユニットも変わる版。前の版の木には server/main.js が無いので、ユニットが戻らないと前の版は起動しない。
    fs.copyFileSync(server, path.join(tree, "server", "main.js"));
    edit(path.join(tree, "deploy", "onkan.service"), "server/server.js", "server/main.js");
  }
  if (variant === "NOEXEC") edit(path.join(tree, "deploy", "onkan.service"), /^ExecStart=.*\r?\n/m, "");
  const made = spawnSync("tar", ["-czf", path.join(work, `${variant}.tar.gz`), "-C", tree, "."]);
  assert.equal(made.status, 0, String(made.stderr));
}

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

// 1 台ぶんの VPS。
async function machine(t) {
  const root = fs.mkdtempSync(path.join(work, "vps-"));
  const at = (...parts) => path.join(root, ...parts);
  for (const dir of ["opt/onkan-node/bin", "etc/onkan", "etc/systemd/system", "var/lib", "var/backups", "var/log", "usr/local/sbin", "run/lock", "bin", "state"]) fs.mkdirSync(at(dir), { recursive: true });
  const port = await freePort();
  const dbFile = at("var/lib/onkan/onkan.sqlite");
  const envFile = at("etc/onkan/onkan.env");
  fs.writeFileSync(envFile, `ONKAN_ENV=production\nONKAN_PUBLIC_ORIGIN=https://onkan.example.test\nONKAN_TRUST_PROXY=true\nONKAN_DB_PATH=${dbFile}\nPORT=${port}\n`);
  const bin = (file, body) => fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  bin(at("opt/onkan-node/bin/node"), `[[ $1 == -p ]] && { cat ${at("state/node-major")} 2>/dev/null || echo 24; exit 0; }\nexec "${process.execPath}" "$@"`);
  bin(at("bin/id"), '[[ $1 == -u ]] && echo 0\nexit 0');
  bin(at("bin/sudo"), `shift 2\n[[ -f ${at("state/no-space")} && "$*" == *" create "* ]] && { echo "database or disk is full" >&2; exit 1; }\nexec "$@"`);
  bin(at("bin/chown"), "exit 0");
  // 空き。state/avail に「フォルダ MB」があれば、そのフォルダだけその値を言う。
  bin(at("bin/df"), `read -r dir mb < <(cat ${at("state/avail")} 2>/dev/null); echo Avail; [[ -n $dir && "\${@: -1}" == "$dir" ]] && echo "$mb" || echo 1000000`);
  bin(at("bin/systemd-analyze"), `[[ -f ${at("state/bad-unit")} ]] && { echo "./onkan.service:3: Unknown section" >&2; exit 1; }\nexit 0`);
  bin(at("bin/journalctl"), `tail -n 5 ${at("state/log")}`);
  bin(at("bin/install"), 'a=(); while [[ $# -gt 0 ]]; do case $1 in -o|-g) shift 2 ;; *) a+=("$1"); shift ;; esac; done\nexec /usr/bin/install "${a[@]}"');
  bin(at("bin/systemctl"), `
S=${at("state")}; U=${at("etc/systemd/system")}/onkan.service
alive() { [[ -s $S/pid ]] && kill -0 "$(cat $S/pid)" 2>/dev/null; }
echo "$*" >> $S/calls
[[ $1 == enable && -f $S/no-enable ]] && { echo "Failed to enable unit" >&2; exit 1; }
case "$1 $2" in
  "stop onkan")
    # state/hup があれば、止めている最中に端末が切れたことにする（1 回だけ。後片付けでテスト自身へ送らない）。
    [[ -f $S/hup ]] && { rm $S/hup; kill -HUP $PPID; }
    if alive; then p=$(cat $S/pid); kill -TERM $p; for _ in $(seq 50); do kill -0 $p 2>/dev/null || break; sleep 0.1; done; kill -9 $p 2>/dev/null; fi
    rm -f $S/pid ;;
  "start onkan")
    ex=$(sed -n 's/^ExecStart=//p' $U); [[ -n $ex ]] || { echo "Unit has a bad unit file setting." >&2; exit 1; }
    ex=\${ex//\\/opt\\//${root}\\/opt\\/}; ex=\${ex//\\/etc\\//${root}\\/etc\\/}
    alive && exit 0
    # 設定は渡さない。ユニットの ExecStart（node --env-file）が自分で読む。
    env -i PATH=/usr/bin:/bin setsid $ex >> $S/log 2>&1 < /dev/null &
    echo $! > $S/pid ;;
  "is-active --quiet") alive || exit 3 ;;
  "show -p") alive && cat $S/pid ;;
esac
exit 0`);
  // state/kill に書いた行き先への mv の直後に、スクリプトを kill -9 する（VPS の再起動やメモリ不足の代わり）。
  bin(at("bin/mv"), `/usr/bin/mv "$@"; r=$?\n[[ -f ${at("state/kill")} && "$*" == "$(cat ${at("state/kill")})" ]] && { rm ${at("state/kill")}; kill -9 $PPID; }\nexit $r`);

  let script = fs.readFileSync(path.join(REPO, "deploy", "onkan-release.sh"), "utf8");
  script = script.replace(/^([A-Z_]+)=\/(opt|etc|var|usr|run)\//gm, (_, name, top) => `${name}=${root}/${top}/`).replace("HEALTH_SECONDS=30", "HEALTH_SECONDS=6").replace("STEADY_SECONDS=5", "STEADY_SECONDS=1");
  fs.writeFileSync(at("release.sh"), script);

  const run = (...args) => {
    const r = spawnSync("bash", [at("release.sh"), ...args], { encoding: "utf8", timeout: 60000, env: { PATH: `${at("bin")}:/usr/bin:/bin:/usr/sbin`, LANG: "C.UTF-8" } });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  t.after(() => {
    spawnSync("bash", [at("bin/systemctl"), "stop", "onkan"]);
  });
  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : null);
  return {
    at, dbFile, run,
    stop: () => spawnSync("bash", [at("bin/systemctl"), "stop", "onkan"]),
    start: () => spawnSync("bash", [at("bin/systemctl"), "start", "onkan"]),
    unpacked: () => fs.existsSync(at("opt/onkan.new")),
    killAfterMove: (from, to) => fs.writeFileSync(at("state/kill"), `${at(from)} ${at(to)}`),
    done: () => fs.existsSync(at("opt/onkan/.deploy-done")),
    install: (variant) => run("install", path.join(work, `${variant}.tar.gz`), sha(variant)),
    code: () => read(at("opt/onkan/.deploy-commit")),
    previous: () => read(at("opt/onkan-previous/.deploy-commit")),
    pid: () => read(at("state/pid")),
    unit: () => read(at("etc/systemd/system/onkan.service")),
    schema: () => inspectDatabase(dbFile).schemaVersion,
    // 記録の印。どの時点の DB かを件数で見分ける。
    addRecord: (variant = "A") => {
      const { openDatabase } = require(path.join(work, "tree", variant, "server", "db.js"));
      const store = openDatabase(dbFile);
      store.seedDemoIfEmpty();
      store.close();
    },
    records: () => inspectDatabase(dbFile).counts.teachers,
    up: async () => {
      // 接続を使い回さない。止まった前のサーバーへの接続が残っていると、新しいサーバーが動いていても失敗する。
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/v1/health`, { signal: AbortSignal.timeout(2000), headers: { Connection: "close" } });
        return r.status === 200;
      } catch {
        return false;
      }
    }
  };
}

const runs = (name, fn) => test(name, { skip: SKIP }, fn);

before(() => {
  if (SKIP) return;
  work = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-deploy-test-"));
  for (const variant of VARIANTS) buildRelease(variant);
});
after(() => { if (work) fs.rmSync(work, { recursive: true, force: true }); });

runs("install, update and roll back; the same commit and a missing previous version change nothing", async (t) => {
  const vps = await machine(t);
  const first = vps.install("A");
  assert.equal(first.code, 0, first.out);
  assert.ok(await vps.up());
  assert.match(first.out, /戻す版はまだありません/);

  // 戻す版が無いとき、いまの版を消さない。
  const none = vps.run("rollback");
  assert.equal(none.code, 1);
  assert.match(none.out, /戻す版がありません。いまの版はそのままです/);
  assert.equal(vps.code(), sha("A"));
  assert.ok(await vps.up());

  const second = vps.install("B");
  assert.equal(second.code, 0, second.out);
  assert.equal(vps.code(), sha("B"));
  assert.ok(fs.existsSync(vps.at("usr/local/sbin/onkan-release")));
  assert.equal(fs.readdirSync(vps.at("var/backups/onkan")).filter((n) => n.includes("pre-deploy")).length, 1);
  assert.match(fs.readFileSync(vps.at("var/log/onkan-deploy.log"), "utf8"), /入れ替えました/);

  const again = vps.install("B");
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /もう入っています/);
  assert.equal(vps.previous(), sha("A"), "the previous version is not lost");

  vps.addRecord();
  const back = vps.run("rollback");
  assert.equal(back.code, 0, back.out);
  assert.equal(vps.code(), sha("A"));
  assert.equal(vps.records(), 1, "records made after the update are kept");
  assert.ok(await vps.up());
  assert.equal(vps.run("rollback").code, 1);
  assert.equal(vps.code(), sha("A"));
});

runs("when the backup cannot be taken, the current version is started again", async (t) => {
  const vps = await machine(t);
  assert.equal(vps.install("A").code, 0);
  fs.writeFileSync(vps.at("state/no-space"), "");
  const failed = vps.install("B");
  assert.equal(failed.code, 1);
  assert.match(failed.out, /入れ替える前に止めました。いまの版（1{12}）で動いています/);
  assert.ok(!vps.unpacked(), "the unpacked new version does not stay");
  assert.equal(vps.code(), sha("A"));
  assert.ok(await vps.up());
});

runs("a version that migrates the database and then crashes: code, units and database all go back", async (t) => {
  const vps = await machine(t);
  assert.equal(vps.install("A").code, 0);
  assert.equal(vps.install("B").code, 0);
  vps.addRecord();
  const schema = vps.schema();
  const unit = vps.unit();
  const failed = vps.install("S4CRASH");
  assert.equal(failed.code, 1);
  assert.match(failed.out, /元の版（2{12}）で動いています/);
  assert.equal(vps.code(), sha("B"));
  assert.equal(vps.previous(), sha("A"), "the version before that is still there");
  assert.equal(vps.schema(), schema);
  assert.equal(vps.records(), 1);
  assert.equal(vps.unit(), unit);
  assert.ok(fs.readdirSync(vps.at("var/lib/onkan")).some((n) => n.includes(".before-restore-")), "the migrated database is kept aside");
  assert.ok(await vps.up());
});

runs("systemctl start fails, or the server accepts connections but never answers: back to the old version", async (t) => {
  const vps = await machine(t);
  assert.equal(vps.install("A").code, 0);
  const unit = vps.unit();
  for (const variant of ["NOEXEC", "HANG"]) {
    const failed = vps.install(variant);
    assert.equal(failed.code, 1, variant);
    assert.match(failed.out, /元の版（1{12}）で動いています/, variant);
    assert.equal(vps.code(), sha("A"));
    assert.equal(vps.unit(), unit, `${variant}: the units go back too`);
    assert.ok(await vps.up(), variant);
  }
});

runs("a schema change: an older version is refused, and rollback needs --with-db", async (t) => {
  const vps = await machine(t);
  assert.equal(vps.install("A").code, 0);
  const schema = vps.schema();
  assert.equal(vps.install("S4").code, 0);
  vps.addRecord("S4");

  const older = vps.install("B");
  assert.equal(older.code, 1);
  assert.match(older.out, /開けません/);
  assert.equal(vps.code(), sha("S4"));

  const refused = vps.run("rollback");
  assert.equal(refused.code, 1);
  assert.match(refused.out, /onkan-release rollback --with-db/);
  assert.equal(vps.code(), sha("S4"));
  assert.equal(vps.schema(), schema + 1);
  assert.ok(await vps.up());

  const back = vps.run("rollback", "--with-db");
  assert.equal(back.code, 0, back.out);
  assert.equal(vps.code(), sha("A"));
  assert.equal(vps.schema(), schema);
  assert.equal(vps.records(), 0, "the copy taken just before the update");
  assert.ok(fs.readdirSync(vps.at("var/backups/onkan")).some((n) => n.includes("pre-rollback")));
  assert.ok(await vps.up());
});

runs("settings are read like the server reads them, and a wrong one stops before the server does", async (t) => {
  const vps = await machine(t);
  assert.equal(vps.install("A").code, 0);
  const envFile = vps.at("etc/onkan/onkan.env");
  const good = fs.readFileSync(envFile, "utf8");
  for (const [bad, message] of [
    [good.replace(/^PORT=.*$/m, ""), /PORT がありません/],
    [good.replace(/^ONKAN_DB_PATH=.*$/m, ""), /ONKAN_DB_PATH がありません/],
    [good.replace("onkan.sqlite", "typo.sqlite"), /DB（.*typo\.sqlite）がありません/]
  ]) {
    fs.writeFileSync(envFile, bad);
    const refused = vps.install("B");
    assert.equal(refused.code, 1);
    assert.match(refused.out, message);
    assert.equal(vps.code(), sha("A"));
    assert.ok(await vps.up(), "never stopped");
  }
  fs.writeFileSync(envFile, good.replace(/^ONKAN_DB_PATH=(.*)$/m, 'ONKAN_DB_PATH="$1"'));
  assert.equal(vps.install("B").code, 0);
  assert.equal(fs.readdirSync(vps.at("var/backups/onkan")).filter((n) => n.includes("pre-deploy")).length, 1, "a quoted path is still backed up");
});

runs("a comment after a value does not split the server and the tools onto two databases", async (t) => {
  const vps = await machine(t);
  const envFile = vps.at("etc/onkan/onkan.env");
  fs.writeFileSync(envFile, fs.readFileSync(envFile, "utf8").replace(/^ONKAN_DB_PATH=.*$/m, "$& # DB の場所"));
  const first = vps.install("A");
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /スキーマ 0 → [1-9]/);
  assert.deepEqual(fs.readdirSync(vps.at("var/lib/onkan")).filter((name) => !/-(wal|shm)$/.test(name)), ["onkan.sqlite"]);
  for (const unit of ["onkan.service", "onkan-backup.service"]) {
    const text = fs.readFileSync(path.join(REPO, "deploy", unit), "utf8");
    assert.ok(!/^EnvironmentFile/m.test(text), unit);
    assert.match(text, /^ExecStart=\S+node --env-file=\/etc\/onkan\/onkan\.env /m);
  }
});

runs("rollback --with-db: when the restore is refused, the untouched database is served again", async (t) => {
  const vps = await machine(t);
  assert.equal(vps.install("A").code, 0);
  assert.equal(vps.install("S4").code, 0);
  vps.addRecord("S4");
  const schema = vps.schema();
  const { DatabaseSync } = require("node:sqlite");
  const other = new DatabaseSync(vps.dbFile);
  other.prepare("SELECT COUNT(*) FROM teachers").get();
  const refused = vps.run("rollback", "--with-db");
  other.close();
  assert.equal(refused.code, 1);
  assert.match(refused.out, /いまの DB がほかから開かれています/);
  assert.match(refused.out, /いまの版（3{12}）で動いています/);
  assert.equal(vps.code(), sha("S4"));
  assert.equal(vps.schema(), schema);
  assert.equal(vps.records(), 1);
  assert.ok(await vps.up());
  assert.equal(vps.run("rollback", "--with-db").code, 0, "and it works once the other program is closed");
});

runs("a version that answers once and then dies is not a success; a stopped site is mentioned", async (t) => {
  const vps = await machine(t);
  assert.equal(vps.install("A").code, 0);
  // 1 秒後の確かめでは 2.5 秒後の死に間に合わないので、ここだけ長く待つ。
  edit(vps.at("release.sh"), "STEADY_SECONDS=1", "STEADY_SECONDS=4");
  const failed = vps.install("FLAP");
  assert.equal(failed.code, 1);
  assert.match(failed.out, /秒のうちに落ちました/);
  assert.match(failed.out, /元の版（1{12}）で動いています/);
  assert.ok(await vps.up());

  assert.ok(!/いまサイトは止まっています/.test(vps.install("A").out));
  assert.ok(!/いまサイトは止まっています/.test(vps.run("rollback").out));
  vps.stop();
  assert.match(vps.install("A").out, /もう入っています[\s\S]*いまサイトは止まっています/);
  assert.match(vps.run("rollback").out, /いまサイトは止まっています/);
});

runs("killed at any step, the same command run again finishes the job and keeps the real previous version", async (t) => {
  const complete = async (vps, variant, previous, label) => {
    assert.equal(vps.code(), sha(variant), label);
    assert.equal(vps.previous(), previous && sha(previous), label);
    assert.ok(vps.done(), label);
    assert.ok(fs.existsSync(vps.at("usr/local/sbin/onkan-release")), label);
    assert.equal(vps.unit(), fs.readFileSync(path.join(work, "tree", variant, "deploy", "onkan.service"), "utf8").trim(), label);
    assert.ok(await vps.up(), label);
  };
  // 最初の配置。
  const fresh = await machine(t);
  fresh.killAfterMove("opt/onkan.new", "opt/onkan");
  assert.equal(fresh.install("A").code, null);
  const again = fresh.install("A");
  assert.equal(again.code, 0, again.out);
  await complete(fresh, "A", null, "first install");

  // 更新。同じコミットでも、直したコミットでも入り、失敗したら本当の前の版へ戻る。
  for (const [from, to] of [
    ["opt/onkan-previous", "opt/onkan.aside"],
    ["opt/onkan", "opt/onkan-previous"],
    ["opt/onkan.new", "opt/onkan"]
  ]) {
    const vps = await machine(t);
    assert.equal(vps.install("A").code, 0);
    assert.equal(vps.install("B").code, 0);
    vps.killAfterMove(from, to);
    assert.equal(vps.install("S4").code, null, from);
    const crashed = vps.install("S4CRASH");
    assert.match(crashed.out, /元の版（2{12}）で動いています/, `${from}: ${crashed.out}`);
    assert.equal(vps.previous(), sha("A"), from);
    const finished = vps.install("S4");
    assert.equal(finished.code, 0, finished.out);
    await complete(vps, "S4", "B", from);
  }

  // 新しい版が DB のスキーマを進めた後に殺された（印だけが無い）。
  const late = await machine(t);
  assert.equal(late.install("A").code, 0);
  assert.equal(late.install("S4").code, 0);
  fs.rmSync(late.at("opt/onkan/.deploy-done"));
  late.addRecord("S4");
  const resumed = late.install("S4");
  assert.equal(resumed.code, 0, resumed.out);
  await complete(late, "S4", "A", "after the migration");
  assert.equal(late.records(), 1, "nothing recorded since is lost");
  assert.match(resumed.out, /onkan-release rollback --with-db/);
  const back = late.run("rollback", "--with-db");
  assert.equal(back.code, 0, back.out);
  assert.equal(late.code(), sha("A"));
});

runs("the connection is lost halfway: the update still finishes, and the log has the result", async (t) => {
  const vps = await machine(t);
  assert.equal(vps.install("A").code, 0);
  // 画面の側が 2 行だけ読んで居なくなり（書き込むと SIGPIPE）、止めている最中に SIGHUP も届く。
  fs.writeFileSync(vps.at("state/hup"), "");
  const command = `bash ${vps.at("release.sh")} install ${path.join(work, "B.tar.gz")} ${sha("B")} 2>&1 | head -n 2`;
  const seen = spawnSync("bash", ["-c", command], { encoding: "utf8", timeout: 60000, env: { PATH: `${vps.at("bin")}:/usr/bin:/bin:/usr/sbin`, LANG: "C.UTF-8" } });
  assert.ok(!seen.stdout.includes("入れ替えました"), "the screen never saw the end");
  assert.match(fs.readFileSync(vps.at("var/log/onkan-deploy.log"), "utf8"), /入れ替えました: 2{12}/);
  assert.equal(vps.code(), sha("B"));
  assert.ok(vps.done());
  assert.ok(await vps.up());
});

runs("refused before the server is stopped: another run, a database elsewhere, a damaged one, an old Node, a bad unit", async (t) => {
  const vps = await machine(t);
  assert.equal(vps.install("A").code, 0);
  const pid = vps.pid();
  const refused = async (message, ...args) => {
    const result = args.length > 0 ? vps.run(...args) : vps.install("B");
    assert.equal(result.code, 1, result.out);
    assert.match(result.out, message);
    assert.equal(vps.code(), sha("A"));
    assert.equal(vps.pid(), pid, "the server was never restarted");
    assert.ok(await vps.up());
  };

  // ほかの回がロックを握っている。
  const lock = vps.at("run/lock/onkan-release.lock");
  const holder = spawn("flock", [lock, "-c", "echo held; exec sleep 60"], { stdio: ["ignore", "pipe", "ignore"], detached: true });
  await new Promise((resolve) => holder.stdout.once("data", resolve));
  try {
    await refused(/ほかの入れ替えがまだ走っています/);
    await refused(/ほかの入れ替えがまだ走っています/, "rollback");
  } finally {
    process.kill(-holder.pid, "SIGKILL");
    await new Promise((resolve) => holder.once("exit", resolve));
  }

  // DB の場所が、ユニットが書き込みを許す置き場の外。良い DB でも、入れ替えで消えるか、サーバーが書けない。
  const envFile = vps.at("etc/onkan/onkan.env");
  const good = fs.readFileSync(envFile, "utf8");
  const elsewhere = vps.at("opt/onkan/onkan.sqlite");
  backupDatabase(vps.dbFile, elsewhere);
  fs.writeFileSync(envFile, good.replace(vps.dbFile, elsewhere));
  await refused(/ONKAN_DB_PATH は .*\/var\/lib\/onkan の下にしてください/);

  // 壊れた DB。サーバーの使っている DB は壊さずに、壊れた写しを指す。
  const damaged = vps.at("var/lib/onkan/damaged.sqlite");
  const filling = vps.at("state/filling.sqlite");
  backupDatabase(vps.dbFile, filling);
  // 件数を数えない表（エラー報告）で終わりのページを埋めて、そこだけを壊す。開けて、件数も読める壊れ方になる。
  const store = openDatabase(filling);
  for (let i = 0; i < 300; i += 1) store.insertClientError("2026-01-01T00:00:00Z", { message: `${"x".repeat(200)}${i}` });
  store.close();
  backupDatabase(filling, damaged);
  const bytes = fs.readFileSync(damaged);
  const pageSize = bytes.readUInt16BE(16);
  for (let at = bytes.length - 2 * pageSize + 8; at < bytes.length; at += 7) bytes[at] ^= 0x5a;
  fs.writeFileSync(damaged, bytes);
  assert.equal(inspectDatabase(damaged).ok, false, "it opens, but the integrity check fails");
  fs.writeFileSync(envFile, good.replace(vps.dbFile, damaged));
  await refused(/いまの DB が壊れています/);
  fs.writeFileSync(envFile, good);

  for (const [name, text, message] of [["node-major", "22\n", /Node 22 です。24 以上が要ります/], ["bad-unit", "", /systemd のユニットに誤りがあります/]]) {
    const flag = vps.at("state", name);
    fs.writeFileSync(flag, text);
    await refused(message);
    fs.rmSync(flag);
  }
  assert.equal(vps.install("B").code, 0, "with all of that put right, the same command works");
});

runs("too little space is refused before anything is written, and a failed unpack leaves nothing behind", async (t) => {
  const vps = await machine(t);
  assert.equal(vps.install("A").code, 0);
  const pid = vps.pid();
  const untouched = async () => {
    assert.ok(!vps.unpacked());
    assert.equal(vps.code(), sha("A"));
    assert.equal(vps.pid(), pid);
    assert.ok(await vps.up());
  };
  for (const dir of ["opt", "var/lib/onkan", "var/backups/onkan"]) {
    fs.writeFileSync(vps.at("state/avail"), `${vps.at(dir)} 100\n`);
    const refused = vps.install("B");
    assert.equal(refused.code, 1, dir);
    assert.ok(refused.out.includes(`空きが足りません: ${vps.at(dir)} の空きは 100MB、要るのは 10`), refused.out);
    await untouched();
  }
  fs.rmSync(vps.at("state/avail"));

  // gzip としては正しいが、途中で切れた tar（server.js の途中まで。容量が尽きたときと同じく、展開の途中で失敗する）。
  const whole = zlib.gunzipSync(fs.readFileSync(path.join(work, "B.tar.gz")));
  const cut = vps.at("cut.tar.gz");
  fs.writeFileSync(cut, zlib.gzipSync(whole.subarray(0, whole.indexOf("server.listen(PORT"))));
  const failed = vps.run("install", cut, sha("B"));
  assert.equal(failed.code, 1);
  assert.match(failed.out, /archive を展開できません/);
  await untouched();

  // ほかの回が展開しているものは、断られた回が消さない。
  fs.mkdirSync(vps.at("opt/onkan.new"));
  assert.equal(vps.run("rollback").code, 1);
  assert.ok(vps.unpacked());
  assert.equal(vps.install("B").code, 0);
});

runs("the VPS restarts while a version that cannot start is going in: the line on the screen brings the site back", async (t) => {
  const vps = await machine(t);
  assert.equal(vps.install("A").code, 0);
  vps.addRecord();
  const schema = vps.schema();
  vps.killAfterMove("opt/onkan.new", "opt/onkan");
  assert.equal(vps.install("S4CRASH").code, null);
  // 写しの名前は秒まで。すぐに流し直すと、同じ名前で上書きしてしまう（本物の再起動では起こらない）。
  await new Promise((resolve) => setTimeout(resolve, 1100));
  // 起動し直した VPS が、入れかけの版を起動する。DB のスキーマを進めてから落ちる。
  vps.start();
  for (let i = 0; i < 50 && vps.schema() === schema; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(vps.schema(), schema + 1);
  vps.stop();

  const line = /\n  onkan-release rollback --with-db\n/;
  const again = vps.install("S4CRASH");
  assert.equal(again.code, 1);
  assert.match(again.out, /サイトは止まっています。\n/);
  assert.match(again.out, line);
  assert.ok(!/systemctl restart onkan/.test(again.out), "restarting this version cannot help");
  // 止める前に断ったときも、同じ案内。
  vps.stop();
  const refused = vps.run("install", vps.at("state/log"), sha("B"));
  assert.match(refused.out, /archive が壊れています[\s\S]*いまサイトは止まっています/);
  assert.match(refused.out, line);
  assert.ok(!/systemctl restart onkan/.test(refused.out));

  const back = vps.run("rollback", "--with-db");
  assert.equal(back.code, 0, back.out);
  assert.equal(vps.code(), sha("A"));
  assert.equal(vps.schema(), schema);
  assert.equal(vps.records(), 1);
  assert.ok(await vps.up());
});

runs("rollback --with-db does not delete the very copy it is about to restore", async (t) => {
  const vps = await machine(t);
  assert.equal(vps.install("A").code, 0);
  assert.equal(vps.install("S4").code, 0);
  const note = vps.at("opt/onkan/.deploy-backup");
  const taken = new Date(Date.now() - (14 * 24 + 2) * 3600 * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const old = vps.at("var/backups/onkan", `onkan-${taken}-pre-deploy-x.sqlite`);
  fs.renameSync(fs.readFileSync(note, "utf8").trim(), old);
  fs.writeFileSync(note, `${old}\n`);
  const back = vps.run("rollback", "--with-db");
  assert.equal(back.code, 0, back.out);
  assert.equal(vps.code(), sha("A"));
  assert.ok(fs.existsSync(old));
  assert.ok(await vps.up());
});

runs("killed while going back: the units follow the version, and the line on the screen works", async (t) => {
  const vps = await machine(t);
  assert.equal(vps.install("A").code, 0);
  const unit = vps.unit();
  assert.equal(vps.install("UNIT").code, 0);
  assert.notEqual(vps.unit(), unit);
  vps.killAfterMove("opt/onkan-previous", "opt/onkan");
  assert.equal(vps.run("rollback").code, null);
  const again = vps.run("rollback");
  assert.equal(again.code, 1);
  assert.match(again.out, /戻す版がありません[\s\S]*systemctl restart onkan/);
  assert.equal(vps.unit(), unit);
  vps.start();
  for (let i = 0; i < 50 && !(await vps.up()); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(await vps.up());
});

runs("when enabling the units or placing the tool fails, it says what to type, and the same command again puts it right", async (t) => {
  const vps = await machine(t);
  const sbin = vps.at("usr/local/sbin");
  fs.rmdirSync(sbin);
  fs.writeFileSync(vps.at("state/no-enable"), "");
  const first = vps.install("A");
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /手で: systemctl enable onkan\.service onkan-backup\.timer/);
  assert.match(first.out, /手で: install -m 755 .*\/opt\/onkan\/deploy\/onkan-release\.sh .*\/usr\/local\/sbin\/onkan-release/);
  fs.mkdirSync(sbin);
  fs.rmSync(vps.at("state/no-enable"));
  fs.rmSync(vps.at("state/calls"));
  const pid = vps.pid();
  const again = vps.install("A");
  assert.equal(again.code, 0, again.out);
  assert.ok(!/注意/.test(again.out), again.out);
  assert.match(fs.readFileSync(vps.at("state/calls"), "utf8"), /^enable .*onkan\.service onkan-backup\.timer\nrestart onkan-backup\.timer$/m);
  assert.ok(fs.existsSync(path.join(sbin, "onkan-release")));
  assert.equal(vps.pid(), pid, "the server was not restarted");
});

runs("after a killed update, putting the running version in again keeps the real previous version", async (t) => {
  for (const [from, to] of [["opt/onkan", "opt/onkan-previous"], ["opt/onkan.new", "opt/onkan"]]) {
    const vps = await machine(t);
    assert.equal(vps.install("A").code, 0);
    assert.equal(vps.install("B").code, 0);
    vps.killAfterMove(from, to);
    assert.equal(vps.install("S4").code, null);
    const again = vps.install("B");
    assert.equal(again.code, 0, again.out);
    assert.equal(vps.code(), sha("B"));
    assert.equal(vps.previous(), sha("A"), from);
    assert.ok(vps.done());
    assert.ok(!vps.unpacked());
    assert.ok(await vps.up());
    assert.equal(vps.run("rollback").code, 0);
    assert.equal(vps.code(), sha("A"));
  }
});
