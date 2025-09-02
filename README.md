# オンカン Web アプリ 開発/実行ガイド

このリポジトリは、ブラウザ上で動作するシンプルな音感トレーニング Web アプリです。
マイク入力（getUserMedia）と WebAudio を使うため、ファイル直開き（file://）ではなく、
必ずローカルサーバー経由（http://localhost）で実行してください。

## なぜローカルサーバーが必要？
- マイク取得（`navigator.mediaDevices.getUserMedia`）は「安全なコンテキスト（HTTPS または localhost）」のみ許可。
- `file://index.html` を直接 Chrome で開くとマイクが動作しません。
- `http://localhost` は安全扱いなので、ローカルサーバーで開けば権限リクエストが通ります。

## クイックスタート（お好みの方法を1つ選べばOK）

### 1) VS Code Live Server（最も手軽・自動リロードあり）
- VS Code 拡張機能「Live Server」をインストール
- `index.html` を右クリック →「Open with Live Server」
- 立ち上がった URL（例: `http://127.0.0.1:5500/`）を開く

### 2) Python の簡易サーバー（標準搭載が多い）
- Windows の場合（Python Launcher 経由）: `py -m http.server 8000`
- もしくは共通: `python -m http.server 8000`
- ブラウザで `http://localhost:8000/` を開く

### 3) Node.js の静的サーバー
- `npx http-server -p 5173` で起動 → `http://localhost:5173/`
- あるいは `npx serve -l 5173` でも可

### 4) BrowserSync（自動リロードが強力）
- `npx browser-sync start --server --files "**/*"`
- 表示された URL を開く

## 実行時の注意とハマりどころ
- マイク許可: 初回アクセスでブラウザに「許可」する。拒否した場合はサイト設定から再許可。
- オーディオの自動再生制限: ページ読み込み直後は無音のことがあります。クリックやキー入力で再生（AudioContext の「解錠」）をトリガーしてください。
- 文字化け: 日本語が化ける場合は、エディタの保存文字コードを UTF-8 に統一してください。
- キャッシュ無効: Chrome DevTools の Network タブで「Disable cache」をオンにすると更新が確実に反映されます（DevTools を開いている間のみ有効）。
- 混在コンテンツ: `index.html` の背景動画は `http://` 参照です。将来 `https://` で配信する場合はブロックされるので、HTTPS へ変更または削除を検討してください。ローカル（http://localhost）では気にしなくてOK。

## デバッグのコツ
- DevTools: Sources でブレークポイント、Console でログ、Performance でフレーム処理の負荷を確認。
- 観測ポイント:
  - `#note-display` に検出した音名が表示されます。
  - 解析ループ（`eq.js`）は `requestAnimationFrame` で常時実行、トレーニング監視（`training.js`）は 100ms 間隔でポーリングします。
- 負荷が高いと感じたら: `eq.js` の `analyser.fftSize` を一時的に下げると軽くなります（開発中のみ推奨）。

## 推奨の開発スタイル（最小構成）
- 静的ファイルのみなので、上記いずれかのローカルサーバー＋ブラウザ DevTools で十分。
- 自動リロードが欲しければ Live Server または BrowserSync を使うと快適です。
- 将来、規模拡大やモジュール分割をしたくなったら、Vite などの開発サーバー導入も検討できます（現状のままでも動作に問題はありません）。

## デプロイのメモ
- 静的ホスティング（GitHub Pages/Netlify/Vercel など）にそのまま配置可能。
- `getUserMedia` は HTTPS 必須なので、配信先は `https://` で提供してください。外部リソース（背景動画など）も HTTPS に合わせると安心です。

---
困ったら: ローカルサーバーを使っているか（`http://localhost` で開いているか）、マイク権限が許可されているかをまず確認してください。
