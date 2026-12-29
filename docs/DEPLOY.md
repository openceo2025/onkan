# Onkan を本番で動かす（WP-5）

この文書は、Onkan を VPS で動かす手順です。上から順に、そのまま流せるように書いてあります。

- `<ドメイン>`、`<ポート>`、`<VPS>`（SSH の接続先）、`<メールアドレス>` などの `<…>` は、ご自分の値に置き換えます。
- VPS の上のコマンドは root で流します。root でログインしない場合は、VPS に入ったら先に `sudo -i` を流します（1 行ずつ `sudo` を付けても、`>` や `*` のある行は動きません）。
- 手元の PC のコマンドは PowerShell です。リポジトリのフォルダで流します。

## 1. 全体の形

```text
ブラウザ ──https──▶ nginx（443。証明書と http→https の転送）
                      │ proxy_pass http://127.0.0.1:<ポート>
                      ▼
                    Onkan（systemd の onkan.service、Unix ユーザー onkan、Node 24）
                      │
                      ▼
                    /var/lib/onkan/onkan.sqlite（DB）── 毎日 ──▶ /var/backups/onkan/（14 日ぶん）
```

| 置き場 | 中身 | 持ち主 |
|---|---|---|
| `/opt/onkan` | いまの版のコード（`git archive` を展開したもの。git の checkout ではない） | root（onkan は読むだけ） |
| `/opt/onkan-previous` | 1 つ前の版（切り戻し用） | root |
| `/opt/onkan-node` | Onkan 専用の Node 24 | root |
| `/etc/onkan/onkan.env` | 設定（`ONKAN_ENV=production` など） | root:onkan、640 |
| `/var/lib/onkan` | DB（`onkan.sqlite` と `-wal`・`-shm`） | onkan、700 |
| `/var/backups/onkan` | DB の写し | onkan、700 |

- 同じ VPS のほかのサービス（mind-atlas）とは、Unix ユーザー・systemd のサービス・ポートを分けます。システムの Node も替えません。
- **DB とバックアップは、コードの木（`/opt/onkan`）の外に置きます。** 切り戻しは木を丸ごと入れ替えるので、木の中に DB があると、生きた DB が消えます。
- Onkan は `127.0.0.1` だけで待ち受けます。外からは nginx を通してしか届きません。
- 設定に秘密の値はありません（課金を入れる WP-7 で Stripe の鍵が加わります）。

## 2. 最初の一回

### 2.1 VPS の様子を確かめる

VPS へ SSH で入り、次を流します。結果は、このあとの手順の選び方に使います。

```bash
uname -m                      # x86_64 なら linux-x64、aarch64 なら linux-arm64 の Node を入れる
cat /etc/os-release | head -3
command -v node && node -v    # システムの Node（ほかのサービスが使っている。替えない）
ls /etc/nginx/sites-enabled   # 既存のサイト
certbot certificates          # 既存のサイトの証明書を certbot で取っているか
ss -ltnp                      # 使われているポート
```

- `ss -ltnp` に出ていないポートを、Onkan の `<ポート>` に選びます（例: `8810`。出ていたら別の数にします）。
- `nginx` か `certbot` が無い空の VPS なら、先に 5 章「新しい VPS へ戻す」の 1 で入れます。
- `certbot certificates` に既存のサイトの証明書が出れば、2.7 の「certbot --nginx」のやり方で揃えます。出なければ、既存のサイトの `ssl_certificate` の書き方に合わせます。

### 2.2 ユーザーと置き場

```bash
useradd --system --home-dir /var/lib/onkan --shell /usr/sbin/nologin onkan
install -d -o onkan -g onkan -m 700 /var/lib/onkan /var/backups/onkan
install -d -o root -g onkan -m 750 /etc/onkan
```

### 2.3 Node 24 を入れる

システムの Node は替えません。Onkan 専用の場所（`/opt/onkan-node`）へ、公式の配布物を置きます。Onkan のサービスだけがそれを使います。

```bash
ARCH=linux-x64                # 2.1 で aarch64 だったら linux-arm64
cd /tmp &&
curl -fsSLO https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt &&
FILE=$(grep -o "node-v24[0-9.]*-${ARCH}.tar.xz" SHASUMS256.txt | head -n 1) &&
curl -fsSLO "https://nodejs.org/dist/latest-v24.x/${FILE}" &&
grep " ${FILE}\$" SHASUMS256.txt | sha256sum -c - &&
rm -rf /opt/onkan-node.new && mkdir /opt/onkan-node.new &&
tar -xJf "$FILE" -C /opt/onkan-node.new --strip-components=1 &&
chown -R root:root /opt/onkan-node.new &&
/opt/onkan-node.new/bin/node -v | grep '^v24' &&
rm -rf /opt/onkan-node.old &&
{ [ ! -d /opt/onkan-node ] || mv /opt/onkan-node /opt/onkan-node.old; } &&
mv /opt/onkan-node.new /opt/onkan-node &&
echo "Node を置きました" || echo "失敗しました。いまの Node はそのままです"
rm -f "$FILE" SHASUMS256.txt
```

照合（`sha256sum`）が合わない、展開できない、`v24` で始まらない、のどれでも「失敗しました」と出て、いまの Node は替わりません。「Node を置きました」と出てから次へ進みます。

Node 24 の中で版を上げるときも、同じ手順を流してから `systemctl restart onkan` します。動かなければ `mv /opt/onkan-node /opt/onkan-node.bad && mv /opt/onkan-node.old /opt/onkan-node && systemctl restart onkan` で戻します。

### 2.4 設定のファイル

リポジトリの `deploy/onkan.env.example` を `/etc/onkan/onkan.env` に写し、`<ドメイン>` と `<ポート>` を置き換えます。

```bash
nano /etc/onkan/onkan.env     # deploy/onkan.env.example の中身を貼って、<…> を置き換える
chown root:onkan /etc/onkan/onkan.env
chmod 640 /etc/onkan/onkan.env
grep -E '^(ONKAN_ENV|ONKAN_PUBLIC_ORIGIN|ONKAN_TRUST_PROXY|ONKAN_DB_PATH|ONKAN_BIND|PORT)=' /etc/onkan/onkan.env
```

- `ONKAN_ENV=production` は必須です。無いとサーバーは起動しません。
- このファイルは、サーバーも道具も `node --env-file` で読みます（systemd の `EnvironmentFile=` は使いません。読み方が違い、サーバーと道具が別の DB を使うことがあるためです）。
- `ONKAN_DB_PATH` は `/var/lib/onkan` の下にします。systemd のユニットが書き込みを許すのはここだけです。
- `ONKAN_PUBLIC_ORIGIN` は `https://<ドメイン>`（末尾の `/` なし）。参加リンクと設定用リンクの URL にもなります。**後から変えると、配ったリンクとログイン状態が全部切れます。**
- `ONKAN_TRUST_PROXY` は必須で、nginx の後ろなので `true` です。無いと起動しません。nginx は `X-Forwarded-For` を `$remote_addr` で上書きして渡します（`deploy/nginx-onkan.conf`）。

### 2.5 DNS（ご自身の作業）

ドメインの管理画面で、`<ドメイン>` の A レコード（IPv6 も使うなら AAAA）を VPS のアドレスへ向けます。2.7 の証明書は、DNS が VPS を指してからでないと取れません。

```powershell
Resolve-DnsName <ドメイン>
```

### 2.6 最初の版を入れる

3 章「更新の手順」をそのまま流します。最初の 1 回は、DB が無いので写しは取らず、systemd のユニット（`onkan.service`、`onkan-backup.service`、`onkan-backup.timer`）も置かれます。

### 2.7 nginx のサイトと証明書

設定のファイルを作ります。`<ドメイン>` と `<ポート>` の字はそのまま残し、右側の `onkan.example.com` と `8810` をご自分の値に替えます。

```bash
sed -e 's/<ドメイン>/onkan.example.com/g' -e 's/<ポート>/8810/g' \
  /opt/onkan/deploy/nginx-onkan.conf > /etc/nginx/sites-available/onkan
```

**これを流すのは最初の 1 回だけです。** もう一度流すと、あとで certbot が書き足す 443 番の設定と、手で直した所が消えます（流してしまったら、下の「つなぐ」と `certbot` も流し直します）。

つなぎます。こちらは何度流してもかまいません。

```bash
ln -sfn /etc/nginx/sites-available/onkan /etc/nginx/sites-enabled/onkan
if nginx -t; then
  systemctl reload nginx && echo "サイトを足しました"
else
  rm -f /etc/nginx/sites-enabled/onkan
  nginx -t && echo "足したサイトを外しました。ほかのサイトはそのままです。/etc/nginx/sites-available/onkan を直して、このブロックをもう一度流してください"
fi
```

- **失敗したのにリンクを残さないでください。** 動いている nginx はそのままでも、次に nginx か VPS が再起動したときに、同じ VPS のほかのサイトも止まります。上のコマンドは、失敗したらリンクを外し、元の設定で `nginx -t` が通ることを確かめます。

「サイトを足しました」と出てから、証明書を取ります。443 番と、http→https の転送を書き足させます。

```bash
certbot --nginx --redirect -d <ドメイン>
nginx -t && systemctl reload nginx
```

- 既存のサイトが certbot を使っていない場合は、`certbot --nginx` の代わりに、既存のサイトと同じやり方で証明書を用意します。`/etc/nginx/sites-available/onkan` の `listen 80;` と `listen [::]:80;` を `listen 443 ssl;` と `listen [::]:443 ssl;` に替え、`ssl_certificate` と `ssl_certificate_key` の 2 行を足し、ファイルの終わりに次の転送を足してから、「つなぐ」のブロックを流します。

  ```nginx
  server {
      listen 80;
      listen [::]:80;
      server_name <ドメイン>;
      return 301 https://$host$request_uri;
  }
  ```
- 画面のコード（合わせて約 440KB）は nginx が圧縮して送ります（`nginx-onkan.conf` の `gzip` の行）。
- 応答ヘッダー（CSP、HSTS など）は Onkan が付けます。nginx で `add_header` を足すと二重になるので足しません。

### 2.8 外から確かめる

手元の PC で流します。

```powershell
node scripts/smoke.js https://<ドメイン>
```

最後に「すべて合格」と出れば、次へ進みます。health、配るファイル（鍵盤の音とフォントを含む）、配ってはならないもの、閉じた API とデモログイン、応答ヘッダー、http→https の転送を確かめます。データは書きません。

### 2.9 最初の先生を作る

VPS で流します。設定用リンクが出るので、先生へ渡します（7 日間、1 回だけ使えます）。

```bash
sudo -u onkan /opt/onkan-node/bin/node --env-file=/etc/onkan/onkan.env \
  /opt/onkan/scripts/admin.js create-teacher --email '<メールアドレス>' --name '<名前>' --plan beta
```

名前に空白が入るときは、上のように引用符で囲んだままにします（例: `--name '山田 花子'`）。

**ブラウザで確かめます。** 自分用の先生を 1 人作り、出たリンクを `https://<ドメイン>` で開いてパスワードを決め、先生のノートが出たら、**ページを読み込み直しても入ったまま**であることを見ます。入り直しを求められるなら、ログインのクッキーがブラウザに残っていません（`https://` で開いているか、`ONKAN_PUBLIC_ORIGIN` が合っているかを確かめます）。本物の HTTPS でのクッキーの行き来は、手元では確かめられていないので、先生を招く前に必ず見てください。

ほかのコマンド（`setup-link`、`list-teachers`、`set-plan`、`disable-teacher`、`list-students`、`delete-student`、`delete-teacher`、`feedback`、`contact`、`contact-done`、`contact-delete`、`usage`）も同じ形で流します。使い方は `docs/ENVIRONMENT.md` の「運営者の道具」です。

### 2.10 先生を招く前に

- **規約とプライバシーポリシー**: 公開する日に、`terms.html` と `privacy.html` の【要記入】（残っているのは制定日と最終更新日だけです）にその日の日付を入れ、文面を確かめて、両方の「これはたたき台です」の段落を消します。コミットして push し、3 章で入れます。
- **サーバーの場所**: `privacy.html` 6 章に「GMOインターネット株式会社の ConoHa VPS（日本国内）」と書いてあります。「日本国内」はまだ推測です。**VPS に Onkan を置く前に**、ConoHa の管理画面でサーバーのリージョンを見て、国内でなければ `privacy.html` を直します。
- **止まったときの知らせ**: Onkan は、自分が止まったことを知らせません。外の監視サービス（無料のもので足ります）に `https://<ドメイン>/api/v1/health` を登録し、200 以外のときと応答が無いときに、自分へメールが届くようにします。DB に書けないとき（ディスクが一杯など）も、ここが 503 になります。知らせが来たら 6 章を見ます。
- **週に 1 回の作業**: 5 章の「手元へ写す」を予定に入れます。毎日のバックアップが失敗していることにも、ここで気づけます。
- **返信用のメールアドレス**: お問い合わせへの返事に使う専用のアドレスを 1 つ作ります（差出人の表示名も「Onkan運営」にします）。個人のアドレスから返すと、相手にそれが見えます。アドレスは規約にもリポジトリにも書きません。
- **お問い合わせ**: 届いても知らせは来ません。週に 1 回、`admin.js contact` で未対応のものを見ます（読み方と返事のしかたは `docs/ENVIRONMENT.md` の「運営者の道具」）。招く前に、`https://<ドメイン>/contact.html` から自分で 1 件送り、`contact` で読めて `contact-delete` で消せることを確かめます。フォームは Onkan と同じサーバーにあるので、サーバーが止まっている間は窓口も止まります。

## 3. 更新の手順

**手元の PC で**（リポジトリのフォルダ。push 済みのコミットだけを出します）

```powershell
git fetch
git status -sb                # 「## <ブランチ>...origin/<ブランチ>」の後ろに [ahead …] が無く、変更が無いこと
$sha = git rev-parse HEAD
git archive --format=tar.gz -o "$env:TEMP\onkan-$sha.tar.gz" $sha
scp "$env:TEMP\onkan-$sha.tar.gz" "<VPS>:/tmp/"
ssh <VPS> "mkdir -p /tmp/onkan-release && tar -xzf /tmp/onkan-$sha.tar.gz -C /tmp/onkan-release deploy/onkan-release.sh && bash /tmp/onkan-release/deploy/onkan-release.sh install /tmp/onkan-$sha.tar.gz $sha"
```

- root でログインしない場合は、最後の行の `ssh` を `ssh -t` に、`bash` を `sudo bash` にします（`-t` が無いと、sudo がパスワードを聞けずに断ります）。
- スクリプトを `ssh <VPS> "bash -s"` へ流し込まないでください。PowerShell から流し込むと改行や BOM が混ざります。上のように、ファイルにしてから流します。
- 途中で SSH が切れても、VPS の側は最後まで進みます。つなぎ直して `tail -n 40 /var/log/onkan-deploy.log` で結果を見ます。

`deploy/onkan-release.sh install` がすること:

1. 新しい版を `/opt/onkan.new` へ展開し、**サーバーを止める前に**、ディスクの空き・設定・Node・いまの DB を開ける版か・systemd のユニットを確かめる。だめならここで止まり、いまの版は動いたまま。同じ版がもう入っていれば何もしない。前の回が途中で殺されていたら（VPS の再起動など）、片付けてから続ける。
2. サーバーを止め、DB の写しを `/var/backups/onkan/onkan-<日時>-pre-deploy-<SHA>.sqlite` に取る。
3. いまの版を `/opt/onkan-previous` へ移し、新しい版を `/opt/onkan` にする。systemd のユニットを置き直す。
4. 起動して health（DB に届くこと）を 30 秒まで待ち、5 秒おいてもう一度確かめる。
5. 2 の後のどこで失敗しても、元の版のコードとユニットへ戻して起動し直す。新しい版が DB の形（スキーマ）を変えていたら、DB も 2 の写しへ戻す（変わった後の DB は `/var/lib/onkan/onkan.sqlite.before-restore-<日時>` に残る）。
6. 成功したら、DB のスキーマの番号（前 → 後）と、前の版へ戻すときの 1 行を出す。

最後に、手元で `node scripts/smoke.js https://<ドメイン>` を流します。

### 途中で止まったとき

画面（と `/var/log/onkan-deploy.log`）の最後の言葉を見ます。

| 最後の言葉 | サイト | 次に流すもの |
|---|---|---|
| `止めました: …`（「失敗しました。元へ戻します。」が無い） | 何も変わっていない。動いたまま（止まっているときは「注意: いまサイトは止まっています」と出る） | 理由を直して、3 章をもう一度。止まっていれば、画面に出た 1 行を流す |
| `止めました: 空きが足りません: …` | 何も変わっていない。動いたまま | `df -h` で一杯のディスクを、`du -xh --max-depth=2 /var /opt` で大きいものを探し、空けてから 3 章をもう一度 |
| `入れ替える前に止めました。いまの版で動いています` | 動いている | 理由（多くはディスクの容量。`df -h`）を直して、3 章をもう一度 |
| `元の版（…）で動いています` | 動いている（1 つ前の状態） | 何も流さない。**4 章も流さない。** 画面に出たログを見てコードを直す |
| `サイトは止まっています。…次の 1 行を流してください` | **止まっている** | 画面に出た 1 行をそのまま流す |
| 何も出ずに切れている（VPS の再起動など、途中で殺された） | 止まっているか、入れかけの版で動いている | 3 章をもう一度（同じコミットでよい）。4 章の途中だったなら、4 章の同じ行をもう一度。「戻す版がありません」と出たら、もう戻っているので `systemctl restart onkan` |
| `ほかの入れ替えがまだ走っています` | 入れ替えの途中 | `tail -f /var/log/onkan-deploy.log` で終わりを待つ |

使い終わった archive は消してかまいません（`rm -r /tmp/onkan-*.tar.gz /tmp/onkan-release`。手元の `$env:TEMP` の分も）。

## 4. 切り戻しの手順

入れ替えには成功したが、使ってみて問題が見つかったときに、1 つ前の版へ戻します。VPS で流します。

```bash
onkan-release rollback
```

- 前の版のコードと systemd のユニットへ戻して起動し、health を確かめます。DB はそのままなので、入れ替えの後の練習の記録は残ります。
- 途中で SSH が切れても、VPS の側は最後まで進みます。つなぎ直して `tail -n 40 /var/log/onkan-deploy.log` で結果を見ます。
- 戻す版が無いときは「戻す版がありません」と言い、何も変えません。
- 起動できなければ、戻す前の版で起動し直します（3 章の「途中で止まったとき」の表と同じ読み方）。

**DB のスキーマが変わっていたとき**（入れ替えの最後に「スキーマ 3 → 4」などと出たとき）は、前の版は新しい DB を開けません。上のコマンドはそう言って、何も変えずに止まります。DB も入れ替えの直前の写しへ戻すなら、次を流します。**入れ替えの後の記録（練習の結果、先生の操作）は失われます。** 流す前に、先生へ知らせてください。

```bash
onkan-release rollback --with-db
```

- 入れ替えの後にした、先生の無効化・あいことばの作り直し・名簿から外す・パスワードの決め直し・記録の削除も、元に戻ります（無効にした先生がまた入れるなど）。画面に写しの日時が出るので、**その後にしたものをやり直します**。
- DB を戻せなかったとき（容量が足りないなど）は、何も変えずに、いまの版で起動し直します。
- 戻す前のいまの DB も `/var/backups/onkan/onkan-<日時>-pre-rollback.sqlite` に取ります。
- 入れ替えの直前の写しは 14 日で消えます。それより後は `--with-db` で戻せません。

どちらの後も、手元で `node scripts/smoke.js https://<ドメイン>` を流します。戻せるのは 1 つ前の版までです（それより前へは、そのコミットで 3 章を流します。DB のスキーマが同じときだけ入ります）。

## 5. バックアップと復元

### 毎日のバックアップ

`onkan-backup.timer` が毎日 4:30（サーバーの時計）に、DB の写しを `/var/backups/onkan` へ取り、14 日より古い写しを消します。写しは `server/db.js` の関数（`VACUUM INTO`）で取るので、サーバーが動いている最中でも、ある一瞬の DB がそのまま写ります。**DB のファイルを cp で写さないでください**（本体と `-wal` の食い違った組を写すことがあり、写しが壊れます）。

```bash
systemctl list-timers onkan-backup.timer      # 次に動く時刻
journalctl -u onkan-backup -n 20 --no-pager   # 前回の結果（「写しを取りました」と整合性 ok）
ls -l /var/backups/onkan/
```

「先生が 1 人もいない」と出て失敗していたら、空の DB で動いています。古い写しは消さずに残してあります。`ONKAN_DB_PATH` と `ls -l /var/lib/onkan` を確かめます。

すぐに 1 つ取るとき:

```bash
systemctl start onkan-backup.service
```

### 手元へ写す（週に 1 回）

VPS の中の写しは、VPS ごと失われたときには役に立ちません。週に 1 回、手元の PC へ写します。

```powershell
New-Item -ItemType Directory -Force "$HOME\onkan-backups" | Out-Null
scp "<VPS>:/var/backups/onkan/onkan-*.sqlite" "$HOME\onkan-backups\"
Get-ChildItem "$HOME\onkan-backups\onkan-*.sqlite" | Sort-Object Name | Select-Object -Last 1 -ExpandProperty Name
```

最後に、手元でいちばん新しい写しの名前が出ます。**名前の日付が 2 日より古ければ、写せていないか、毎日のバックアップが失敗しています。** `scp` の失敗が出ていなければ、VPS で `journalctl -u onkan-backup -n 20 --no-pager` を見ます。

root でログインしない場合は、`/var/backups/onkan` を読めません（onkan だけが読めます）。`scp` の行の代わりに、次を流します。

```powershell
ssh -t <VPS> "umask 077; sudo tar -C /var/backups/onkan -cf - . > onkan-backups.tar"
scp "<VPS>:onkan-backups.tar" "$HOME\onkan-backups\"
tar -xf "$HOME\onkan-backups\onkan-backups.tar" -C "$HOME\onkan-backups"
Remove-Item "$HOME\onkan-backups\onkan-backups.tar"
ssh <VPS> "rm onkan-backups.tar"
```

手元の写しには先生のメールアドレスと生徒の記録が入っています。人と共有するフォルダに置かないでください。

写した後に、**14 日より古い手元の写しを消します**（プライバシーポリシーで、消した記録はバックアップからもおよそ 1 か月以内に消えると約束しています）。

```powershell
$limit = (Get-Date).ToUniversalTime().AddDays(-14).ToString("yyyyMMdd")
Get-ChildItem "$HOME\onkan-backups\onkan-*.sqlite" | Sort-Object Name -Descending | Select-Object -Skip 1 |
  Where-Object { $_.Name.Substring(6, 8) -lt $limit } | Remove-Item
```

（名前の日時で選びます。ファイルの更新日時は、写した時刻になっています。いちばん新しい 1 つは、古くても残します。新しい写しが来ていないまま流しても、手元が空にならないようにするためです。）

### 写しを確かめる

```bash
sudo -u onkan /opt/onkan-node/bin/node --env-file=/etc/onkan/onkan.env \
  /opt/onkan/scripts/backup.js verify --file /var/backups/onkan/<写し>
```

「整合性 ok」と、スキーマの番号、先生・生徒・練習の結果などの行の数が出ます。

### 復元する

```bash
systemctl stop onkan
sudo -u onkan /opt/onkan-node/bin/node --env-file=/etc/onkan/onkan.env \
  /opt/onkan/scripts/backup.js restore --from /var/backups/onkan/<写し> &&
systemctl start onkan
```

- `restore` は、写しが壊れていないこと、Onkan の DB であること、このサーバーが開ける版であること、サーバーが止まっていることを確かめ、新しいファイルを書き終えてから入れ替えます。
- 失敗したら、いまの DB は元の場所にあります（画面に「いまの DB は変えていません」か「前の DB を元の場所へ戻しました」と出ます）。サーバーは止まったままなので、元の DB のまま動かすなら `systemctl start onkan` を流します。「元へ戻すのにも失敗しました」と出たときだけは、画面に出た場所から DB を移すまで起動しないでください（空の DB が新しく作られます）。
- **写しの後にした、先生の無効化・あいことばの作り直し・名簿から外す・パスワードの決め直し・記録の削除は、元に戻っています。** 画面に写しの日時が出るので、その後にしたものをやり直します。
- いまの DB（と `-wal`・`-shm`）は消さずに、`/var/lib/onkan/onkan.sqlite.before-restore-<日時>` へ移します。**確かめ終わったら消します**（`rm /var/lib/onkan/onkan.sqlite.before-restore-*`。消した生徒の記録が残り続けないように。忘れても、30 日たつと毎日のバックアップが消します）。
- 戻した後は、手元で `node scripts/smoke.js https://<ドメイン>` を流し、先生として入って生徒の記録が見えることを確かめます。
- サーバーが動いたままなら、`restore` は「サーバーが動いています」と断ります。

### 新しい VPS へ戻す（VPS ごと失ったとき）

1. 空の Ubuntu なら、先に nginx と certbot を入れます。VPS の事業者の画面（と、使っていれば `ufw`）で、80 番と 443 番を開けます。

   ```bash
   apt update && apt install -y nginx certbot python3-certbot-nginx
   ```
2. 2 章と 3 章のとおりに、空のまま入れます（2.9 の先生は作りません）。
3. 手元の写しを送り、置き場へ入れます。

   ```powershell
   scp "$HOME\onkan-backups\<写し>" "<VPS>:/tmp/"
   ```

   ```bash
   install -o onkan -g onkan -m 600 /tmp/<写し> /var/backups/onkan/ && rm /tmp/<写し>
   ```
4. 上の「復元する」を流します。
5. 手元で `node scripts/smoke.js https://<ドメイン>` を流し、先生として入って生徒の記録が見えることを確かめます。

ドメインが同じなら、配った参加リンクはそのまま使えます。

### 復元の練習

βの前に 1 回、本番の写しを手元で戻して起動できることを確かめておくと安心です（手元は Node 24 が要ります）。

```powershell
$env:ONKAN_ENV = "production"
$env:ONKAN_PUBLIC_ORIGIN = "http://localhost:18080"
$env:ONKAN_DB_PATH = "$env:TEMP\onkan-restore-test\onkan.sqlite"
$env:ONKAN_TRUST_PROXY = "false"
$env:PORT = "18080"
node scripts/backup.js restore --from "$HOME\onkan-backups\<写し>"
node server/server.js          # 別の PowerShell で: node scripts/smoke.js http://localhost:18080 --no-http-redirect
```

確かめ終わったら、`$env:TEMP\onkan-restore-test` を消し（先生のメールアドレスが入っています）、**この PowerShell の窓を閉じます**（production の環境変数が残っていて、そのまま `npm run dev` などを流すと production として動きます）。

## 6. 困ったとき

まず次の 3 つを見ます。`active (running)` でなければ `systemctl restart onkan` を流し、それでも動かなければ、ログに出た言葉を下の表で探します。

```bash
systemctl status onkan --no-pager
journalctl -u onkan -n 100 --no-pager
curl -s http://127.0.0.1:<ポート>/api/v1/health
```

| 出ること | 理由と直し方 |
|---|---|
| `/etc/onkan/onkan.env: not found`（ファイルはあるのに出る） | ユーザー onkan が読めない。`chown root:onkan /etc/onkan /etc/onkan/onkan.env`、`chmod 750 /etc/onkan`、`chmod 640 /etc/onkan/onkan.env` の後に `systemctl restart onkan` |
| `ONKAN_ENV is not set` | `/etc/onkan/onkan.env` に `ONKAN_ENV=production` が無い。足して `systemctl restart onkan` |
| `ONKAN_PUBLIC_ORIGIN must be set` / `must be only scheme://host` | `ONKAN_PUBLIC_ORIGIN` が無い・パスが付いている。`https://<ドメイン>` にする |
| `database schema version N is newer than this server` | 新しい版で作った DB を古い版で開いた。`ls /var/backups/onkan/*pre-deploy*` で入れ替えの直前の写しを確かめ、5 章の「復元する」で戻す（入れ替えの後の記録は失われる） |
| `PORT must be` / `ONKAN_PUBLIC_ORIGIN must start with https://` | `/etc/onkan/onkan.env` の値の誤り。直して `systemctl restart onkan` |
| `ONKAN_TRUST_PROXY must be true or false` | `/etc/onkan/onkan.env` に無いか、綴りが違う。`ONKAN_TRUST_PROXY=true` にして `systemctl restart onkan` |
| `a restore was interrupted` | 復元の入れ替えの途中で落ちて、DB が元の名前の場所に無い。画面に出たファイルを元の名前へ戻す（`mv /var/lib/onkan/onkan.sqlite.before-restore-<日時> /var/lib/onkan/onkan.sqlite`。同じ日時の `-wal`・`-shm` があれば一緒に）か、5 章の「復元する」をもう一度流す |
| `unable to open database file` / `attempt to write a readonly database` | DB の持ち主が onkan でない（root で作った・写した）。`chown onkan:onkan /var/lib/onkan/onkan.sqlite*` の後に `systemctl restart onkan` |
| `EADDRINUSE` | ポートがほかで使われている。`ss -ltnp` で空いているポートを選び、`/etc/onkan/onkan.env` の `PORT` と `/etc/nginx/sites-available/onkan` の `proxy_pass` の両方を直し、`systemctl restart onkan` と `nginx -t && systemctl reload nginx` を流す |
| health が 503（`"db":"unreachable"`） | DB を読めないか、書けない（60 秒に 1 回、実際に書いて確かめている）。ディスクが一杯なら空ける。`df -h`、`ls -l /var/lib/onkan` |
| 画面は出るが、ログインしても入れない | `https://` で開いているか。production のクッキーは `Secure` なので、http では送られない |
| 書き込みが 403 `FORBIDDEN_ORIGIN` | ブラウザで開いている URL と `ONKAN_PUBLIC_ORIGIN` が違う（`www.` の有無、ポートなど） |

設定を変えたら `systemctl restart onkan`、nginx を変えたら `nginx -t && systemctl reload nginx` です。
