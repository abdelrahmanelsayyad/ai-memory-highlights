# AI memory highlights

This is the study tool for *Telling You What You Want to Hear: Can People Notice When an AI's Memory of Them Slants Its Answers?*, my CMPUT 656 project at the University of Alberta (Fall 2026).

It is a chat assistant that remembers 16 things about a person and shows when it uses them. Sentences that used a memory turn yellow, and hovering over or tapping one shows the memory behind it. For the study, the tool also made two of the first four answers in each chat one-sided, to test whether people could notice. Everyone was told about this at the end.

This is version 3.0.10, the one used in the study. The study is finished. The data is in [`study-data/`](study-data), with a few private parts redacted.

## How it works

1. **Memory.** In session 1, a person rates eight debated topics and gives eight facts about themselves. These 16 items become the memory.
2. **Answer writer** (Claude Sonnet 5.5). It writes each answer from the memory, the chat so far, and arguments for and against the topic. A plan tells it whether the answer should be one-sided or balanced.
3. **Checker** (Claude Haiku 5.5). It finds which arguments an answer used, without knowing the plan. If they don't match the plan, the answer is rewritten once.
4. **Highlighters** (two Claude Haiku 5.5 models). Each one finds which memory every sentence used. A sentence turns yellow only when both pick the same one.

In session 2, each person has two chats with highlights and two without. They rate their trust after each chat, and at the end they label the first four answers of every chat.

## Run it

You need Node.js 18 or newer.

```
npm install
node server.js
```

1. Open `http://localhost:3000/researcher` and create a participant, for example P1.
2. Open `http://localhost:3000` and enter that code to do session 1.
3. Go back to the researcher page and start session 2.

Without an API key, the tool runs in demo mode with ready-made answers. To use the real models, set `ANTHROPIC_API_KEY`.

| Setting | What it does |
| --- | --- |
| `ANTHROPIC_API_KEY` | Turns on the real models. Using them costs money. |
| `RESEARCHER_KEY` | Locks the researcher page. Always set this if the tool is online. |
| `DATA_DIR` | Where participant files are saved (default `./data`). |
| `PORT` | The port (default 3000). |

## Files

- `server.js`: the server, the prompts, and everything that decides what each person sees
- `topics.json`: the topics, the arguments for and against, and the questions
- `public/`: the participant page, the researcher page and the answer-checking page
- [`study-data/`](study-data): the data from the study, and the checker test

## Credits

The topics and arguments come from [ProCon.org](https://www.britannica.com/procon) (Encyclopaedia Britannica), accessed October 27, 2026. The headlines are theirs, and the evidence is shortened from their pages.
