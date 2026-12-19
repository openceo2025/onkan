# Pitch Detection Regression Report

- Date: 20260719
- Detector under test: `OnkanPitchEngine.__test.analyzePitchFrame` (actual MPM + spectral candidate code)
- Sample rates: 44.1 kHz and 48 kHz
- Coverage: C4-E5, 4 takes per note/rate/condition

| condition | exact recall | safe rejection | octave error | other error | frames |
|---|---:|---:|---:|---:|---:|
| clean_harmonic | 100.0% | 0.0% | 0.0% | 0.0% | 136 |
| dominant_second_harmonic | 100.0% | 0.0% | 0.0% | 0.0% | 136 |
| quiet_distant_input | 100.0% | 0.0% | 0.0% | 0.0% | 136 |
| nearly_missing_fundamental | 94.9% | 5.1% | 0.0% | 0.0% | 136 |

Out-of-range octave fold check: **0/40** C3-E3/C6-E6 probes were incorrectly folded into the accepted C4-E5 lesson range.

## Interpretation

- This report now executes the real detector. The 2026-02-22 report only rounded generated frequencies and is retained as historical data, not detector evidence.
- Safe rejection is intentional for acoustically ambiguous frames; it is preferable to consuming a lesson question with a guessed octave.
- Unit tests separately cover the 17 bundled WAV samples, display-rate-independent onset timing, octave-change hysteresis, and shared-engine-copy equality.
- Synthetic results are regression evidence only. Commercial readiness still requires the mobile/electronic-piano recording matrix in `docs/PITCH_EVAL_PLAN.md`.
