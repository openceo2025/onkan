# Pitch / Judgement Evaluation Plan

## Goal
- Quantify false positive / false negative rates for note detection and judgement quality on mobile devices.

## Scope
- Target range: `C4` to `E5`
- Noise conditions: quiet room, fan noise, conversation-level ambient noise
- Devices: iOS Safari latest, Android Chrome latest

## Metrics
- `note_detection_precision`
- `note_detection_recall`
- `judgement_accuracy` (Perfect/Great/Good/Miss agreement against reference)
- `p95_detection_latency_ms`
- `drop_frame_rate` during gameplay

## Test Procedure
1. Prepare reference tracks with known note/timestamp labels (chart notes).
2. For each device/noise condition:
   - Run 3 takes per song (minimum 3 songs).
   - Record detector output events from `/sessions/{id}/events`.
3. Align detected events with reference labels using nearest-neighbor matching in judgement window.
4. Compute confusion matrix and latency distribution.
5. Compare against acceptance criteria.

## Acceptance Criteria (MVP)
- Detection precision: `>= 0.90`
- Detection recall: `>= 0.85`
- p95 latency: `<= 120ms`
- Gameplay frame rate: average `>= 45fps` on target devices

## Iteration Plan
- If precision fails: raise threshold multiplier and increase frame stability count.
- If recall fails: reduce threshold floor and widen pitch tolerance.
- If latency fails: lower analyser fft size and simplify draw path.

## Deliverables
- `reports/pitch-eval-YYYYMMDD.md`
- Updated detector parameters in `detector.js`
