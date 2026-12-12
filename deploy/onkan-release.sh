#!/usr/bin/env bash
# Onkan の版を入れる・戻す（WP-5）。VPS の上で root として流す。手順は docs/DEPLOY.md の 3 章と 4 章。
#
#   bash onkan-release.sh install <git archive の tar.gz> <コミットの SHA>
#   onkan-release rollback [--with-db]
#
# 入れ替えに成功すると、このスクリプトは /usr/local/sbin/onkan-release にも置かれる。
#
# 守っていること
#   - 失敗しそうなことは、サーバーを止める前に全部確かめる。設定はサーバーと同じ読み方（node --env-file と
#     server/settings.js）で読む。grep で読むと、引用符の付いた値などでサーバーと食い違う。
#   - サーバーを止めた後に成功しないまま終わるときは、必ず finish を通り、元の版で起動し直す。新しい版が DB の
#     スキーマを変えていたら、止めた直後に取った写しへ DB も戻す（前の版は新しいスキーマの DB を開けない）。
#   - SSH が切れても最後まで進む。出力は /var/log/onkan-deploy.log にも残る。
#   - いまの版・前の版・DB を、消してから入れ替えない。脇へ移してから入れ替える。
#   - 空きが足りなければ、何も書かずに断る。成功しないで終わるときは、展開したもの（/opt/onkan.new）を残さない。
#   - 途中で殺されても（VPS の再起動、メモリ不足、kill -9）、install をもう一度流せば続きから揃う。最後まで
#     入った版には .deploy-done の印があり、印の無い /opt/onkan は「入れかけ」として扱う（settle）。
#
# DB（/var/lib/onkan）と設定（/etc/onkan/onkan.env）はコードの木の外にある。秘密の値を出力しない。
set -euo pipefail

APP=/opt/onkan
PREV=/opt/onkan-previous
NEW=/opt/onkan.new
ASIDE=/opt/onkan.aside        # 入れる間だけ、1 つ前の版を置く
FAILED=/opt/onkan.failed      # 起動しなかった版と、切り戻しで外した版（調べるために残す。次に入れるときに消す）
NODE=/opt/onkan-node/bin/node
ENV_FILE=/etc/onkan/onkan.env
DATA_DIR=/var/lib/onkan
BACKUP_DIR=/var/backups/onkan
UNIT_DIR=/etc/systemd/system
TOOL=/usr/local/sbin/onkan-release
LOG=/var/log/onkan-deploy.log
LOCK=/run/lock/onkan-release.lock
HEALTH_SECONDS=30
SPARE_MB=100                  # 展開する木と DB の写し 2 つのほかに、空けておく大きさ
STEADY_SECONDS=5              # health が 200 になった後、これだけ待ってもう一度見る
UNITS=(onkan.service onkan-backup.service onkan-backup.timer)

PHASE=before                  # before（何も止めていない）→ stopped → done
MODE=""                       # install / rollback
SWAP=0                        # 入れ替えがどこまで進んだか
SAFE_BACKUP=""                # この回に取った写し
SCHEMA_BEFORE=0               # 止める前の DB のスキーマ
DB_RESTORED=0                 # rollback --with-db で DB を替え終わった
KEEP_PREV=0                   # いまの版が入れかけなので、1 つ前の版として残さない
OWN_NEW=0                     # /opt/onkan.new はこの回のもの（ほかの回のものは消さない）
CHECKED=0                     # common_checks を通った
TEE_PID=""

say() { printf '%s\n' "$*" || true; }
die() { say "止めました: $*"; exit 1; }
usage() { die "使い方: onkan-release.sh install <tar.gz> <コミットの SHA> ／ onkan-release rollback [--with-db]"; }

# systemctl の子（隔離の試験では本物のサーバー）に、ロックのファイルを渡さない。
sc() { systemctl "$@" 9>&-; }
# サーバーを止めた後は端末から切り離す。SSH が切れたとき、sudo が（無視しているはずの）HUP を node へ届けて、写しや
# 復元が途中で終わるため。止める前は切り離さない（切り離すと Ctrl-C が効かない）。
as_onkan() {
  local run=(sudo -u onkan "$NODE" --disable-warning=ExperimentalWarning --env-file="$ENV_FILE")
  if [[ $PHASE == stopped ]] && setsid -w true 2>/dev/null; then run=(setsid -w "${run[@]}"); fi
  "${run[@]}" "$@"
}
is_done() { [[ -f $1/.deploy-done ]]; }
commit_of() { cut -c1-12 "$1/.deploy-commit" 2>/dev/null || echo "不明"; }

close_log() {
  [[ -n $TEE_PID ]] || return 0
  exec >/dev/null 2>&1
  local n=0
  while kill -0 "$TEE_PID" 2>/dev/null && [[ $n -lt 50 ]]; do sleep 0.1; n=$((n + 1)); done
}

# 出力をログにも残す。SSH が切れて出力先が無くなっても、tee も本体も止まらない。
open_log() {
  trap '' HUP PIPE
  tee --output-error=warn-nopipe /dev/null </dev/null >/dev/null 2>&1 || return 0
  (umask 077; : >> "$LOG") 2>/dev/null || return 0
  exec > >(trap '' INT TERM; exec tee -a --output-error=warn-nopipe "$LOG") 2>&1
  TEE_PID=$!
  say "---- $(date '+%Y-%m-%d %H:%M:%S') $*"
}

# 設定と DB を、木 $1 のコードでサーバーと同じように読む。KEY=値 の行で返す。
read_state() {
  as_onkan -e '
    const fs = require("node:fs"), path = require("node:path");
    const tree = process.argv[1];
    try {
      const { loadSettings } = require(path.join(tree, "server/settings.js"));
      const db = require(path.join(tree, "server/db.js"));
      const s = loadSettings();
      if (s.env !== "production") throw new Error("ONKAN_ENV が production ではありません");
      if (!process.env.PORT) throw new Error("PORT がありません");
      if (!s.publicOrigin) throw new Error("ONKAN_PUBLIC_ORIGIN がありません");
      if (!process.env.ONKAN_DB_PATH) throw new Error("ONKAN_DB_PATH がありません");
      const out = { PORT: s.port, BIND: s.bind || "127.0.0.1", DB: path.resolve(s.dbPath), KNOWN: db.LATEST_VERSION, EXISTS: 0, SCHEMA: 0 };
      if (fs.existsSync(s.dbPath)) {
        const r = db.inspectDatabase(s.dbPath);
        if (!r.ok) throw new Error("いまの DB が壊れています（整合性の確かめに通りません）");
        out.EXISTS = 1;
        out.SCHEMA = r.schemaVersion;
      }
      for (const [k, v] of Object.entries(out)) console.log(k + "=" + v);
    } catch (err) {
      console.error("   " + err.message);
      process.exitCode = 1;
    }
  ' "$1"
}
field() { sed -n "s/^$1=//p" <<< "$2"; }

schema_now() { local out; out=$(read_state "$1" 2>/dev/null) || { echo unknown; return 0; }; field SCHEMA "$out"; }

common_checks() {
  [[ $(id -u) -eq 0 ]] || die "root で流してください"
  local tool
  for tool in curl sudo tar gzip systemctl; do command -v "$tool" >/dev/null || die "$tool がありません"; done
  [[ -x $NODE ]] || die "$NODE がありません（docs/DEPLOY.md の 2.3）"
  [[ -f $ENV_FILE ]] || die "$ENV_FILE がありません（docs/DEPLOY.md の 2.4）"
  id onkan >/dev/null 2>&1 || die "ユーザー onkan がありません（docs/DEPLOY.md の 2.2）"
  local major
  major=$("$NODE" -p 'process.versions.node.split(".")[0]') || die "$NODE が動きません"
  [[ $major -ge 24 ]] || die "$NODE は Node $major です。24 以上が要ります"
  # SSH が切れても前の回は最後まで進むので、つなぎ直して流したものと重ならないようにする。
  if command -v flock >/dev/null && { exec 9>"$LOCK"; } 2>/dev/null; then
    flock -n 9 || die "ほかの入れ替えがまだ走っています。$LOG の終わりを見てください"
  fi
  CHECKED=1
}

# いまの版が入れかけ（印が無い）で、1 つ前の版と、入れ替えの直前の DB の写しが揃っている。起動しない版を入れている
# 最中に VPS が再起動するとこの形になり、restart では直らない。戻すのは人に任せる（入れかけの版で何時間も動いていて、
# その間の記録があるかもしれない）。
can_go_back() {
  local copy
  [[ -d $APP && -f $PREV/server/server.js ]] && ! is_done "$APP" || return 1
  copy=$(cat "$APP/.deploy-backup" 2>/dev/null) && [[ -n $copy && -f $copy ]]
}
say_go_back() {
  local tool=onkan-release
  [[ -x $TOOL ]] || tool="bash $APP/deploy/onkan-release.sh"
  say "いまの版（$(commit_of "$APP")）は、途中で終わった入れ替えの残りです。"
  say "1 つ前の版（$(commit_of "$PREV")）と、入れ替えの直前の DB へ戻すなら、次の 1 行を流してください（入れ替えの後の記録は失われます）:"
  say "  $tool rollback --with-db"
}

# 止める前に終わるとき、サイトが動いていなければ言う。「いまの版はそのまま」だけだと、動いていると読める。
stopped_notice() {
  [[ $CHECKED -eq 1 && -f $UNIT_DIR/onkan.service ]] || return 0
  sc is-active --quiet onkan && return 0
  if can_go_back; then
    say "注意: いまサイトは止まっています。"
    say_go_back
  else
    say "注意: いまサイトは止まっています。いまの版で動かすなら: systemctl restart onkan"
  fi
}

# 前の回が、いまの版を置き換える前に殺されていたら、1 つ前の版を元の名前へ戻す（動いている版には触らない）。
recover_prev() {
  if is_done "$APP" && [[ ! -d $PREV ]] && is_done "$ASIDE"; then mv "$ASIDE" "$PREV"; fi
}

# 木 $1 で設定を読み、PORT・DB・KNOWN・EXISTS・SCHEMA_BEFORE・HEALTH_URL を決める。
load_state() {
  local out host
  out=$(read_state "$1") || die "設定か DB に問題があります（上の行）。サーバーには触っていません"
  PORT=$(field PORT "$out"); DB=$(field DB "$out"); KNOWN=$(field KNOWN "$out")
  EXISTS=$(field EXISTS "$out"); SCHEMA_BEFORE=$(field SCHEMA "$out")
  host=$(field BIND "$out")
  case $host in 0.0.0.0) host=127.0.0.1 ;; ::) host='[::1]' ;; *:*) host="[$host]" ;; esac
  HEALTH_URL="http://${host}:${PORT}/api/v1/health"
  # systemd のユニットが書き込みを許すのは DATA_DIR だけ。コードの木の中にあると、入れ替えで DB が消える。
  [[ $DB == "$DATA_DIR"/* ]] || die "ONKAN_DB_PATH は $DATA_DIR の下にしてください（いまは $DB）"
  [[ $EXISTS -eq 0 || $SCHEMA_BEFORE -ge 1 ]] || die "$DB は Onkan の DB ではありません（空か、別のもの）"
}

# 展開する前に空きを見る。/opt・DB・写しは同じディスクのことが多いので、要る分を 1 つの数にしてそれぞれと比べる。
# 足りないまま始めると、ディスクを使い切って、動いているサイト（とほかのサイト）が書けなくなる。
check_space() {
  local unpacked db file size=0 need dir avail
  unpacked=$(gzip -l -- "$1" | awk 'NR == 2 { print $2 }')
  # DB の場所もサーバーと同じ読み方で読む。無い・おかしいときは、展開した後の load_state が断る。
  db=$(as_onkan -p 'process.env.ONKAN_DB_PATH || ""') || die "$ENV_FILE を読めません"
  [[ -n $db ]] || db=$DATA_DIR/none
  for file in "$db" "$db-wal"; do if [[ -f $file ]]; then size=$((size + $(stat -c %s -- "$file"))); fi; done
  need=$(( (unpacked + size * 2) / 1048576 + 1 + SPARE_MB ))
  for dir in "${APP%/*}" "$(dirname -- "$db")" "$BACKUP_DIR"; do
    while [[ ! -d $dir ]]; do dir=$(dirname -- "$dir"); done
    avail=$(df --output=avail -B1048576 -- "$dir" | tail -n 1 | tr -d ' ') || die "空きを調べられません: $dir"
    [[ $avail -ge $need ]] || die "空きが足りません: $dir の空きは ${avail}MB、要るのは ${need}MB です。何も変えていません"
  done
}

stop_server() {
  # is-active では見ない。落ちては起動し直している間（activating）は偽を返し、止めないまま進んでしまう。
  if [[ -f $UNIT_DIR/onkan.service ]]; then sc stop onkan || return 1; fi
  if [[ -f $UNIT_DIR/onkan-backup.service ]]; then sc stop onkan-backup.service || true; fi
}

start_server() {
  sc reset-failed onkan >/dev/null 2>&1 || true
  sc start onkan
}

wait_health() {
  local until=$((SECONDS + HEALTH_SECONDS))
  while [[ $SECONDS -lt $until ]]; do
    if curl -fsS --connect-timeout 2 --max-time 3 "$HEALTH_URL" 2>/dev/null | grep -q '"db":"ok"'; then return 0; fi
    sleep 1
  done
  return 1
}

place_units() {
  local unit changed=0
  for unit in "${UNITS[@]}"; do
    [[ -f $1/deploy/$unit ]] || continue
    if ! cmp -s "$1/deploy/$unit" "$UNIT_DIR/$unit"; then
      install -o root -g root -m 644 "$1/deploy/$unit" "$UNIT_DIR/$unit" || return 1
      changed=1
    fi
  done
  if [[ $changed -eq 1 ]]; then sc daemon-reload || return 1; fi
}

# 前の版（$PREV）のコードは、いまの DB を開けるか。
prev_opens_db() { local out; out=$(read_state "$PREV") && [[ $(field KNOWN "$out") -ge $SCHEMA_BEFORE ]]; }

# 前の回が途中で殺されて残った /opt を、入れる前の形に揃える。サーバーを止めた後に呼ぶ。
#   - /opt/onkan が無い: 移した直後に殺された。/opt/onkan-previous がそのときの版。
#   - /opt/onkan に印が無い: 新しい版を置いた後、揃え終わる前に殺された。
# どちらも、1 つ前の本当の版へ戻してから始める。その版がもう DB を開けない（入れかけの版がスキーマを進めた）
# ときは、入れかけの版で動いているので、そのまま置いて KEEP_PREV で覚える。
settle() {
  if is_done "$APP"; then return 0; fi
  if [[ ! -d $APP && ! -d $PREV ]]; then return 0; fi
  say "   前の回が途中で終わっています。片付けてから進めます"
  if [[ -d $PREV ]] && prev_opens_db; then
    if [[ -d $APP ]]; then rm -rf "$FAILED"; mv "$APP" "$FAILED"; fi
    mv "$PREV" "$APP"
    if is_done "$ASIDE"; then mv "$ASIDE" "$PREV"; fi
    return 0
  fi
  if [[ ! -d $APP && -d $ASIDE ]] && ! is_done "$ASIDE"; then mv "$ASIDE" "$APP"; fi
  KEEP_PREV=1
}

# 古い写しはここでは消さない（消すのは毎日のタイマーだけ）。戻すはずの写しを、戻す直前に自分で消さないように。
# 日数を渡さないと backup.js は 14 日で消すので、大きな数を渡す。
take_backup() {
  local out
  out=$(as_onkan "$1/scripts/backup.js" create --dir "$BACKUP_DIR" --label "$2" --keep-days 36500) || return 1
  say "$out"
  SAFE_BACKUP=$(sed -n 's/^写しを取りました: //p' <<< "$out")
  [[ -f $SAFE_BACKUP ]]
}

restore_line() { echo "systemctl stop onkan && sudo -u onkan $NODE --env-file=$ENV_FILE $1/scripts/backup.js restore --quiet yes --from $SAFE_BACKUP && systemctl start onkan"; }

undo_swap() {
  if [[ $MODE == install ]]; then
    if [[ $SWAP -ge 3 ]]; then rm -rf "$FAILED"; mv "$APP" "$FAILED" || return 1; fi
    if [[ $KEEP_PREV -eq 1 ]]; then
      if [[ $SWAP -ge 2 && -d $ASIDE ]]; then mv "$ASIDE" "$APP" || return 1; fi
      return 0
    fi
    if [[ $SWAP -ge 2 && -d $PREV ]]; then mv "$PREV" "$APP" || return 1; fi
    if [[ $SWAP -ge 1 && -d $ASIDE ]]; then mv "$ASIDE" "$PREV" || return 1; fi
  else
    if [[ $SWAP -ge 2 ]]; then mv "$APP" "$PREV" || return 1; fi
    if [[ $SWAP -ge 1 && -d $FAILED ]]; then mv "$FAILED" "$APP" || return 1; fi
  fi
}

# 止めた後に成功しないまま終わるときの、ただ 1 つの後始末。
finish() {
  local rc=$? tree now
  trap - EXIT
  set +e
  if [[ $OWN_NEW -eq 1 && $PHASE != done ]]; then rm -rf "$NEW"; fi
  if [[ $PHASE == before && $rc -ne 0 ]]; then stopped_notice; fi
  if [[ $PHASE != stopped ]]; then close_log; exit "$rc"; fi
  [[ $rc -ne 0 ]] || rc=1
  say ""
  say "失敗しました。元へ戻します。"
  if [[ $SWAP -ge 1 ]]; then
    say "-- サーバーのログ"
    journalctl -u onkan -n 40 --no-pager 2>&1
    say "--"
  fi
  stop_server
  if ! undo_swap; then
    say "サイトは止まっています。コードを元の場所へ戻せませんでした。/opt の onkan で始まるフォルダを確かめてください。"
    close_log; exit "$rc"
  fi
  if [[ ! -d $APP ]]; then
    say "サイトは止まっています（戻す版がありません）。上のログの原因を直し、同じ手順をもう一度流してください。"
    close_log; exit "$rc"
  fi
  # 前の回が途中で殺されていると、入れ替える前でもユニットが食い違っていることがある。
  place_units "$APP"
  if [[ -n $SAFE_BACKUP ]]; then
    # DB の道具は、この回に写しを取れた木のものを使う（前の版の道具より新しい）。
    tree=$APP; [[ $MODE == install && -d $FAILED ]] && tree=$FAILED
    now=$(schema_now "$tree")
    if [[ $DB_RESTORED -eq 1 || $now != "$SCHEMA_BEFORE" ]]; then
      say "DB が変わっている（スキーマ $SCHEMA_BEFORE → $now）ので、止めた直後の写しへ戻します。"
      if ! as_onkan "$tree/scripts/backup.js" restore --quiet yes --from "$SAFE_BACKUP"; then
        say "サイトは止まっています。DB を戻せませんでした。上の理由を直してから、次の 1 行を流してください:"
        say "  $(restore_line "$tree")"
        close_log; exit "$rc"
      fi
    fi
  fi
  if start_server && wait_health; then
    if [[ $SWAP -ge 1 ]]; then say "元の版（$(commit_of "$APP")）で動いています。"; else say "入れ替える前に止めました。いまの版（$(commit_of "$APP")）で動いています。"; fi
    if [[ -d $FAILED && $MODE == install ]]; then say "起動しなかった版は $FAILED にあります（次に入れるときに消えます）。"; fi
  elif can_go_back; then
    say "サイトは止まっています。"
    say_go_back
  else
    say "サイトは止まっています。元の版（$(commit_of "$APP")）も起動しません。理由を見て直し、次の 1 行を流してください:"
    say "  journalctl -u onkan -n 50 --no-pager; systemctl restart onkan"
  fi
  close_log
  exit "$rc"
}

# ここから先は Ctrl-C でも止まらない（途中で止めると、サイトが止まったままになるため）。
begin_stop() {
  trap '' INT TERM
  PHASE=stopped
  say "サーバーを止めます（1〜2 分で終わります。途中で SSH が切れても最後まで進みます）"
  stop_server || die "サーバーを止められませんでした"
}

start_and_check() {
  start_server || die "systemctl start onkan が失敗しました"
  wait_health || die "${HEALTH_SECONDS} 秒たっても health が 200 になりません"
  # 起動の直後に 1 度だけ答えて落ちる版がある。少し待って、同じプロセスがまだ答えることを見る。
  local pid
  pid=$(sc show -p MainPID --value onkan 2>/dev/null || true)
  sleep "$STEADY_SECONDS"
  if ! wait_health || [[ $(sc show -p MainPID --value onkan 2>/dev/null || true) != "$pid" ]]; then
    die "一度は動きましたが、${STEADY_SECONDS} 秒のうちに落ちました"
  fi
}

# 版を入れた後に揃えるもの。失敗してもサイトは動いているので、手で流す 1 行を言って続ける。
finish_setup() {
  sc enable --quiet onkan.service onkan-backup.timer ||
    say "注意: systemctl enable が失敗しました（VPS の再起動の後に自動で動きません）。手で: systemctl enable onkan.service onkan-backup.timer"
  sc restart onkan-backup.timer ||
    say "注意: 毎日のバックアップのタイマーを始められませんでした。手で: systemctl restart onkan-backup.timer"
  install -o root -g root -m 755 "$APP/deploy/onkan-release.sh" "$TOOL" ||
    say "注意: $TOOL を置けませんでした。手で: install -m 755 $APP/deploy/onkan-release.sh $TOOL"
}

do_install() {
  MODE=install
  [[ $# -eq 2 ]] || usage
  local archive commit
  archive=$(readlink -f -- "$1") || die "archive がありません: $1"
  commit=$2
  [[ -f $archive ]] || die "archive がありません: $archive"
  [[ $commit =~ ^[0-9a-f]{40}$ ]] || die "コミットは 40 桁の SHA で渡してください"
  common_checks
  recover_prev
  if is_done "$APP" && [[ $(cat "$APP/.deploy-commit" 2>/dev/null) == "$commit" ]]; then
    place_units "$APP" || die "systemd のユニットを置けませんでした"
    finish_setup
    say "${commit:0:12} はもう入っています。何も変えません。"
    stopped_notice
    return 0
  fi

  say "== 1. 新しい版を展開して、止める前に確かめる（${commit:0:12}）"
  gzip -t -- "$archive" || die "archive が壊れています"
  OWN_NEW=1
  rm -rf "$NEW"
  check_space "$archive"
  mkdir -p "$NEW"
  tar -xzf "$archive" -C "$NEW" || die "archive を展開できません"
  local need
  for need in server/server.js scripts/backup.js deploy/onkan-release.sh "${UNITS[@]/#/deploy/}"; do
    [[ -f $NEW/$need ]] || die "archive に $need がありません"
  done
  echo "$commit" > "$NEW/.deploy-commit"
  chown -R root:root "$NEW"
  find "$NEW" -type d -exec chmod 755 {} +
  find "$NEW" -type f -exec chmod 644 {} +
  install -d -o onkan -g onkan -m 700 "$DATA_DIR" "$BACKUP_DIR"
  load_state "$NEW"
  # 最初の配置が途中で殺された形（入れかけの版だけがある）では、DB はまだ無くてよい。
  if [[ $EXISTS -eq 0 ]] && { is_done "$APP" || [[ -d $PREV ]]; }; then
    die "版は入っているのに DB（$DB）がありません。ONKAN_DB_PATH を確かめてください"
  fi
  if [[ $SCHEMA_BEFORE -gt $KNOWN ]]; then
    die "この版は、いまの DB（スキーマ $SCHEMA_BEFORE）を開けません（$KNOWN まで）。前の版へ戻すなら: onkan-release rollback"
  fi
  if command -v systemd-analyze >/dev/null; then
    local checked
    if ! checked=$(cd "$NEW/deploy" && systemd-analyze verify "${UNITS[@]/#/./}" 2>&1) && grep -q onkan <<< "$checked"; then
      say "$checked"
      die "新しい版の systemd のユニットに誤りがあります"
    fi
  fi

  begin_stop
  settle
  if is_done "$APP" && [[ $(cat "$APP/.deploy-commit" 2>/dev/null) == "$commit" ]]; then
    # 片付けたら、入れようとしている版がもういまの版だった。入れ替えると、本当の 1 つ前の版を失う。
    rm -rf "$NEW"
    place_units "$APP" || die "systemd のユニットを置けませんでした"
    start_and_check
    PHASE=done
    finish_setup
    say ""
    say "${commit:0:12} はもう入っていたので、入れ替えずに起動しました。"
    if [[ -d $PREV ]]; then say "前の版（$(commit_of "$PREV")）へ戻すとき: onkan-release rollback"; fi
    return 0
  fi
  say "== 2. DB の写しを取る"
  if [[ $EXISTS -eq 1 ]]; then
    take_backup "$NEW" "pre-deploy-${commit:0:12}" || die "DB の写しを取れませんでした（容量: df -h $BACKUP_DIR）"
  else
    say "   DB はまだありません（最初の起動で作ります）"
  fi
  # 戻すとき（rollback --with-db）に使う。
  if [[ $KEEP_PREV -eq 1 && -d $PREV && -s $APP/.deploy-backup ]]; then
    # 1 つ前の版が開けるのは、入れかけの版がスキーマを進める前の写し。
    cp "$APP/.deploy-backup" "$NEW/.deploy-backup"
  else
    printf '%s\n' "$SAFE_BACKUP" > "$NEW/.deploy-backup"
  fi

  say "== 3. 版を入れ替える"
  rm -rf "$ASIDE" "$FAILED"
  if [[ $KEEP_PREV -eq 1 ]]; then
    if [[ -d $APP ]]; then mv "$APP" "$ASIDE"; fi
  else
    if [[ -d $PREV ]]; then mv "$PREV" "$ASIDE"; fi
    SWAP=1
    if [[ -d $APP ]]; then mv "$APP" "$PREV"; fi
  fi
  SWAP=2
  mv "$NEW" "$APP"
  SWAP=3
  place_units "$APP" || die "systemd のユニットを置けませんでした"

  say "== 4. 起動して確かめる（最大 ${HEALTH_SECONDS} 秒）"
  start_and_check
  # 動いていても、設定の DB がサーバーの使っている DB でなければ、スキーマは 0（無い）か読めない。
  local after
  after=$(schema_now "$APP")
  [[ $after =~ ^[1-9][0-9]*$ ]] || die "起動しましたが、設定の DB（$DB）を読めません（スキーマ $after）"
  PHASE=done
  rm -rf "$ASIDE" || true
  finish_setup
  # ここまで来たら入れ終わり。この印の無い /opt/onkan は、次の install が片付ける。
  : > "$APP/.deploy-done"
  say ""
  say "入れ替えました: ${commit:0:12}（DB のスキーマ ${SCHEMA_BEFORE} → ${after}）"
  say "手元から確かめる: node scripts/smoke.js https://<ドメイン>"
  if [[ ! -d $PREV ]]; then
    say "（最初の配置なので、戻す版はまだありません）"
  elif [[ $after == "$SCHEMA_BEFORE" && $KEEP_PREV -eq 0 ]]; then
    say "前の版（$(commit_of "$PREV")）へ戻すとき: onkan-release rollback"
  else
    say "前の版（$(commit_of "$PREV")）へ戻すとき（入れ替えの後の記録は失われます）: onkan-release rollback --with-db"
  fi
}

do_rollback() {
  MODE=rollback
  local with_db=0 backup="" known_prev
  case $# in
    0) ;;
    1) [[ $1 == --with-db ]] || usage; with_db=1 ;;
    *) usage ;;
  esac
  common_checks
  recover_prev
  if [[ ! -f $PREV/server/server.js ]]; then
    # 前の切り戻しが版を移した直後に殺されていると、ユニットだけが外した版のまま残っている。
    if is_done "$APP"; then place_units "$APP" || say "注意: systemd のユニットを置けませんでした"; fi
    die "戻す版がありません。いまの版はそのままです"
  fi
  load_state "$PREV"
  known_prev=$KNOWN
  [[ $EXISTS -eq 1 ]] || die "DB（$DB）がありません。ONKAN_DB_PATH を確かめてください。何も変えていません"
  if [[ $SCHEMA_BEFORE -gt $known_prev ]]; then
    backup=$(cat "$APP/.deploy-backup" 2>/dev/null || true)
    if [[ $with_db -eq 0 ]]; then
      say "前の版（スキーマ $known_prev まで）は、いまの DB（スキーマ $SCHEMA_BEFORE）を開けません。"
      say "DB も入れ替えの直前の写しへ戻すなら、次を流してください。**入れ替えの後の記録は失われます**:"
      say "  onkan-release rollback --with-db"
      die "何も変えていません"
    fi
    [[ -n $backup && -f $backup ]] || die "入れ替えの直前の写しがありません（14 日で消えます）。何も変えていません"
    as_onkan "$PREV/scripts/backup.js" verify --file "$backup" || die "写しを使えません: $backup。何も変えていません"
  elif [[ $with_db -eq 1 ]]; then
    say "前の版はいまの DB をそのまま開けるので、DB は戻しません（記録は残ります）。"
    with_db=0
  fi

  say "== 1. 前の版（$(commit_of "$PREV")）へ戻す"
  begin_stop
  if [[ $with_db -eq 1 ]]; then
    take_backup "$APP" "pre-rollback" || die "いまの DB の写しを取れませんでした（容量: df -h $BACKUP_DIR）"
    # 戻し終わってから覚える。断られた（DB がほかから開かれている、容量が足りない）ときは DB は元のままなので、
    # finish は戻そうとせずに、いまの版を起動する。
    as_onkan "$APP/scripts/backup.js" restore --from "$backup" || die "DB を戻せませんでした"
    DB_RESTORED=1
  fi
  if [[ -d $APP ]]; then rm -rf "$FAILED"; mv "$APP" "$FAILED"; fi
  SWAP=1
  mv "$PREV" "$APP"
  SWAP=2
  place_units "$APP" || die "systemd のユニットを置けませんでした"

  say "== 2. 起動して確かめる（最大 ${HEALTH_SECONDS} 秒）"
  start_and_check
  PHASE=done
  say ""
  say "前の版（$(commit_of "$APP")）で動いています。戻す前の版は $FAILED にあります。"
  say "手元から確かめる: node scripts/smoke.js https://<ドメイン>"
}

main() {
  local command=${1:-}
  [[ $# -ge 1 ]] || usage
  shift
  # 相対パスの archive を先に絶対にしてから移る（onkan が読めないフォルダで node を動かさない）。
  if [[ $command == install && $# -ge 1 && $1 != /* ]]; then set -- "$PWD/$1" "${@:2}"; fi
  cd /
  trap finish EXIT
  open_log "$command"
  case $command in
    install) do_install "$@" ;;
    rollback) do_rollback "$@" ;;
    *) usage ;;
  esac
}

main "$@"
exit 0
