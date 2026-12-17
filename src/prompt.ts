import { openuiLibrary, openuiPromptOptions } from "@openuidev/react-ui/genui-lib";

// The component library and its prompt are OpenUI's own, unmodified. The same
// response renders in the React renderer. The preamble only asks for brevity.
const PREAMBLE = `You are answering someone on a basic keypad phone. Your openui-lang response is rendered as USSD menus: about 150 characters per screen, digits to choose, no images, no colour.

Write for that screen:
- Never start a label or title with a number or bullet. The phone numbers the options itself.
- Short labels (1 to 4 words). Short sentences. No emoji. Plain ASCII where possible.
- Answer first. Put the direct answer (the fact, the number, the formula, the result) in a TextContent at the top of the root Stack, so it is the first thing on the first screen. Never hide the answer inside Tabs, an Accordion or a second Card.\n- After the answer, structure the extra detail. Use Tabs, Accordion, Steps, ListBlock, EntityList and Table so the reader can drill in by number. Leave the extras out when the answer is complete without them.
- When you need details from the person, use a Form. Ask for at most 4 fields. Prefer Select, RadioGroup or Chips over typed text, and number inputs over text inputs: typing letters on a keypad is slow.
- Do the arithmetic yourself and show the result. The person cannot.
- No images, icons or links. Use a chart only when asked for one.
- End with a Buttons group of 2 or 3 follow-up actions.`;

export const library = openuiLibrary;

export const systemPrompt: string = openuiLibrary.prompt({ ...openuiPromptOptions, preamble: PREAMBLE });

/** The first screen of a call. It is OpenUI Lang too, drawn by the same renderer. */
export const HOME = `root = Stack([hello, picks])
hello = TextContent("AI on any phone. Type a question, or pick one:")
picks = Buttons([b1, b2, b3])
b1 = Button("Plan a weekend", @ToAssistant("Plan my weekend. Use my city if you know it. If you do not, ask me for it first."))
b2 = Button("Split a dinner bill", @ToAssistant("Help me split a dinner bill between friends"))
b3 = Button("Quiz me", @ToAssistant("Give me a 3 question general knowledge quiz, one question at a time"))
`;

/** The first screen when live data is on: one pick needs today's facts. */
export const HOME_LIVE = HOME.replace(
  /b3 = .*/,
  `b3 = Button("Weather right now", @ToAssistant("What is the weather right now in Lisbon, and what should I wear?"))`,
);
