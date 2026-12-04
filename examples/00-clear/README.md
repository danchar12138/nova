# 00-clear

The smallest nova project: a window (or an offscreen target with `headless=1`) cleared to the colour in
`nova.json` -> `debug.clearColor` (0.2, 0.4, 0.8 -> bytes 51, 102, 204). It exists to prove the P1 pipeline
(adapter selection, device, swap chain, screenshot, log, clean exit).

```
python tools/nova.py run examples/00-clear autoshot=10
```
