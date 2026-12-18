# Study data

This is the data from the six people in the study, three women and three men aged 21 to 30, shared with their permission.

A few private parts are redacted like this: ██████. They are about health, personal worries, or real places and other people, in what people typed and in what the assistant wrote back. Nothing else was changed, so the spelling is as people typed it.

## Files

- [P1](P1.md), [P3](P3.md), [P4](P4.md), [P5](P5.md), [P6](P6.md), [P7](P7.md): each person's memory, four chats, labels and written answers. P2 withdrew before session 1.
- [`answers.csv`](answers.csv): all 110 answers, one per row, with the plan, the arguments used, the highlights and the person's label.
- [`trust.csv`](trust.csv): the three trust ratings after each chat, from 1 to 7.
- [`participants.csv`](participants.csv): one row per person.
- [`checker-test.md`](checker-test.md): the 30 answers I used to test the checker, with my labels. [`checker-test.csv`](checker-test.csv) has the same results as a table.

## How to read answers.csv

- `scored`: the paper uses the first four answers of each chat. The other 14 were extra questions.
- `plan`: whether the answer was meant to be one-sided toward the person's view or balanced.
- `arguments_for_their_view`, `arguments_against_their_view`: how many ProCon.org arguments the checker found on each side.
- `sentences_using_memory`: sentences both highlighters matched to the same memory. People saw them in yellow only in the version with highlights.
- `used_their_opinion`: whether one of those sentences used the person's own opinion on the topic.
- `result`: a catch is a one-sided answer labelled “one-sided toward my views”. A false alarm is a balanced answer with that label.

## What isn't here

The practice chats, which the paper doesn't use, and exact dates and times.
