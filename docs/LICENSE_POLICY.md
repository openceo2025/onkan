# Content License Policy

## Principles
- Track rights separately for:
  - Composition (score/work)
  - Recording/audio source
  - Chart/transcription
- No content is published without an explicit license record.

## Allowed License Types
- `PUBLIC_DOMAIN`
- `CC0`
- `CC-BY` (attribution required)
- `LICENSED` (contracted content)

## Required Metadata
- `content_id`
- `title`
- `composer`
- `source_url`
- `license_type`
- `license_version`
- `license_url`
- `license_proof` (URL / screenshot path / contract id)
- `attribution_text` (if required)
- `attribution_display_location`
- `modification_notice` (if modified)
- `commercial_use_allowed` (boolean)
- `derivative_allowed` (boolean)
- `additional_restrictions_added` (must be `false` for Creative Commons material)

## Publish Checklist
1. License record exists in ledger.
2. Commercial usage flag is verified.
3. Attribution text is prepared (if required).
4. License link, license version, modification notice, and attribution display location are verified.
5. No additional legal or technical restrictions are imposed on Creative Commons material.
6. Chart creator rights are confirmed.
7. Reviewer sign-off is stored.

## Enforcement
- If any required license field is missing, the song remains unpublished.
- Paid content (`is_free=false`) must also include contract reference.

## Pitch Evaluation Corpora

Evaluation audio is governed separately from songs, but the same evidence standard applies.

- Keep third-party raw corpora outside the public static tree and outside Git by default.
- A downloadable source is not automatically redistributable.
- Internal testing for a product under development must not assume that a non-commercial license is acceptable.
- Do not use NC-only data for parameter tuning, release gates, CI, or published benchmark claims without explicit permission.
- Public test fixtures and browser-delivered samples count as redistribution.
- User recordings require explicit recording action and consent before promotion into a repository fixture.

Each corpus entry planned for `data/pitch-eval/sources.json` must include:

- `source_id`
- `title`
- `source_url`
- `version`
- `downloaded_at`
- `sha256`
- `license_id`
- `license_version`
- `license_url`
- `license_proof_path`（取得時点の規約本文またはスクリーンショットを保存したローカル証拠。Gitへ含められない場合も台帳上の所在を固定する）
- `license_proof_captured_at`
- `attribution_text`
- `attribution_display_location`
- `modification_notice`（変換・切り出し・移調などの変更内容。変更なしの場合も `none` と明記する）
- `commercial_use_allowed`
- `redistribution_allowed`
- `derivatives_allowed`
- `usage_scope` (`ci_fixture`, `local_evaluation`, or `reference_only`)
- `conversion_notes`
- `additional_restrictions_added` (must be `false`)

Current planning decisions are recorded in `docs/PITCH_DETECTION_COMPLETION_PLAN.md`. Recheck the official source and license at download time; the planning document is not license proof.

### Adopted corpora (2026-08-12, T-604)

台帳の正本は `data/pitch-eval/sources.json`。以下はその帰属表示であり、
`attribution_display_location` が指す先である。

- **TinySOL** by Carmine Emanuele Cella, Daniele Ghisi, Vincent Lostanlen, Fabien Lévy,
  Joshua Fineberg and Yan Maresz — [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) —
  <https://doi.org/10.5281/zenodo.3685367>
- **Salamander Grand Piano** by Alexander Holm —
  [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) —
  <https://freepats.zenvoid.org/Piano/acoustic-grand-piano.html>

どちらも無改変で読み込んでいる（`modification_notice: none`）。TinySOL は配布物が
44.1 kHz mono 16-bit WAV、Salamander の 44.1 kHz 16-bit 版も WAV なので、復号も
再標本化も移調も挟んでいない。

生の書庫と取得時の規約キャプチャは `.gitignore` により Git の外に置く。台帳が
所在と sha256 を固定しているので、再取得して照合すれば同じ入力を再現できる。

### Excluded and why

- **Philharmonia**: サンプルを as is で提供・販売できないため再配布不可。合格証拠に採らない。
- **University of Iowa MIS**: 正式なライセンス条文が無く再配布可否を書面確認できていない。
- **MAESTRO / MAPS / Good-Sounds**: 非商用条項。上記「Do not use NC-only data ...」に該当。
- **NSynth**: CC BY 4.0 だが 16 kHz 配布で再標本化が必須になり、高次倍音が落ちる。
