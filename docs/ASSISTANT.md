# In-app assistant: choosing the model

The assistant (sparkle button in the header) only shows when a model provider is
configured **and** AI features are on in Settings → Business.

## Default: Claude Sonnet 5.5

Set one variable in Vercel (Project → Settings → Environment Variables):

| Name | Value |
| --- | --- |
| `ANTHROPIC_API_KEY` | your key from console.anthropic.com |

Optional: `ANTHROPIC_MODEL` = `claude-haiku-5-5` for Claude Haiku (cheaper,
quicker, a little less careful). Leave it unset for Sonnet. Make sure
`ASSISTANT_PROVIDER` is deleted (or set to `anthropic`), or the free service is
used instead.

Runs at low effort with prompt caching. For three people asking a handful of
questions a day, expect well under a few dollars a month. Every turn is logged
to the audit log as `assistant.turn` with its token counts.

## Free option: any OpenAI-compatible service

Add these four and redeploy. The Anthropic key can stay; it is ignored while
this is set.

| Name | Groq (recommended free) |
| --- | --- |
| `ASSISTANT_PROVIDER` | `openai-compatible` |
| `ASSISTANT_BASE_URL` | `https://api.groq.com/openai/v1` |
| `ASSISTANT_API_KEY` | key from console.groq.com → API Keys |
| `ASSISTANT_MODEL` | `openai/gpt-oss-120b` (check console.groq.com → Models if it is ever retired) |

Groq's free plan has per-minute and per-day request limits that are far above
what three people will use. When a limit is hit the assistant says so and you
try again a minute later.

Other services that speak the same API work the same way (OpenRouter, a
self-hosted model). Google Gemini's free tier also works
(`https://generativelanguage.googleapis.com/v1beta/openai/`, model
`gemini-2.5-flash`), but on the free tier Google may use what you send to
improve its products, so business numbers would leave your control. Prefer Groq
or the paid Claude option for that reason.

## What changes with a free model

- Answers are less careful, and it is more likely to pick the wrong tool or a
  wrong date.
- Nothing changes in safety: every write (invoice, sales day, staff member,
  login, delete) still comes back as a card and only happens when you tap
  Confirm, with your own permissions re-checked.

To go back to Claude, delete `ASSISTANT_PROVIDER` (or set it to `anthropic`).
