# gateway/decisions

## Purpose

The Decision Center ([design](../../../../../docs/decision-center.md)): one Gateway-owned queue of
self-sufficient decisions that agents post and keep working, that the maintainer answers on his
iPhone, and whose answers wake whoever waits.

## Owns

- `decision-store.ts`: the only authority for decision state, at `state/decisions/` (one
  `<id>.json` envelope per item with the store revision and a content digest, written with
  `durableAtomicWriteJson` under one `AsyncMutex`; face images re-encoded to PNG by `sips` into
  `state/decisions/evidence/<id>/`). Every transition asks the proven block `home/decisions`
  (`packages/core`); a refusal writes nothing. Start removes staged `.tmp` files and closes the
  replaced item of a supersede whose second write a crash cut off, so one item stays open.
  Expiry runs on a timer to the next `expiresAt`. Closed, delivered items beyond the newest
  10,000 records are pruned with their evidence, never a record the same write produced (so the
  store revision survives a restart). A multi-record write (supersede) is all or nothing: a failed
  later write restores the earlier files before anything is published in memory. Orphan evidence
  folders are removed at start.
- `decision-admission.ts`: post admission: kinds `choice` and `action` only, the card-face
  budget (characters, refused with the field and its limit), 2–4 options with a recommended one,
  face evidence (2 images or 1 excerpt of 4 × 60), up to 12 sources, `log` and image paths under
  the poster's working directory or the internal workspace `files/`, expiry within 14 days and
  64 KiB per record.

Bounds: 200 open queue items (block law K1); tap and rule items mirror native cards, are opened
only by the change broker and are not counted.

## Verify

```bash
scripts/tron test gateway src/modules/decisions/decision-store.integration.test.ts
```

Two answers racing on one revision: one wins and the other is refused; a retried command id
replays its receipt. A crash with an answer staged restores the committed record; a crash between
a supersede's two writes leaves exactly one open item; a supersede whose second write fails leaves the
old item the only open one; a write whose publication is uncertain (directory sync fails after the rename)
stops the store until restart, so a retry cannot post the item twice.
