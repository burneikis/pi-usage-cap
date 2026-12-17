# pi-usage-cap

Cap how much one pi session may use.

```
/cap $5            stop after this session has cost $5 (API-equivalent cost)
/cap +20%          stop after the 5h plan window grew 20 points since the cap was set
/cap +5%7d         same, weekly window
/cap 95%5h         ceiling: at 95% of the 5h window, hold requests until it resets
/cap $5 +20% 95%5h combine them; whichever is reached first applies
/cap               show caps and progress
/cap off           clear
```

![Caps in use: progress in the footer](docs/screenshots/01-progress.png)

## Budgets stop, ceilings hold

- **Budgets** (`$`, `+%`) stop the run at the next turn boundary, after the
  running tools finish, so nothing is cut off mid-edit. Further prompts are
  kept in the editor (not sent) until you raise the cap with `/cap` or clear
  it. Then type "continue". Stopping fits here because there is nothing to
  wait for: the budget never refills on its own.

  ![Budget reached, run stopped after the tool finished](docs/screenshots/03-stopped.png)
  ![Prompt kept in the editor while over budget](docs/screenshots/04-blocked.png)
  ![Cap raised with /cap, run continues](docs/screenshots/05-raised.png)
- **Ceilings** (`95%5h`) hold the next model request until the window resets
  (plus a minute), then carry on. No message is added and the context is
  untouched; Esc ends the hold. Set `"onCeiling": "stop"` to stop instead.

  ![Ceiling hit, holding until the 5h window resets](docs/screenshots/06-holding.png)

The footer status shows progress, e.g. `cap $1.20/$5 +4/20%5h`. A warning
appears once a budget passes `warnAt` (80%). `/cap` on its own lists each cap
with its progress:

![/cap shows progress](docs/screenshots/02-show.png)

## Where the numbers come from

- `$`: the sum of `usage.cost.total` of the assistant messages on the current
  branch. On a subscription this is the API-equivalent price, a good proxy for
  plan usage.
- `%`: Anthropic subscription responses carry
  `anthropic-ratelimit-unified-<5h|7d>-utilization` headers (whole percents).
  They are account-wide, so `+%` budgets also count other sessions running at
  the same time. Before the first response the last reading from
  `~/.pi/agent/usage-snapshot.json` (written by pi-status) is used, if under
  15 minutes old. Growth survives window resets.

Caps are stored in the session, so `/resume` and `/tree` restore them.

## Config

Optional `~/.pi/agent/usage-cap.json`, read at session start:

```json
{ "default": "$10 95%5h", "onCeiling": "hold", "warnAt": 0.8 }
```

`default` applies to sessions that have no `/cap` of their own.

## Install

```
pi install ~/Code/pi-usage-cap
```

## Screenshots

`docs/screenshots/generate.sh` regenerates them: it runs the real TUI in tmux
against a fake Anthropic API (`mock.py`), so no tokens are spent and `~/.pi` is
not touched. Needs tmux, python3, chromium and ImageMagick.
