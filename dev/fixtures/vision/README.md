# Vision fixtures — operator-gathered, NOT committed

This directory holds the face-match benchmark sample for
`dev/vision-benchmark.mjs`. Like `test/benchmark/` for the OCR
benchmark, it is gathered by the operator and never committed —
photos of real people are biometric-adjacent and do not belong in
git.

## Gathering the set

1. Recruit **2–3 consenting volunteers** (tenants or staff who have
   given consent — the same consent basis the enrollment flow records).
2. Capture **20–30 photos total**: several per volunteer across
   lighting and angle variation, phone camera, entrance-like framing.
3. Name files `volunteer-01.jpg` … and write `fixtures.json`:

```json
[
  { "file": "volunteer-01.jpg", "face": "arjun" },
  { "file": "volunteer-02.jpg", "face": "arjun" },
  { "file": "volunteer-11.jpg", "face": "priya" }
]
```

`face` is the enrolled identity label — it must be consistent across
each volunteer's photos.

## Running

```bash
node dev/vision-benchmark.mjs
```

- **exit 0** — accuracy ≥ 90%; face-matched suggestions may be trusted
  (still review-gated in the UI).
- **exit 1** — accuracy below target; do not loosen the review gate.
- **exit 2** — fixtures absent/invalid: the documented-gap state. CI
  runs here and stays green; manual marks carry attendance.

## Privacy

Fixtures stay on the operator's machine. Delete them when the
benchmark campaign ends; never copy them into the repo, a backup, or
the app database.
