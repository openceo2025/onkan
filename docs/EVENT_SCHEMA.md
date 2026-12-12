# Gameplay Event Schema

## Event Types
- `session_start`
- `hit`
- `miss`
- `session_end`
- `drop` (future: app background/abort)

## Common Fields
- `session_id` (string)
- `song_id` (string)
- `time_ms` (number; from play start)
- `created_at` (ISO timestamp; server-side)

## Hit Event

```json
{
  "event_type": "hit",
  "time_ms": 1610,
  "note_id": "n0001",
  "expected_pitch": "C4",
  "detected_pitch": "C4",
  "timing_error_ms": 10,
  "pitch_error_cents": 7,
  "judgement": "perfect"
}
```

## Miss Event

```json
{
  "event_type": "miss",
  "time_ms": 1900,
  "note_id": "n0002",
  "expected_pitch": "D4",
  "detected_pitch": null,
  "timing_error_ms": 205,
  "pitch_error_cents": 0,
  "judgement": "miss"
}
```

## Session End Summary
- Stored via `/sessions/{session_id}/result`.
- Includes score, combo, counts, accuracy, clear status.
