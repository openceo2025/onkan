# Pitch Evaluation Report (Synthetic Baseline)

- Date: 2026-02-22
- Method: seeded synthetic frequency/amplitude sampling
- Coverage: C4-E5 (17 notes), 300 samples per note per condition

## Results

| condition | precision | recall | avg_latency_ms | samples |
|---|---:|---:|---:|---:|
| quiet_room | 100.0% | 100.0% | 77.9 | 5100 |
| fan_noise | 100.0% | 99.6% | 92.2 | 5100 |
| conversation_noise | 97.6% | 91.0% | 108.0 | 5100 |

## Notes
- This is a synthetic baseline for regression tracking.
- Real-device validation is still required before production launch.
- Use this file as initial artifact for task T-301.