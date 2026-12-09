# Example: BrewBox

`brewbox/` is a small, made-up TypeScript service: a coffee subscription shop whose
payment webhook places orders. `brewbox/.base/` holds the files as they were before
the change, so the tour can show diffs.

`make-demo-tour.py` writes a review tour of a synthetic pull request ("PR #42 ·
Idempotent payment webhook") with diagrams, diffs, a note and a line comment, and
opens it in VS Code. It is also a complete example of the tour format.

```bash
python3 examples/make-demo-tour.py            # write and open
python3 examples/make-demo-tour.py --no-open  # only write it
```
