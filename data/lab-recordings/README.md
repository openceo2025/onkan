# Lab recordings

`/pitch-lab/` で録った WAV と JSONL の置き場。ここへ入れたものが
`npm run report:replay` の入力になる。

生音は Git へ入れない（`.gitignore` 済み）。追跡するのは裁定台帳
`adjudications.json` だけである。

## 置き方

端末から持ってきた 2 ファイルを、そのまま同じフォルダへ入れるだけでよい。

```
data/lab-recordings/
  adjudications.json                       ← 裁定台帳（追跡する）
  R5G/
    grand-piano-1/
      onkan-lab-<session_id>-48000hz.wav
      pitch-lab-<session_id>.jsonl
    strings/
      ...
  p20lite/
    ...
  chromebook/
    ...
```

フォルダ名は人間が読むためのもので、集計には使わない。端末・楽器・音色・強弱・
距離・環境は JSONL の中の `context` から読む。つまり **収録前に lab の「条件設定」を
正しく合わせておくことが、後からの集計の唯一の根拠**になる。

組にする鍵は JSONL の中の `session_id` である。端末側のダウンロードで
`... (1).wav` のように名前が変わっても拾える。

## 収録の手順

1. lab を開き、「条件設定」で端末・楽器・音色・強弱・距離・環境を合わせる
2. マイク開始 → キャリブレーション → 「この環境で検出する」
3. **録音開始**（ボタンが赤い残り時間表示になる）
4. スイープを弾き通す。押しミスは `無効 X`、無反応は `無出力 N` を押す
5. 録音停止 → **WAV保存** → **保存**（JSONL/CSV）

WAV保存を先に、JSONLの保存を後にすること。JSONL 側に WAV のファイル名と
録音開始位置が書き込まれ、それが突き合わせの原点になる。

録音の上限は出題数から自動で決まる（1 問 3.5 秒 + 余白、最大 10 分）。
上限に達すると赤い表示が残り 30 秒で色を変え、打ち切られた場合は
JSONL に `truncated: true` が残る。**低メモリ端末では full sweep 1 本より、
quick sweep を複数本に分けた方が安全**である。リプレイ側は録音をまたいで
合算するので、分けても失われるものはない。

## 回し方

```bash
npm run report:replay
```

`reports/lab-replay/<timestamp>-<engine>/` に以下が出る。

- `report.md` — 全体・群別・最悪群・要確認の一覧
- `rows.json` — take 1 件ずつの採点
- `review/*.wav` — 押しミス候補の切り出し（前 0.3 秒 / 後 1.5 秒）

### 押しミスの裁定

期待音から 2 半音以内の誤りで、あいまい判定でもないものは「押しミス候補」として
`review/` に切り出される。**自動では無罪にしない。** 裁定するまでは誤りとして
数える（未裁定を無罪にすると、レビューを溜めるほど数字が良く見えるため）。

切り出しを聴いて判断し、台帳へ書き込む。

```bash
node scripts/replay_lab_recordings.js --adjudicate <session_id>:<take_id>=human_mishit
```

裁定は 3 種類。

| 裁定 | 意味 | KPI |
| --- | --- | --- |
| `human_mishit` | 自分が違う鍵を押した | 分母から外す |
| `detector_error` | 検出器が間違えた | 誤りとして数える |
| `unclear` | 聴いても判断できない | 誤りとして数える |

一度下した裁定は `session_id:take_id` で台帳に残り、以降の実行へ自動で効く。
録音を足しても、過去の裁定はやり直しにならない。

オクターブ誤りは距離にかかわらず押しミス候補にしない。検出器側の典型的な
失敗なので、人間のせいにできる余地を作らない。

### 変更が効いたかを確かめる

同じ PCM を 2 つの設定へ流す paired 比較だけを、改善の証拠にする。
弾き直しでは演奏そのものが変わるので、変更の効果を分離できない。

```bash
node scripts/replay_lab_recordings.js --baseline baseline.json --candidate candidate.json
```

設定ファイルは `OnkanPitchEngine.createProcessor` へ渡すオプションの差分。
`report.md` の「paired 比較」に、良くなった take と悪くなった take が
1 件ずつ名前付きで出る。悪化が 0 件でないなら、その変更は入れない。

`--baseline` を付けない通常の実行では、**録音時に適用されていた校正設定**
（JSONL の `engine_options`）をそのまま使って流し直す。校正込みで録った音を
未校正で流すと、差が校正由来か変更由来か分けられなくなるためである。

## 読み方の注意

- 全体の平均は、悪い群を良い群で薄めて見せる。**最悪群を先に見る**
- 合格基準は全体 exact recall 99% 以上、各群 95% 以上、octave error 0 件
  （`docs/PITCH_EVAL_PLAN.md` 7）
- 「live と replay の不一致」に行が出たら、それはこのレポートが収録条件を
  再現できていない合図である。数字を読む前にそちらを潰す
- 1 音あたり 3 回（quick sweep）では 95% を主張できない。数字を出す段には
  full sweep か、quick sweep の反復で 1 音 10 回以上を貯める
