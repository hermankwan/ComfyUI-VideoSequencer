# VideoSeq Timer — User Guide

![VideoSeq Timer](../assets/vidseq_timer_ui.png)

## What it does

Batch clock and progress: `[x / N]` segments done, elapsed
time, and estimated time remaining. LED-style display with
`ETA | COMPUTE | TOTAL` tabs and selectable LED colour.

## Inputs and outputs

| Port | Meaning |
|---|---|
| `total_counts` (in) | Segment total. Wire Queuer `MAX_TOTAL`, Loader `TOTAL`, any count, or set by hand |
| `passthrough` (in, optional) | Anything; passed through unchanged |
| `PASSTHROUGH` (out) | The passthrough value, so the Timer can sit mid-chain |

Passthrough never affects member detection or snapshots.

## The three clocks

| Mode | Counts |
|---|---|
| `COMPUTE` | Real execution time only |
| `TOTAL` | Wall clock, including queueing and `delay_sec` cooling |
| `ETA` | Estimated remaining time. `--:--:--` until the first segment finishes |

ETA blends the cumulative per-segment average with the latest
segment cost. On checkpoint resume it seeds from history.

## Member vs generic

| | Member (wired from Queuer `MAX_TOTAL`) | Generic (anything else) |
|---|---|---|
| Counting | Follows the Queuer batch, resume included | Counts prompts containing itself |
| Pause / reset clicks | Disabled, so checkpoints stay trustworthy | Enabled (below) |
| Snapshot | Denominator follows the Queuer | Not stored |

Generic counting:

- Unwired, `total_counts` = 0: starts `[0/0]`; a direct run
  jumps the value to `1` and keeps it, counting `[1/1]`.
- Manual `N > 0`: counts `[0/N]` → `[N/N]`, then a new round.
  Your value is kept as set.
- Wired to Loader `TOTAL` directly: follows the Loader count.
- Wired to any third-party count: counts per prompt `[x/N]`;
  the wired value never rewrites your manual value, which
  returns on disconnect.

## Clicks (generic mode)

| Action | Result |
|---|---|
| Click tabs / colour swatches | Switch clock / LED colour |
| Single-click clock in `COMPUTE` | Pause / resume COMPUTE. TOTAL keeps running; counting is unaffected |
| Double-click clock | Reset all three clocks. While running, `[x / N]` keeps advancing; when stopped, clocks and count clear together |

Counting is decoupled from the clocks: pausing or resetting
clocks never changes `[x / N]`.

## Notes

- Status line colour: grey idle, blue running, green completed,
  yellow interrupted, red error.
- Multiple Timers keep independent state.
- Works in any workflow, with or without a Queuer.
