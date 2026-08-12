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
