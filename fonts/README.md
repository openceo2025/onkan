# 配るフォント

譜面の記号（ト音記号・休符・シール）に使う Noto Music を、自前で配る（計画書 D8、WP-5）。
Google Fonts が遮られる学校や家庭のフィルタでも譜面が崩れないようにするため。

| ファイル | 大きさ | sha256 |
|---|---|---|
| `NotoMusic-Regular.ttf` | 124,336 バイト | `aeb2998c380f5807cda77e1d94e4ac596429cb74d4fffb8da279d4f3144c0eae` |
| `OFL.txt` | 4,381 バイト | `1679cb60544990b4c2445320c6d5298e4bb0c08ff00dbb5a526f3793fdaa1e6f` |

- 入手元: github.com/google/fonts の `ofl/notomusic`（2026-12-10 に取得。ユーザーが 2026-12-08 に許可した 2 ファイルだけ）。
- ライセンス: SIL Open Font License 1.1。`OFL.txt` を一緒に配る（`/fonts/OFL.txt`）。
- サーバーが配るのは上の 2 ファイルだけ（`server/server.js` の `ROOT_PUBLIC_FILES`）。この README は配らない。
- `.gitattributes` で `fonts/**` を binary にしてある。改行を変えると sha256 が合わなくなる。
- `ui/notation.js` の記号の位置の補正（ト音記号を 0.92 間下げる、休符の墨の範囲）は、このフォントの実測に合わせてある。別の版へ替えるときは、譜面を替える前後で並べて確かめる。
