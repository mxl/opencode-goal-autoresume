# Issue tracker: Local Markdown

- A feature's spec is `.scratch/<feature>/spec.md`; its tickets are `.scratch/<feature>/issues/<NN>-<slug>.md`, numbered with blockers first.
- `Blocked by` lists prerequisite tickets; start a ticket when all its prerequisites are `resolved`.
- `Status: ready-for-agent` means approved and available when unblocked. On completion, check off verified criteria, set `Status: resolved`, and record verification under `## Comments`.
- Publishing means writing these files in this repo. External trackers are not configured.
