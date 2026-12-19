# Pitch Detection Regression Report

- Date: 20260811
- Detector under test: `OnkanPitchEngine.__test.analyzePitchFrame` (actual MPM + spectral candidate code)
- Sample rates: 44.1 kHz and 48 kHz
- Coverage: C4-E5, 4 takes per note/rate/condition

| condition | exact recall | safe rejection | octave error | other error | frames |
|---|---:|---:|---:|---:|---:|
| clean_harmonic | 100.0% | 0.0% | 0.0% | 0.0% | 136 |
| dominant_second_harmonic | 100.0% | 0.0% | 0.0% | 0.0% | 136 |
| quiet_distant_input | 100.0% | 0.0% | 0.0% | 0.0% | 136 |
| nearly_missing_fundamental | 100.0% | 0.0% | 0.0% | 0.0% | 136 |

Out-of-range octave fold check: **0/40** C3-E3/C6-E6 probes were incorrectly folded into the accepted C4-E5 lesson range.

## Two-stage detection (T-605)

Ascending C4-E5 sweep pushed through `OnkanPitchEngine.createProcessor({ twoStage: true })`. Decision deadline: 250 ms after the attack.

| sample rate | attacks | orphaned attacks | max attack error | max terminal latency | over deadline | terminal note correct |
|---|---:|---:|---:|---:|---:|---:|
| 44100 Hz | 17 / 17 | 0 | 3.2 ms | 92.9 ms | 0 | 17 / 17 |
| 48000 Hz | 17 / 17 | 0 | 2.7 ms | 85.3 ms | 0 | 17 / 17 |

- Orphaned attacks must stay 0: every attack has to produce exactly one terminal pitch.
- Attack error is measured against the synthetic keystroke position, so it excludes microphone and OS latency. Live visible latency is a T-609 measurement.

## Octave corpus by timbre (T-606)

`tests/fixtures/pitch/octave-cases.js` pushed through `createProcessor({ twoStage: true })`, 17 semitones x 2 sample rates per timbre.

| timbre | exact recall | accepted accuracy | coverage | octave error | other error |
|---|---:|---:|---:|---:|---:|
| `acoustic_piano` (control) | 100.0% | 100.0% | 100.0% | 0 | 0 |
| `strings_weak_f0` (control) | 100.0% | 100.0% | 100.0% | 0 | 0 |
| `organ_8ft_4ft_balanced` (control) | 100.0% | 100.0% | 100.0% | 0 | 0 |
| `organ_4ft_dominant` | 97.1% | 100.0% | 97.1% | 0 | 0 |
| `epiano_weak_f0` | 100.0% | 100.0% | 100.0% | 0 | 0 |
| `epiano_weak_f0_mic_rolloff` | 100.0% | 100.0% | 100.0% | 0 | 0 |

Train (even MIDI) exact recall: **100.0%**. Holdout (odd MIDI) exact recall: **99.0%**. Coefficients were selected on train only; holdout decided acceptance.

- Octave error must stay 0 for every timbre, control and non-control alike.
- The three non-control timbres are the ones that reproduced the reported one-octave-high failure before T-606.
- This corpus is 100% synthetic. Passing it is regression evidence, not proof on a real electronic piano; that is T-609.

## Interpretation

- This report now executes the real detector. The 2026-02-22 report only rounded generated frequencies and is retained as historical data, not detector evidence.
- Safe rejection is intentional for acoustically ambiguous frames; it is preferable to consuming a lesson question with a guessed octave.
- Unit tests separately cover the 17 bundled WAV samples, display-rate-independent onset timing, octave-change hysteresis, and shared-engine-copy equality.
- Synthetic results are regression evidence only. Commercial readiness still requires the mobile/electronic-piano recording matrix in `docs/PITCH_EVAL_PLAN.md`.
