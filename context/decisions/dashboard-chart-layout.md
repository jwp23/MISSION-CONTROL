# Dashboard Charts Are Stacked Full Width, One Band per Model

**Date:** 2026-12-30
**Status:** Accepted

## Decision

The sessions table folds away and starts folded. Usage Over Time, Model Split
and Monthly Spend each take a full-width row and share the free height. Model
Split draws one band per model, each in its own color, with no Other band. Its
legend is one line naming up to six models with the highest average daily
share, plus a `+N` list of every model.

## Rationale

- The three charts shared one short row, so each was narrow and flat, while the
  rarely used sessions table took the height.
- Bands were picked by total tokens over the window, so a few heavy past days
  pushed recent models into a grey Other band. Average daily share ranks the
  models in regular use first.
- The legend limit, not banding, protects the plot height: a new model adds a
  band but no legend line.
- Charts are drawn 1:1 at their rendered size. Scaling a fixed 500x100 box
  into a wide row would stretch the text or leave most of the row empty.
- Rejected: keep the top six plus Other, ranked by average daily share. In a
  simulation, grey over the last 30 days fell from 100% to 15%, not to zero.
- Rejected: Model Split alone on a row with the other two sharing one. It makes
  a shorter panel, which only matters if the sessions table must stay visible.
