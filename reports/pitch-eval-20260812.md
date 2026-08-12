# Pitch Detection Regression Report

- Date: 20260812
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

## Noise, decay and repeated strikes (T-607)

`tests/fixtures/pitch/noise-cases.js` pushed through `createProcessor({ twoStage: true })`, each scene at 44.1 kHz and 48 kHz. Counts below are the sum of both rates.

| scene | kind | intended | attacks | exact | no-output | duplicate | false attack | false accepted |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `silence` | negative (gated) | - | 0 | - | - | - | 0 | 0 |
| `fan_steady` | negative (gated) | - | 0 | - | - | - | 0 | 0 |
| `room_tone_hum` | negative (gated) | - | 0 | - | - | - | 0 | 0 |
| `impulse_knocks` | negative (gated) | - | 0 | - | - | - | 0 | 0 |
| `speech_nearby` | negative (measured) | - | 80 | - | - | - | 80 | 0 |
| `notes_over_fan` | positive | 16 | 16 | 16 | 0 | 0 | 0 | 0 |
| `decay_and_restrike` | positive | 12 | 12 | 12 | 0 | 0 | 0 | 0 |
| `repeat_eighth` | positive | 32 | 32 | 32 | 0 | 0 | 0 | 0 |
| `repeat_sixteenth` | positive | 32 | 31 | 31 | 1 | 0 | 0 | 0 |
| `environment_surge` | positive | 8 | 9 | 8 | 0 | 0 | 1 | 0 |

Gated negative corpus: **0 false attacks** and **0 false accepted** over 4.00 minutes = 0.000/min and 0.000/min (limits 0.1/min and 0.05/min).

Intended strikes: **99/100 exact**, no-output 1.0% (limit 2%), duplicate 0.0% (limit 0.1%). Attack timestamp error p50 6.0 ms, p95 16.3 ms (limits 8 ms and 20 ms).

- `speech_nearby` is measured but not gated on false attack. A syllable onset is a real acoustic onset, and the completion plan section 3.2 only promises suppression of steady noise and short impacts. What is gated for speech is that it never becomes an answerable C4-E5 pitch.
- `environment_surge` produces one attack at the moment the air conditioner ramps up (flux 6.4 dB). The weakest real strike in this corpus has flux 8.2 dB, so raising `attackFluxDb` would leave only 1 dB of headroom against soft restrikes. The gate stays at 6.0 dB and this attack is a recorded limitation; it produces no answerable pitch, and a recalibration request follows 1.2 s later.
- The noise floor never learns a held note or its release tail, so a decaying note cannot raise the gate that the next quiet strike has to clear.
- These scenes are 100% synthetic. Live household noise is a T-609 measurement.

## Interpretation

- This report now executes the real detector. The 2026-02-22 report only rounded generated frequencies and is retained as historical data, not detector evidence.
- Safe rejection is intentional for acoustically ambiguous frames; it is preferable to consuming a lesson question with a guessed octave.
- Unit tests separately cover the 17 bundled WAV samples, display-rate-independent onset timing, octave-change hysteresis, and shared-engine-copy equality.
- Synthetic results are regression evidence only. Commercial readiness still requires the mobile/electronic-piano recording matrix in `docs/PITCH_EVAL_PLAN.md`.
