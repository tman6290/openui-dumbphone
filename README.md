# Revive: AI on a dumb phone

AI answers on a phone that has no browser. Built with [OpenUI](https://github.com/thesysdev/openui).

<!-- DEMO VIDEO: replace this comment with the line below once the video is uploaded.
**[Watch the one-minute demo](VIDEO_URL)**
-->

The model answers in **OpenUI Lang**, using OpenUI's standard component library, unmodified. This project is a renderer that draws that answer as **USSD menus**: the `*123#` screens every GSM phone since the 1990s can show. Tabs become numbered options. Forms ask one question per screen. Charts become text bars. Every screen fits 160 characters.

The same response renders in OpenUI's React renderer. The simulator shows both at once.

![A weekend plan on a keypad phone and in a browser](docs/weekend.png)

## Why

A keypad phone cannot run a chat app. USSD works on any GSM handset and needs no data connection. A UI language fits that screen: structure survives 160 characters, paragraphs do not.

## Try it

```bash
git clone https://github.com/tman6290/revive-dumbphone.git && cd revive-dumbphone
npm install
cp .env.example .env        # add a key, or skip this for the offline demo
npm start                   # http://localhost:3000
```

Dial `*384#` on the handset and press SEND. Then pick an option or type a question.

Without a key the server replays two recorded answers (a weekend plan, bill split) so you can see the pipeline run. With a key every answer comes live from the model:

```bash
npx @openuidev/cli@latest generate-api-key   # free OpenUI Cloud key, written to .env
```

Any OpenAI-compatible endpoint also works through `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODEL`.

## How a keypress travels

```
handset ──USSD──> mobile network ──HTTP POST /ussd──> this server
                                                        │
                                   model streams OpenUI Lang (standard library prompt)
                                                        │
                               @openuidev/lang-core runtime: parse, state, actions
                                                        │
                                  compile to screens ─> paginate to 160 GSM-7 chars
                                                        │
handset <──USSD── mobile network <──"CON 1.Saturday 2.Sunday ..."
```

1. **OpenUI does the language work.** `createRendererRuntime` from `@openuidev/lang-core/runtime` parses the stream, holds `$state` and form values, and runs actions (`@ToAssistant`, `@Set`, `@OpenUrl`). It is the same runtime the Vue, Svelte and Angular renderers use. The prompt comes from `openuiLibrary.prompt()` with a short preamble that asks for brevity.
2. **`src/compile.ts`** maps the element tree to screens. Sections that fit on the current screen open in place. Sections that do not fit become numbered options.
3. **`src/layout.ts`** packs screens into pages of 160 GSM-7 characters and adds `0.Back` and `9.More`.
4. **`src/session.ts`** tracks where the caller stands, runs the form wizard and turns button presses into the next model turn.
5. **`src/server.ts`** speaks the Africa's Talking USSD callback format. The simulator calls the same endpoint.

## Component mapping

| OpenUI component | On the keypad |
| --- | --- |
| `Stack`, `Card` | Content in order. A `Card` with a `CardHeader` becomes a section. |
| `Tabs`, `Accordion`, `Carousel`, `Modal` | One numbered option per item. |
| `Steps` | Numbered options that open each step. |
| `TextContent`, `MarkDownRenderer`, `CodeBlock` | Plain text. Markdown is stripped. |
| `Callout`, `TextCallout` | One line. Warnings start with `!`. |
| `Table` | Two columns: `key: value` lines. More: one option per row, columns inside. |
| `BarChart`, `LineChart`, `AreaChart`, `RadarChart` | `Oct ===== 120` bars per series. |
| `PieChart`, `RadialChart`, `SingleStackedBarChart` | Bars with percentages. |
| `Form` | A wizard: one field per screen, then a review screen with the form's buttons. |
| `Input`, `TextArea` | Typed reply. `required`, `min`, `max`, `minLength` and `email` are enforced. `pattern` is ignored: a model-written regular expression could stall the server. |
| `Select`, `RadioGroup`, `Chips`, `OptionCards` | Numbered choices. |
| `CheckBoxGroup`, `SwitchGroup`, multi `Chips` | `[x]` toggles and a Done option. |
| `DatePicker` | `DDMMYYYY`, digits only. Ranges ask twice. |
| `Slider` | A number inside the slider's range. |
| `Button`, `Buttons`, `IconButton` | Numbered options that run the OpenUI action. |
| `ListBlock`, `EntityList`, `TagBlock` | Lines. List items with an action become options. |
| Card blocks (`Snippet`, `Overview`, `Context`, `Composite`, `Visual`) | One line or one section per card. |
| `Image`, `ImageBlock`, `ImageGallery` | `[img: alt text]`. |
| Anything new | Its text, in prop order. |

Text is folded into the GSM 7-bit alphabet first (`src/gsm.ts`). One emoji would switch the whole screen to UCS-2 and halve the budget.

## Streaming over USSD

USSD is request and response, and a carrier gateway drops a call that waits more than a few seconds. On `POST /ussd` the server holds each reply until a full screen has streamed in or `USSD_DEADLINE_MS` (9 seconds) passes. Most answers land inside that window and appear with no extra key press. A slow one, such as an answer that needs a live lookup, gets a holding screen and `9` fetches the answer.

SMS has no such limit, so a real handset on the SMS route gets its answer as one text with nothing to press. The built-in simulator marks its calls with `simulator=1` and asks for a 40 second wait for the same reason: no carrier sits between it and the server.

## Live data with Monid

A keypad phone has no browser, so the answer has to bring today's facts with it. With a `MONID_API_KEY` in `.env`, the model gets three tools backed by [Monid](https://monid.ai), which puts many data APIs behind one key:

| Tool | Does |
| --- | --- |
| `web_search` | Searches the live web for news, prices, scores, opening hours |
| `find_data` | Asks Monid's discovery endpoint for a data source that fits the need, and returns its input schema |
| `run_data` | Calls the source that `find_data` returned |

The server knows no weather or currency API. Ask for the weather in Lisbon and the model finds a forecast source through Monid, calls it, and writes the result as OpenUI Lang. The simulator shows each lookup above the model's reply. The phone shows `Looking it up live.` until the first screen is ready.

![A live weather answer, with the Monid lookups shown above the model's reply](docs/live.png)

`MONID_MAX_USD` (default `0.06`) hides sources that cost more per call, and `run_data` only accepts sources that `find_data` offered. Code: `src/monid.ts`.

## An agent, on a phone with no apps

A keypad phone cannot run anything in the background, so the server keeps the clock and the memory, and a text carries the result (`src/agent.ts`).

| Say | Happens |
| --- | --- |
| `remind me in 20 minutes to take my tablets` | The phone gets a text 20 minutes later |
| `text me the weather every morning at 7` | At 7 the model looks it up and texts a fresh menu, daily for 14 days |
| `remember I live in Lisbon` | Later answers use it, on this call and the next |
| `what have I scheduled` / `cancel item 2` | Lists or cancels |
| `split 99 between me and 2 friends and text them` | The phone asks `Send to 2 people? 1.Send 2.Cancel`. On `1`, each friend gets their share, signed with the sender's number |
| `STOP` | Erases that number's reminders and saved details. No model involved |

The model reaches these through five tools: `schedule`, `list_scheduled`, `cancel_scheduled`, `remember`, `forget_all`. Each one acts for the caller on the line and nobody else: a reminder goes to the number that asked. Scheduling needs a line that can receive a text, so it is offered over SMS and in the simulator, and left out on a carrier USSD call. A scheduled answer lands in the caller's own conversation, so replying with a digit opens that menu item.

Texting other people (`send_texts`, in `src/sms.ts`) reaches numbers on `SMS_ALLOW` and no others, 5 people per answer and `DAILY_TEXTS` (40) a day, so the service cannot be turned on strangers. The model only drafts the texts. Code draws the confirmation screen and sends on the caller's `1`, and it strips links from every draft.

A web page the model reads could carry orders of its own. Once an answer has used a lookup, the model can no longer draft texts, set reminders or save facts in that answer (`src/llm.ts`). The caller asks for the action in a new message.

Set `LOCAL_TZ` (such as `Europe/Lisbon`) so "at 7" means 7 where the callers live. Jobs and memory live in `data/agent.json`. One caller may hold 5 scheduled items, and the server 100 in all.

## On a real network

`POST /ussd` accepts the Africa's Talking callback (`sessionId`, `phoneNumber`, `serviceCode`, `text`) and answers `CON ...`. To put it behind their gateway:

1. Deploy this server somewhere public (a `Dockerfile` is included) or open a tunnel to `localhost:3000`.
2. In the Africa's Talking sandbox, create a USSD channel and set the callback URL to `https://your-host/ussd`.
3. Dial the code in their phone simulator.

A live short code on a carrier needs carrier approval. The code path is identical.

A USSD request names the caller's number in a plain field, so anyone who can reach `/ussd` can claim any number. Memory stays off on this route unless you set `USSD_KEY` and give the gateway the callback `https://your-host/ussd?key=<that value>`.

### A real handset today, over SMS

No short code is needed to try it on a real keypad phone. One screen is 160 characters, which is one SMS.

1. Install [SMS Gateway for Android](https://sms-gate.app) on an Android phone that holds a SIM, and turn on Cloud mode.
2. Put the login from the app's Home tab in `.env` as `SMS_GATE_USER` and `SMS_GATE_PASS`. Add `SMS_GATE_SIGNING_KEY` (in the app: Settings, Webhooks, Signing Key) and `SMS_ALLOW` with the numbers that may text in.
3. Make the server reachable: deploy it, or open a tunnel to `localhost:3000` with `cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000`. Both mark each visitor's request as forwarded, which is how `PUBLIC_PATHS` tells a visitor from this machine. A plain SSH tunnel adds no such mark, so every visitor would count as local: do not use one. Then register the webhook once:

```bash
curl -u "$SMS_GATE_USER:$SMS_GATE_PASS" -H "Content-Type: application/json" \
  -d '{"url":"https://your-host/sms","event":"sms:received"}' \
  https://api.sms-gate.app/3rdparty/v1/webhooks
```

4. Text `hi` from any phone to the Android's number. The menu comes back as a text. Reply with a digit, or type a question.

The server keeps SMS off until both `SMS_GATE_SIGNING_KEY` and `SMS_ALLOW` are set. Without the key, anyone who finds the URL could make the Android text any number. `SMS_OPEN=1` answers any sender, for a public demo. Set `PUBLIC_PATHS=/sms` so the tunnel reaches the webhook and nothing else. Keep the Android's own number off `SMS_ALLOW` and put it in `SMS_SELF`, so the service can never text itself in a loop. Senders that are short codes or names get no answer. Code: `src/sms.ts`.

## Limits

The server holds paid keys, so it rations them (`src/limits.ts`):

| Setting | Default | Does |
| --- | --- | --- |
| `RATE_QUESTIONS` per `RATE_WINDOW_MS` | 10 per 10 minutes | Questions one IP address or phone number may ask |
| `DAILY_QUESTIONS` | 300 | Model answers per day, all callers |
| `DAILY_LOOKUPS` | 100 | Paid Monid lookups per day |
| `DAILY_TEXTS` | 40 | Texts sent to other people per day |
| `SMS_HOURLY_PER_NUMBER` | 30 | Texts of any kind to one number per hour |
| `SMS_DAILY_TOTAL` | 300 | Texts of any kind per day |
| `PUBLIC_PATHS` | all | Paths a request through a proxy or tunnel may reach |
| `HOST` | `127.0.0.1` | Address the server listens on. `0.0.0.0` for a public deploy |
| `SIMULATOR_OPEN` | off | `1` gives remote browsers the simulator's side panel and inbox |

One answer may use 4 lookups at most, 2 per round. The server holds 500 calls at once, cuts typed input at 160 characters and sends the model the last 6 turns. A model stream that stalls for 60 seconds is retried once, then the caller gets a screen with `Try again`. Requests from the machine the server runs on skip the per-caller limit. A request that names another website as its origin is refused.

## What the service keeps, and where it goes

- `data/agent.json` holds phone numbers, reminder text and the facts callers asked it to remember. The file is readable by its owner alone. Facts go 30 days after their last change, a finished reminder goes at once, and `STOP` erases a number's entries. Delete `data/` when a demo ends.
- Each question travels to the model provider (OpenUI Cloud, and Google Gemini when the backup key is set) together with that caller's saved facts and any friend's number they typed. Free model tiers may keep prompts.
- Lookups go to Monid. Texts and phone numbers pass through the sms-gate.app cloud and the Android's carrier.
- Logs hold errors, tool names, and one line per text in or out: the last two digits of the number and the first 40 to 60 characters of the text. Turn them off or clear them after a public demo.

Use made-up names and numbers in a public demo.

## Keys

| Key | Does |
| --- | --- |
| `1` to `8` | Pick an option |
| `9` | More |
| `0` | Back |
| `00` | Home |
| `#` | Skip an optional field |
| any other text | Ask the model a new question |

## Tests

```bash
npm test
```

The suite crawls every reachable screen of a response that uses the whole standard library and checks each one stays inside 160 GSM-7 characters. It also walks a seven-field form with every input type and checks the values the model receives.

## Built with

[OpenUI](https://github.com/thesysdev/openui) (`@openuidev/lang-core`, `@openuidev/react-lang`, `@openuidev/react-ui`), [Monid](https://monid.ai) for live data, Node 22, TypeScript. The LCD font is VT323 (SIL Open Font License).

MIT licence.
