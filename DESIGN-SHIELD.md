# Personal-data filter before the Claude triage (design)

Written 9 Nov 2026. Phase 1 (local only) was built the same night: section 0 says what exists and where the code
differs from this design. Nothing is deployed, `server/workflows/` is unchanged and no public page has changed. The
design plans how the lead intake runs the insurer demo's personal-data filter
(`insurer-assistant-demo/assistant/sensitive.py`) on the message text before the Claude node, so Claude reads
stand-ins such as `[jméno A]` and never the details themselves.

**Recommendation:** a small Python service built from a vendored, hash-checked copy of the insurer filter. It listens
on 127.0.0.1 locally. On the server it runs as a Docker service on an internal network with no published port. n8n
calls it with two HTTP Request nodes: one hides the details before Claude, one restores them in Claude's answer. If
anything about it fails, the lead goes to the rules and nothing goes to Claude. Effort: about 12 agent hours (range 9
to 15). Billed: one eval run, about $0.01.

## 0. Built: phase 1, local only (9 Nov 2026)

Built with the nine default decisions of section 9 and the review's fixes (section 11), by agent workflows with an
independent review after each part. Where the code differs from sections 1 to 10, the code and this section win.
`PUBLIC_SETTINGS.shield` is false: the public build has no filter nodes and keeps its prompt version (`891b0e1c…`).
Its workflow version still moves with every filter sync, because the build manifest covers `server/shield/`.
`server/workflows/` is the build of the current sources; the server runs what the last full deploy sent.

| Part | Files |
|---|---|
| Vendored filter: 9 files, LF, their hash in `SOURCE.json` as `filter` (`7a1f0f5c…` since the sync of 3 Dec 2026, insurer commit `9293126`; `5356bad0…` after the sync of 11 Nov, round six; `d77ddc75…` after the fourth blind set; `0eb26c94…` before). Since the sync of 3 Dec `git.commit` names the insurer commit; before it that repo had no commits and the file hashes were the only record. | `server/shield/vendor/assistant/`, `server/shield/SOURCE.json`, `scripts/sync-shield.js` (`--check` only compares; `npm test` warns on drift, `deploy.sh` stops) |
| Service API v1: `POST /v1/hide`, `POST /v1/restore`, `GET /v1/health`. Threaded, 5 s per request; the filter runs in a worker process that is killed after 2 s (503 `timeout`) and re-checks the vendor hash before every start; answers are ASCII JSON. The hide adds four rules around the vendored filter (IDs filed as phones, Czech name forms, missed health phrases, an address past its postcode; see "Closed on 9 Nov" below). | `server/shield/server.py`, `server/shield/tests/test_server.py` (53 tests) |
| Filter-down alert (9 Nov evening): when a stored lead's receipt has the reason `filter_down`, `Filtr selhal?` → `Upozornění (filtr)` → `Ulož upozornění (filtr)` put one `chyba` row into `odchozi_posta` (receipt number and time, the failure code, what to check; no lead value), below every other branch of `Zapiš účtenku`, so it runs last. Local route only, like the Sheets and Salesforce alerts; the google route's team e-mail carries the flag. The 07:30 report reads `uctenky` too (`Načti účtenky`) and counts the `filter_down` receipts of its window in the subject and the text. | `src/logic/shield.js` (`shieldAlert`), `src/nodes/shield-alert.js`, `src/logic/report.js` (`morningReport(rows, now, receipts)`), `src/nodes/report.js`, `scripts/build.js` (stage `Popis (filtr selhal)`), `test/e2e.js --shield-down` (a form lead with the filter down) |
| Starting it | `npm run shield` (`scripts/shield.js`, 127.0.0.1:8077); `npm start` starts it next to n8n and reuses one already on 8077 (`scripts/start.js`); `node scripts/shield-probe.js` (free: the filter changes 6 of the 51 test messages) |
| Receipt reason `filter_down` (path `rules`, model and prompt `""`) | `src/logic/receipts.js` (`UNSENT_REASONS`), `receipt.js`, `server/www/overeni-core.js`, `server/www/overeni.js`, `server/overeni/demo-seal.py`, DESIGN-RECEIPTS.md 4.2, 4.3 and 5 |
| Filter nodes, retry fix, prompt paragraph (prompt version `afdbb735…` in filter builds), new flags, settings `shield` and `shieldUrl`, `versions.filter`, the build flags `--claude-stub`, `--shield-down`, `--shield-local`, `load.js --from` | `src/logic/shield.js`, `claude.js`, `pipeline.js`, `emails.js`, `src/nodes/shield-hidden.js`, `shield-restored.js`, `ai-prepare.js`, `ai-evaluate.js`, `finish.js`, `test-result.js`, `scripts/build.js`, `scripts/load.js` |
| Gate in `npm run validate` | `scripts/shield-gate.js`, `scripts/validate.js` |
| Unit tests | `test/unit/shield.test.js` (against the real `server.py` on a free port), `shield-gate.test.js`, `shield-vendor.test.js`, `sandbox.test.js` (the built Code nodes in n8n's runner sandbox), `claude.test.js`, `build.test.js`, `receipts.test.js`, `public.test.js`, `claude-stub.test.js`, `eval.test.js` |
| Fake Claude and the e2e of 4.10: the stub answers 429 once, then refuses the beta once, so the retry and the step-down run; `--shield-down` listens on the filter port as a filter that never answers, then closes it, so the 3 s timeout, the second try and the closed port all run | `test/claude-stub.js`, `test/e2e.js` (`--shield`, `--shield-down`), `test/public-form.js` (`--shield`, `--shield-down`) |
| Eval of section 5: a `shield` field per answer (kinds and counts only), the filter column and versions in the report, `--compare` (filter failed and ARES-caused changes are their own buckets), `--set pii` with 20 made-up messages (labels not yet checked by the owner); the probe's `--set pii` hid 63 of 64 details on that set, written knowing the filter (64 after the gap rules); the probe's `--set blind` on 30 messages written without seeing the filter hid 98 of 132 (74 %, "Known gaps"); `--set blind2`, a second such set written after the rules for the first, hid 92 of 126 with the earlier rules and 102 (81 %) with the new ones; `--set blind3`, written before the rules for the second were final and read after, hid 114 of 132 (86 %) without them and 118 (89 %) with them; `--set blind4`, written before the rules for the third were final and read after, hid 109 of 139 (78 %) without them and 110 (79 %) with them; `--set blind5`, written before the insurer filter's name list and phrase rows were final and read after, hid 119 of 130 (92 %) without them and 122 (94 %) with them | `test/eval/run.js`, `test/eval/messages-pii.json`, `test/eval/messages-blind.json`, `test/eval/messages-blind-2.json`, `test/eval/messages-blind-3.json`, `test/eval/messages-blind-4.json`, `test/eval/messages-blind-5.json`, `scripts/shield-probe.js` |

**Where the code differs from the design**

- **Restore (decision 6, narrowed by review points 1 and 7).** Only the summary gets values back, and only for the
  kinds name, e-mail, phone, address, location and reference; every other kind keeps its stand-in. A value comes
  back only if the filter, run again on the value itself in both languages, finds no other kind in it, and it is
  not a private-number shape (8 or more digits in one run, 13 or more digits split by spaces, dots or hyphens, or
  the birth-number shape). A value held only as a phone comes back only in a phone shape. So an order number of 8
  or more plain digits stays a stand-in (the owner can widen this; `POLICY` in `server.py`).
- **The reply draft never gets a value back.** Every stand-in in it, bracketed or bare ("jméno A"), becomes
  "(vynecháno)" or "(left out)" and sets the flag `draft_standin_removed`.
- **The restore runs on every good AI answer**, also when nothing was held (review point 13), so a stand-in Claude
  made up is caught. `Claude odpověděl?` checks only that the AI answer is usable.
- **Limits fail closed before Claude:** a held value over 2000 characters (413 `too_large`), more than 78 details
  (422 `too_many_details`), text over 20000 characters (413).
- **ASCII answers:** n8n 2.45.7's HTTP Request node guessed GB18030 for some UTF-8 answers, so the service escapes
  every non-ASCII sign.
- **`leak_check`** also finds a held value written inside quotes or brackets, and any word of 6 or more signs with
  a digit from a held value. `hideRequest()` turns a lone surrogate (a 5000-unit cut inside an emoji) into U+FFFD.
- **Google Sheets:** a `--public --out test/out/…` build clears both Sheets IDs, and validate refuses the server's
  IDs in any test build.

**Closed on 9 Nov 2026 (evening), in `server.py` around the unchanged vendored filter.** Each rule only hides more,
or moves a detail to a kind that keeps its stand-in; `tests/test_server.py` covers each one and the cases that must
stay visible.

- A 9-digit ID, passport or driving-licence number the filter filed as a phone ("Číslo mého OP je 223 456 789", "ID
  card number 234 567 890") now gets the ID label (`[doklad A]`, `[ID document A]`), so it keeps its stand-in. The
  last cue before the number in the same sentence decides (`Filter._cue_kind`), so "číslo pasu … a telefon 602 111
  333" keeps the phone a phone, and it comes back. No contract change: the service reads the cue in the text before
  the stand-in. A 9-digit birth number after "rodné číslo" gets the birth-number label the same way.
- A later Czech form of a name the filter found ("Jana Pokusná … pro Pokusnou", "Marek Vzorek … Vzorkovi", r02's
  "Novákovy") is hidden too: a word with a capital, the stem of a found name word and a Czech case ending
  (`name_stems`, `NAME_ENDINGS`). A street named after a person ("Pokusova ulice") is then hidden as a name as well,
  which errs on the hiding side.
- Health phrases the filter missed: "jdu do nemocnice (na operaci …)", "půjdu na operaci kyčle", "jsem nemocný", "na
  neschopence", "I am going into hospital for heart surgery", "I'm having surgery on my knee" (`HEALTH_EXTRA`). "Jsme
  nemocnice v Olomouci" (a hospital as the customer), "dodáváme do nemocnice" and "čekáme na operaci skladu" stay.
- An English address that ran past a British postcode ("TB2 9ZZ before", "EX1 2AB by Fri|day", "EX1 2AB by 5 M|ay")
  is cut back to the postcode, and the rest goes back into the text after the stand-in. The tail is cut only when it
  and the text after the stand-in hold no detail together, so a name the overrun ate into ("TB2 9ZZ, John E|xample")
  stays hidden.
- These were found with made-up texts (13 gap cases, 19 that must stay as they were). After the change the PII set
  still gives 64 of 64 hidden (63 under their own kind), and the 51 ordinary messages change in the same 6 places as
  before (r01, r02, r05, d10, s06 and the complaint lead); r02 is now hidden whole.

**Closed later the same night, after the blind set ("Known gaps" below), in the same place and on the same terms.**
Written for the kinds of miss that set showed, not for its messages, and checked with 21 cases written for the test
that must be hidden, 13 that must stay, and the phone and card cases (`tests/test_server.py`:
`test_rules_after_the_blind_set_*`, `test_phone_held_as_a_card_gets_the_phone_label`). They run whatever the
filter's language, since Slovak, German and mixed text go to the Czech filter.

- Order, invoice, contract and tracking codes: letters with five or more digits (`FV20260311`), or a code after an
  order, invoice, contract or tracking word in Czech, Slovak, English or German ("smlouvu KS-12/2025", "Rechnung
  8812-AT"). Quantities ("order 300 glasses", "12000 ks"), sizes (900x1950mm) and glass standards (EN12150) stay.
- Names: the words after a closing ("Díky, pepa", "Thanks again, maria lopez", "S pozdravem\nKlára Vzorková") and one
  or two capitalised words that end the message alone ("… e-mailem. Radek"), unless they are a closing or courtesy
  word ("Spěchá", "Hezký den", "Děkuji za odpověď").
- E-mail written out ("petr.k zavináč example tečka cz", "anna.b (at) example (dot) org"); a German street address
  with its postcode; a German date of birth after "geboren" or "Geburtsdatum".
- Health: a wheelchair user ("jezdí na vozíku", "in a wheelchair", "Rollstuhl"), a disability card ("průkaz ZTP"),
  pregnancy with its month, "léčím se s …", German first-person health ("Ich bin schwanger"). "Zboží převezeme na
  vozíku" and "wheelchair access" stay. Personal: prison, a criminal record, a court judgment, distraint,
  bankruptcy. Income: an amount with "hrubého"/"čistého", or after "vydělávám", "I earn", "ich verdiene"; a budget
  ("Rozpočet je 18 000 Kč") stays.
- A reference, name, e-mail or address found this way never takes over a detail of a kept kind that the filter found
  itself, so a password with many digits stays a password and never comes back in the summary as an order number.
- A number written with + or 00 that the filter held as a card gets the phone label (no payment card starts with 0 or
  +), so Claude reads a phone. It still keeps its stand-in in the summary, because the restore reads the value again
  and the filter still calls it a card; letting it back is the owner's call on what the restore allows.
- After them the PII set still gives 64 of 64, the 51 ordinary messages change in the same 6 places, and the earlier
  business texts stay. The first blind set, no longer blind, goes from 98 to 120 of 132 (the 12 left are a title, a
  verb or a district left next to a stand-in, and "old mill gate"). The over-hiding it found is unchanged: it sits in
  the vendored filter's patterns, and these rules only hide more.
- **Their blind measure:** a second set, `test/eval/messages-blind-2.json` (`--set blind2`), written after these rules
  by an agent on a different model that saw neither the filter, its rules nor the other sets (30 messages, 126
  details, every kind, 9 `keep` words in 6 messages). One probe run each, on the same filter copy with and without
  these rules: **92 of 126 (73 %) before, 102 of 126 (81 %) after.** The ten gained are two written-out e-mails
  ("(at) … (dot)"), five names in a signature or after a closing (Lucie, Honza Brabec, harriet, Z. Vlk, Vendula), two
  order codes with letters (`Z-25/0712`, `55-2291-B`) and "7 months pregnant"; one phone held as a card now carries
  the phone label. By written language, before → after: cs 45 → 51 of 58, en 22 → 26 of 33, sk 13 of 16, de 3 of 8,
  mixed 9 of 11. Fully readable details went from 26 to 17; 7 more are partial, with a telling word left
  ("alergická", "vozíku", "pár", "Rory", "Asheville, NC 28806"). The rules hid no `keep` word the old ones left, but
  one word outside the list: the job title "Geschäftsführerin" under a German signature, taken as the last name while
  "S. Ottweiler" above it stayed. Output: `test/out/probe-blind2-2026-11-09-old-rules.txt` and `-new-rules.txt`.

**Closed after the second blind set, the same night, in the same place and on the same terms.** Written for the kinds
of miss set 2 showed, checked with 24 cases written for the test that must be hidden, 9 that must stay, and the
one-time code cases (`tests/test_server.py`: `test_rules_after_the_second_blind_set_*`,
`test_one_time_code_gets_the_password_label`, `test_second_blind_set_rule_helpers`; 61 Python tests).

- One-time codes: a code right after "přišel kód", "SMS kód", "one-time code", "PIN:", "Bestätigungscode lautet" and
  the like is a password. One the filter held as an order number gets the password label, so the summary keeps its
  stand-in; one it missed is added as a password. "Kód objednávky 583920" stays an order number.
- Names: double surnames with a hyphen, an initial before the surname, "Best," and "Grüße" with ß as closings, the
  words after "Contact:", "Ship to:", "Kontaktní osoba:" and the like, two or three capitalised words before a birth,
  ID or residence cue ("…, datum narození"), after "name … is", and on the line right above an address line. A job
  title is never taken as a name, nor a firm with its legal form ("… GmbH").
- Addresses: a street, its number and its city when the street opens with a preposition (Za, Nad, Pod, Am …), the
  number has a slash, a postcode follows, or the city is on the next line; quantities ("Vázy 3, Sklenice 12",
  "Lieferung 2 / 10000 Stück") stay, and a street takes no preposition of the sentence before it ("Doručte na [adresa
  A]"). A US city, state and ZIP; a P.O. box with its place; a phone after its cue written with a slash; a Slovak
  plate after a car cue.
- Health: hard of hearing, deaf, blind, hearing aids, crutches, an allergy, a named illness after "mám", "I have",
  "diagnosed with", a stroke or operation before "na vozíku", German operations and crutches. Income: an amount
  named as a scholarship, pension, salary or benefit, or after "I live on", "dostávám", "lebe von".
- After them the PII set still gives 64 of 64 (63 under their own kind), the 51 ordinary messages change in the same
  6 places, the earlier rule cases give the same output except one address that is now one stand-in, set 1 goes from
  120 to 122 of 132 and set 2 from 102 to 122 of 126. Neither is blind for these rules.
- **Their blind measure:** a third set, `test/eval/messages-blind-3.json` (`--set blind3`), written by a Sonnet agent
  that saw neither the filter, its rules nor the other sets (30 messages, 132 details, every kind, 11 `keep` words in 6
  messages). It was written while the rules were being written, and nobody read it until they were final. One probe
  run each, on the same filter copy with and without these rules: **114 of 132 (86.4 %) before, 118 of 132 (89.4 %)
  after.** The four gained are a Slovak street, a German P.O. box with its postcode, a P.O. box in a Czech message,
  and "nevidomá"; "alergik na" is now hidden too, though "prostředky" still stands. By written language: cs 52 → 54
  of 61, en 32 of 36, sk 11 → 12 of 13, de 8 → 9 of 10, mixed 11 of 12. Fully readable details went from 11 to 8, and
  partial ones from 7 to 6. The old rules already did better on set 3 than on set 2 (86 % against 81 %): the sets
  differ in difficulty, so only the before-and-after on the same set compares rules. The new rules hid no `keep` word
  the old ones left, but two cue words outside the list went into a stand-in with their detail ("Som" before a
  Slovak name, "Adresa" before a street). Output: `test/out/probe-blind3-2026-11-09-old-rules.txt` and
  `-new-rules.txt`.

**Closed after the third blind set, the same night, in the same place and on the same terms.** Written for the kinds
of miss set 3 showed, checked with 12 cases written for the test that must be hidden and 5 that must stay
(`tests/test_server.py`: `test_rules_after_the_third_blind_set_*`; 63 Python tests).

- One-time codes: "reset code", "password reset code", "kód pro obnovu hesla" and "reset-code" are code cues, and up
  to five words may stand between the cue and the code ("The reset code you sent was 553920"), so such a code gets
  the password label and the summary keeps its stand-in.
- Order and invoice codes: a number of four digits or more after "č.", "No.", "Nr." or "#" (a short letter prefix
  allowed), unless a currency or a unit follows; a code a few words after "objednávka", "faktura", "order",
  "invoice", "Rechnung" and the like plus "je", "is", "ist" or "lautet"; a code of capitals, a hyphen and four digits
  or more ("PT-3302"), unless a model, type, article or norm word stands right before it; a year, a slash and a number
  ("2025/118").
- Names: a name with an apostrophe (O'Dwyer). "Som", "Jsem", "Adresa", "Address" and the like stay outside a name's
  stand-in, and a street never starts at "Adresa", "Bydliště", "Lieferadresse" and the like, so the cue word stays
  readable.
- Addresses: an Irish Eircode, with the place name right before it. Health: a German compound operation
  ("Rückenoperation"), HIV, COVID or hepatitis positive or negative. Personal: eviction, unpaid rent, rent arrears,
  "in debt", payday loans, "dluh", "dlužím", "nesplacený", "Schulden", "Räumungsklage", "Zwangsräumung".
- After them the PII set still gives 64 of 64 (63 under their own kind), the ordinary messages change in the same
  places, the earlier rule cases give the same output, set 1 stays at 122 of 132 and set 2 at 122 of 126, and set 3
  goes from 118 to 126 of 132 (121 under their own kind). Set 3 is not blind for these rules.
- **Their blind measure:** a fourth set, `test/eval/messages-blind-4.json` (`--set blind4`), written by an Opus agent
  that saw neither the filter, its rules nor the other sets (30 messages, 139 details, all 16 kinds, 12 `keep` words
  in 6 messages). Nobody read it until the rules were final. One probe run each, on the same filter copy with and
  without these rules: **109 of 139 (78.4 %) before, 110 of 139 (79.1 %) after.** The one gained is an order code with
  capitals ("zakázka OPR-3352"); an Irish address also lost its Eircode ("Cork P12 XK47"), but "Macroom" before it
  still stands, so it stays partial. By written language: cs 47 → 48 of 60, en 28 of 38, de 8 of 11, sk 15 of 15,
  mixed 11 of 15. Fully readable details went from 16 to 15; partial ones stayed at 14. Only those two messages
  changed, so the rules hid nothing new. Set 4 is harder than set 3 (78 % against 86 % with the same older rules), and
  these rules were close fits to set 3's own misses: on text they were not written for they gained 1 of 139, against
  4 of 132 for the rules before them and 10 of 126 for the first round. Output:
  `test/out/probe-blind4-2026-11-09-old-rules.txt` and `-new-rules.txt`.

**Closed after the fourth blind set, the same night, in the insurer repo and then synced.** Rules in `server.py` had
stopped paying, so this round changed the vendored filter itself (the insurer's `docs/checks.md`, "Names and health
from open lists", has the detail and the sources):

- Names: `lang/more_first_names.txt`, 6 717 first names from Wikidata (CC0) for people with Czech, Slovak, Irish,
  Austrian, German and British citizenship, minus everyday words, places, brands and the curated names. A word on it
  is a name only as written, with a capital, not in capitals throughout, not after an article and not before a model
  number. 36 Czech nicknames joined the curated list (Honza, Ondra, Kája…), and a name goes on past the little words
  of a surname ("Niamh Ó Ceallacháin").
- Health and personal: phrase rows that take in the words saying which disease or how bad ("rheumatoid arthritis",
  "chronic back pain", "chronické onemocnění ledvin"), a pregnancy week, a cast or crutches, a disability pension,
  hearing and sight, injuries and operations named by a part of the body, a gay couple or a registered partnership, a
  faith one practises, debts with a count, a union post. A roller blind, a blind spot, "slepá ulička" and "vážná
  porucha motoru" stay readable.
- The sync (`node scripts/sync-shield.js`, now 9 files, filter `d77ddc75…`) also carried two earlier insurer edits
  that the baseline copy below already had: the `[spoken]` step strings of the guide and a narrower "beru/bere"
  health cue. The baseline gave the same figures as the round-four service on every set.
- On the sets already read (not blind): set 1 from 122 to 123 of 132, set 2 from 122 to 123 of 126, set 3 from 126 to
  127 of 132, and set 4, which these rules were written for, from 110 to 125 of 139. The PII set, the 51 ordinary
  messages and every `keep` line are unchanged.
- **Their blind measure:** a fifth set, `test/eval/messages-blind-5.json` (`--set blind5`), written from the brief of
  set 4 by an agent that saw neither the filter nor the other sets (30 messages, 130 details, all 16 kinds, 13 `keep`
  words in 6 messages). Nobody read it until the rules were final. One probe run each, on a copy of this service with
  the old and the new vendored filter: **119 of 130 (91.5 %) before, 122 of 130 (93.8 %) after.** The three gained: a
  first name only the new list knows ("Jonathon Pike"), a nickname ("Kája") and "chronic back pain". By kind: names 29
  to 31 of 31, health 6 to 7 of 8. By written language: cs 58 to 59 of 62, en 29 to 31 of 34, de 9 of 9, sk 12 of 13,
  mixed 11 of 12. Fully readable details went from 6 to 3; partial ones stayed at 5. Business words: 3 of 13 hidden,
  the same both times. Set 5 reads easier than set 4 (91.5 % against 79.1 % with the older rules). Output:
  `test/out/probe-blind5-2026-11-09-old-rules.txt` and `-new-rules.txt`.

**Round six (11 Nov 2026): the insurer filter's round 1b, and a sixth blind set written by a local model**

- The insurer repo changed the filter after measuring it on Czech sets written by Gemma 4 12B on the owner's PC:
  - hypertension and "insulin"; the jaw among operations; a return from hospital; "etnický původ";
  - income after "příjmu/příjmem", with years left readable;
  - a VIN after its cue at any length from 8 signs;
  - a postcode before a town of more words ("250 01 Brandýs nad Labem");
  - no more "svítidla" read as an inflammation.
- The sync (filter `5356bad0…`) also carried the insurer's change of 10–11 Nov that lets a conversation switch language (`Shield.speak`). This service never calls it, and with one language per message it behaves as before. The insurer repo had no commits yet, so SOURCE.json records no commit id.
- **Blind measure:** `test/eval/messages-blind-6.json` (`--set blind6`), written by Gemma 4 12B through `../insurer-assistant-demo/scripts/local/filter_samples.py --leads`. The model saw neither the filter nor the other sets. The set has 39 messages, 125 details, 44 `keep` words, in cs, en, de, sk and mixed.
  - One probe run each with the old and the new filter: **102 of 125 (81.6 %) before, 103 (82.4 %) after.** The gain is an income after "příjmu". A VIN that Gemma labelled as an ID document is now held as a plate instead of a reference.
  - Business words: 2 of 44 hidden both times.
  - Of the 22 misses:
    - 4 are towns Gemma labelled as places (a shop's town stays readable here by design), and one is a label error ("žádné");
    - the rest are real: "problém s ledvinami", Slovak "katolicizmus", union membership, "dluh u banky" (the strict scoring keeps "banky"), income with no cue, a lower-case Slovak name.
  - Gemma's labels and Czech are noisier than those of the earlier sets, so this set reads harder.
- Sets 1 to 5, the PII set and the 51 ordinary messages are unchanged, message by message. Output: `test/out/probe-*-2026-11-11-old-rules.txt` and `-new-rules.txt`.

**Known gaps, accepted for phase 1**

- When the restore call fails, a bare stand-in that Claude invented in the other language ("name A" in a Czech
  lead) is not turned into a marker. Bracketed ones are.
- Claude's own answer still goes through n8n's charset guess (older than the filter).
- A 9-digit ID number with no ID cue in its sentence ("Tady je číslo: 223 456 789") is still held as a phone and comes
  back in a phone's shape. Czech name forms that change the stem's consonant ("Hruška" → "Hrušce") are not linked.
- A GPS position after "no street address," is held as an address, and "Praha 2" splits into a stand-in plus " 2"
  (both kinds come back, so no privacy effect). The vendored filter's own patterns stay as they are (review point 10):
  the rules above belong in the insurer repo eventually, then a sync.
- `test/unit/sheets.test.js` keeps two public-build asserts that no longer check anything; `build.test.js` checks
  the same rule against the real settings.
- **Blind measure, 9 Nov 2026 late evening:** `node scripts/shield-probe.js --set blind` on
  `test/eval/messages-blind.json`, 30 made-up messages written by an agent that saw neither the filter, its rules nor
  the other sets (14 cs, 8 en, 3 sk, 2 de, 3 mixed; 132 details, every kind). The filter hid **98 of 132 (74 %)** by
  the word count (cs 43/60, en 27/33, sk 13/15, de 5/9, mixed 10/15), against 64/64 on the set the rules were
  written for. Read message by message, 13 of the 34 misses are only a leftover word next to a hidden detail
  (`Ing.`, `Mgr.`, "mám", "jsem", "Praha 4 - Chodov"), so 111 of 132 (84 %) have their sensitive part hidden. 3 are
  partial ("na [zdravotní údaj A] vozíku" still says wheelchair; "v sedmém měsíci" next to "pro miminko"; "old mill
  gate"). **18 stay fully readable:** five order, invoice, contract and tracking codes with letters
  (`FV20260311`, `JD014600003GB`, `RR123456789CZ`, `SML-77/2026`, `4471-DE`); five names standing alone in a
  signature or in lower case (honza, Tomáš, Zuzka, Ondra, dan whitlock); "průkaz ZTP/P" and "I use a wheelchair";
  a criminal record ("Jsem po výkonu trestu") and "county court judgment"; a German address and a German birth date
  (German goes to the Czech filter); "18 000 Kč hrubého"; "jan.novak at example dot com" (only "jan" hidden).
  Over-hiding: 3 of the 9 listed business words were hidden (the delivery date "18. prosince", "hotel Pod Věží",
  "Brightwell Dental Ltd"), and outside that list "dodání 30 sklenic" and "nejpozději 18" lost their numbers as
  addresses, and a hotel's IČO was held as an order number. Three phones written with 00420 or 0049 and no spaces
  were held as cards, so the summary does not get them back. Output: `test/out/probe-blind-2026-11-09-first.txt`.
  A rule written after this run is no longer measured blind on this set: a fix needs a second set, written the same way.
  The over-hiding sits in the vendored filter's own patterns, and `server.py` rules may only hide more, so it is an
  insurer-repo fix.
- **Left after the second blind set (with the rules above):** 17 of 126 details fully readable. German text, which
  goes to the Czech filter, is the weakest (3 of 8: an address, a hyphenated name, "Hüft-OP noch an Krücken" and a
  phone with an area code all stayed in one message). Hyphenated names (Quintero-Hayes, Kowalczyk-Dunn,
  Al-Dabbagh), a name after "Contact:" or first in a list, an initial plus surname over a job title, "Za Mlýnkem
  233/7, Kroměříž" with no postcode, a P.O. box abroad, a Slovak plate, "hard of hearing", "780 EUR monthly
  scholarship", and two directions instead of an address ("za brodem, u kapličky doleva"). Over-hiding, the same
  with and without the rules: 4 of the 9 `keep` words (a size "880/1950 mm" held as an account, the firm "Weinstube
  Hannelore", the school "ZŠ Sluneční Vršek", the product "karafě Bohumil"). Two one-time codes ("přišel kód
  448201", "one-time code 662913") are held as references, so the summary gets them back although a secret never
  should; that was so before the rules too. Set 2 is no longer blind for a rule written after this run.
- **Left after the third blind set (with all the rules above):** 8 of 132 details fully readable and 6 partial. Half
  of the readable ones are short order and invoice codes with no cue right before them ("2025/118", "PT-3302",
  "7731", "HGS-2291"); then a name with an apostrophe (O'Dwyer), "Rückenoperation", "evicting me for unpaid rent",
  and directions instead of an address. Partial: an Irish Eircode left after its street, "HIV positive" ("positive"
  stays), "Jsem v exekuci" and "jsem Rom" ("jsem" stays), "výplatu" before a hidden amount. A reset code ("The reset
  code you sent was 553920") is still held as an order number, so the summary would get it back: the code cue has to
  stand right before the code. Over-hiding, the same with and without the rules: 5 of the 11 `keep` words (three
  firms with Ltd. or s.r.o., a firm's IČO, a sports club). Set 3 is no longer blind for a rule written after this run;
  a fourth set would measure the next one.
- **Left after the fourth blind set (with all the rules above):** 15 of 139 details fully readable and 14 partial.
  Health in plain words is the weakest kind: none of the 7 health details lost all its words. "ruku v sádře", "skoro
  hluchý", "chronic kidney disease" and "knee surgery" stay readable, and "34. týdnu těhotenství", "rheumatoid
  arthritis" and "invalidním důchodu" keep a word. Then names with no cue (in a phishing text, in a signature after
  a comma, "Niamh Ó Ceallacháin", "HOLMQVIST" in capitals), an e-mail spelled with "(zavináč)" and "(tečka)", a German
  birth date written out ("3. März 1936"), "zákaznickým číslem 40217", a French address, a trade-union office
  ("předseda ZO odborů") and directions instead of an address. Partial: "Dot (Dorothy) Wenzel-Marsh" (only
  "Dorothy" hidden), "gay pár", "practising Muslim", "jednu starší exekuci", "Suite 1400", "Brno-Veveří", a postcode
  after "Postfach". Held under another kind, the same with and without the rules: an ID card number ("EA482913") is
  held as an order number, so the summary would get it back although an ID never should; a phone after "pište SMS
  na" is held as a password (the summary keeps the stand-in, so nothing leaks). Over-hiding, the same with and
  without the rules: 6 of the 12 `keep` words (a sports club, a family firm "… a syn", a firm with "CZ", and three
  clinic departments). Rule by rule the blind gains have shrunk to 1 of 139, so the next step for health and for
  names without a cue is the insurer repo's own detection, not another round of rules here. Set 4 is no longer blind
  for a rule written after this run.
- **Left after the fifth blind set (with the insurer's name list and phrase rows):** 3 of 130 details fully readable
  and 5 partial. Readable: a Slovak "artrózu rúk" (the Czech stems know "artrit", not "artróz"), directions instead of
  an address ("vedle žluté stodoly za rybníkem") and an income with no cue word before it ("11 500 Kč měsíčně").
  Partial: the town after a British or US street and postcode (Bristol, Brooklyn, Hexham), "mám exekuci" ("mám"
  stays) and "£2,300 a month" ("month" stays). Over-hiding: 3 of the 13 `keep` words (a family firm "… a synové
  s.r.o.", a school with a place name, a city library), the same with the old filter. Held under another kind, the
  same with the old filter: an ID number held as an order number (the summary would get it back), a reference held
  as a birth number. Set 5 is no longer blind for a rule written after this run; HOLMQVIST-style surnames in capitals
  with no first name, and names in signatures that are on no list, remain open.

**Not built (phase 2, after the owner's yes to the public switch):** the server kit (the `shield` compose service on
an internal network, `N8N_SSRF_ALLOWED_HOSTNAMES=shield` in `n8n.env`, the remote-deploy smoke checks,
server/README), validate's compose and `n8n.env` text checks (4.8), the notice passage (section 7) and
`PUBLIC_SETTINGS.shield: true`. On Linux the worker is not yet tied to its parent's death (Windows uses a job object).

## 1. What happens today

- Every lead's message (`lead.message`, cut to 5000 characters by `src/logic/normalize.js`) goes to the Claude node.
  `claudeRequest()` in `src/logic/claude.js` builds the user turn from `firmLine(ares)` (public ARES data; a sole
  trader is "podnikající fyzická osoba (jméno se neuvádí)") and the message, with `<` and `>` escaped, inside
  `<inquiry>`. The name, e-mail and IČO fields never go to Claude.
- Nothing is scrubbed on the way in. On the way out, `cleanDraft()` strips e-mail addresses, links and international
  phone numbers (`+…`) from the reply draft only. The summary is kept whole.
- The public build has no name or e-mail field, but the free text can still hold names, phones and addresses. It
  goes to `claude-haiku-5-5`. The local build uses `claude-opus-5-5`.
- The chain in workflow 1: `AI zapnuto?` → (daily cap: `Hlídat limit AI?` … `Pod limitem?`) → `Připrav AI` →
  `Claude` → `Vyhodnoť AI` → `Znovu?` → `Počkej` → `Claude` (retries) or → `Dokonči`.
- **A second leak path to close:** `src/nodes/ai-evaluate.js` rebuilds the request for a retry (429, 5xx, network,
  or the 400 about the beta header) from `$("Výsledek ARES").first().json.lead`, the raw lead. Hiding the text only
  in `Připrav AI` would still send the raw text on every retry.
- Measured on 5 Nov 2026 (`test/out/eval-report.md`, Haiku, 40 made-up messages): Claude 40/40 category, 36/40
  priority (misses r08, d07, d08, d10); rules 24/40 and 28/40. 40 calls cost $0.0087 (about 1065 tokens in and 222
  out per call). Only one Claude run exists, so Haiku's own run-to-run variation is not known.

## 2. The filter

`sensitive.py` is rules and word lists, with no network calls. Its public API: `scan`, `kinds`, `details`, `found`,
`leftover(text, lang)`, and `Shield(lang, reference=None, known=())` with `.hide(text)`, `.restore(value)` and the
`held` map (stand-in → real value). It finds e-mails, phones, accounts and IBANs, cards, birth numbers, ID documents,
birth dates, references (long numbers, order and contract numbers), plates, addresses, locations, names, passwords,
incomes, and health and other special-category details. Stand-ins are labelled in the Shield's language (`[jméno A]`,
`[telefon B]` in Czech; `[name A]`, `[phone B]` in English).

What it needs, all stdlib (Python 3.11 or newer for the possessive quantifiers and `tomllib`; the insurer's
`pyproject.toml` asks for 3.13):

| File in `assistant/` | Why |
|---|---|
| `sensitive.py` | the filter |
| `czech.py`, `english.py` | `strip_diacritics` and the stemmers that `lang/` uses |
| `lang/__init__.py` | `Language` and `Sensitive`; it parses the whole TOML file, not just `[sensitive]` |
| `lang/cs.toml`, `lang/en.toml` | the word lists, cues and labels (`[sensitive]`, `.labels`, `.names`, `.words`, `.after`) |
| `lang/world_names.txt` | first names added to both languages |
| `lang/more_first_names.txt` | 6 717 more first names from Wikidata (CC0), read only as written with a capital |
| `__init__.py` | empty, so importing the package pulls in nothing else |

The insurer files are LF on disk (corrected after review point 23), and this repo's `.gitattributes` stores
everything as LF. Hashes are taken over LF text, as `workflowManifest()` already does.

Its measured quality, from the insurer's `docs/checks.md` (made-up insurer messages, not this demo's): on the unseen
set of 2026-11-08 an earlier filter version hid 269 of 312 details (86.2 %), and it changed 4 of 81 ordinary Czech
and 3 of 80 ordinary English messages. On the unseen set written on 9 Nov after the insurer's last review round, it
hid 263 of 309 details (85.1 %), with false alarms in 3 of 81 Czech and 6 of 82 English ordinary messages.
The insurer also found that the bracketed stand-ins themselves can tip Haiku: e-mail m19 was filed as a complaint
instead of a question in every filtered run.

### What it does to this demo's messages (probe run for this design)

The probe ran read-only, with `python -X utf8 -B` (no bytecode written), from two scratch scripts outside both
repos. Python 3.14.7, this PC.

The insurer filter was being edited while this design was written. Between 01:15 and 01:20 on 9 Nov,
`sensitive.py` went from 492 to 586 lines, and `cs.toml` and `en.toml` changed too. The public API stayed the
same, and a second probe run on the edited files at 01:21 gave the same results as below. Take the vendored
snapshot only once the insurer side is settled, then run the probe and the eval again.

- **The 40 eval messages:** it changes 5. r01, r05 and d10 lose their order number (`2026-0412` → `[číslo A]`). In
  r02, "Novákovi" (the engraved name) becomes `[jméno A]`, but the second form, "Novákovy", stays: a partial hide.
  (Since the name-form rule of 9 Nov evening both forms are hidden; the first billed eval of 9 Nov ran before it,
  the second after it, section 10.)
  s06 "5000 EUR" becomes `[income A]`, with the English shield only. The other 35 go to Claude unchanged.
- **test/leads.json:** 1 of 11 messages changes (the complaint's order number).
- **Made-up samples with details:** in the right language, it hid the name, phone, e-mail, account, address and
  health detail. In the wrong language there are gaps. The English shield on Czech text missed "na adresu Dlouhá
  12", "pan Svoboda" and "po operaci kyčle". The Czech shield on an English signature labelled "Baker Street" a name
  and left "12" and "London". A 9-digit phone after "tel" was hidden, but labelled `[rodné číslo B]`.
- **Restore:** exact stand-ins came back, and so did loose ones (`[Telefon B]`). A new `Shield(lang,
  held=…)` restores just as well as the one that hid, so the service needs no state. An invented `[jméno D]` is
  caught by `leftover()`. A stand-in the sender typed comes out as `(jméno A)` and is never restored.
- **Two languages chained:** Czech first, then English, worked on the samples. English first, then Czech, broke:
  the Czech labels "e-mail" and "adresa" match the English stand-ins `[email B]` and `[address D]`, so the second
  pass turned them into `(email B)` and the restore lost them.
- **Speed:** importing takes 57 ms (TOML parsing and regex compiling), a hide about 0.2 ms per eval message, and 6 ms
  for 5000 characters.

## 3. Options

| | (a) Python service | (b) n8n Python Code node | (c) JavaScript port |
|---|---|---|---|
| One source of truth | vendored copy, byte-identical (LF), hash-checked against the insurer folder | the code must be pasted into the node: relative imports, `Path(__file__)` reads and the TOML files have to be rewritten into one string, so it is no longer the same bytes | a second filter; every insurer change must be ported by hand |
| Regex behaviour | the same engine as the insurer | the same engine | JavaScript has no possessive quantifiers (`*+`, `++`), so emulating them changes the patterns; `\w` and `\b` are ASCII-only in JavaScript, even with `u`, while Python's are Unicode (the e-mail pattern `[\w.+-]+@` and every `\b` next to a Czech letter behave differently); support for the inline `(?-i:…)` is not checked |
| Local | stdlib `python` 3.14 is on PATH | not available: n8n 2.45.7 looks for `node_modules/@n8n/task-runner-python` and its venv, and neither is installed here | runs anywhere |
| Server | one more container, internal network only | the `n8nio/runners` image probably has the Python runner (not checked); stdlib imports need `N8N_RUNNERS_STDLIB_ALLOW`; how its sandbox treats dataclasses and `functools.cache` is not checked | nothing new |
| Per lead | under 1 ms plus one local HTTP call | about 60 ms import and regex compile per task, unless the runner keeps modules (not guaranteed) | fast |
| Testing | the insurer's own tests and evals keep applying, unit-tested with stdlib `unittest` | only inside a running n8n | needs a parity test against Python anyway |

**Verdict: (a).** (b) is not available locally and is no longer the insurer's code once inlined. (c) drifts by
construction. A later improvement for (a) would make the filter its own small package in the insurer repo, installed
in both. That changes the insurer repo, so it is not part of this job.

## 4. Design

### 4.1 Where the step sits

```
AI zapnuto? ─┬─ (daily cap as today) ─ Připrav AI
             └─ false → Dokonči
Připrav AI          Code: builds the hide request {v:1, lang, text} (no Claude request any more)
Skryj osobní údaje  HTTP Request POST <shieldUrl>/v1/hide, timeout 3 s, retryOnFail (2 tries, 1 s),
                    fullResponse, neverError, onError: continueRegularOutput (like ARES)
Výsledek skrytí     Code: checks the answer (4.6), builds anthropicRequest from the hidden text only
Skryto?             IF: true → Claude; false → Dokonči (ai = {ok:false, reason:"filter_down: <code>"})
Claude              unchanged node; its body is $json.anthropicRequest
Vyhodnoť AI         as today, but a retry reuses the hidden lead from "Výsledek skrytí", never the raw lead
Znovu?              true → Počkej → Claude; false → Claude odpověděl?
Claude odpověděl?   IF: aiResult.ok and at least one stand-in was held → Vrať údaje; otherwise → Dokonči
Vrať údaje          HTTP Request POST <shieldUrl>/v1/restore, same options as the hide call
Výsledek vrácení    Code: restored summary and draft, then checkTriage() again (cleanDraft after the restore)
Dokonči             reads ai from Výsledek vrácení, Vyhodnoť AI or Výsledek skrytí (in that order)
```

- Only `lead.message` is hidden. `firmLine(ares)` is public register data and stays as it is, so Claude still sees
  whether ARES found a firm (that drives the priority).
- `Výsledek skrytí` keeps `hiddenLead = { message: hidden }` and nothing else from the lead, so the name and e-mail
  of the local build are not even in the item that feeds Claude.
- The rules never call the filter: they run locally on the raw text, as today.
- The daily cap row is written before the filter call, so a failed filter call still uses one of the day's 150 slots
  on the public server. That is accepted.
- New logic goes in `src/logic/shield.js` (a self-contained ES module, pasted into the Code nodes by `inline.js` like
  the others): `hideRequest(message)`, `checkHidden(res, expected)`, `restoreRequest(...)`, `checkRestored(res,
  triage)`. `processLead()` in `pipeline.js` gets an optional `shield` ({ hide, restore }), so the offline chain in
  the unit tests matches the workflow.

### 4.2 The service

Files (next to `server/overeni/`, which also runs both locally and on the server):

```
server/shield/server.py                  the service (stdlib http.server, single-threaded)
server/shield/SOURCE.json                source folder, sync date, SHA-256 of each vendored file (LF), filter hash
server/shield/vendor/assistant/...       the eight files of section 2, byte-identical after LF normalisation
server/shield/tests/test_server.py       stdlib unittest
scripts/sync-shield.js                   copies the files from ../insurer-assistant-demo/assistant (or --from <dir>),
                                         writes SOURCE.json; --check only compares and exits 1 on drift
scripts/shield.js                        npm run shield: python -X utf8 -B -I server/shield/server.py on 127.0.0.1:8077
```

API, version 1. JSON in, JSON out, nothing else:

| Call | Body | Answer |
|---|---|---|
| `POST /v1/hide` | `{"v":1,"lang":"cs"\|"en","text":"…"}` | `{"v":1,"lang":"cs","text":"<hidden>","held":{"[jméno A]":"…"},"kinds":["name"],"filter":"<64 hex>"}` |
| `POST /v1/restore` | `{"v":1,"lang":"cs","held":{…},"values":{"summary":"…","reply_draft":"…"}}` | `{"v":1,"values":{…},"leftover":{"summary":false,"reply_draft":false},"filter":"…"}` |
| `GET /v1/health` | none | `{"v":1,"filter":"…"}` |

- `hide` calls `Shield(language(lang)).hide(text)`, with `reference=None` and `known=()` (one message, no
  conversation). `restore` builds `Shield(language(lang), held=held)` and calls `.restore(values)`, then
  `leftover()` for each value. The service keeps nothing between calls: the `held` map travels in the n8n
  execution, which already holds the raw message. `kinds` comes from the held stand-ins' labels mapped back
  through `[sensitive.labels]` (kind keys such as `phone`, not the values).
- Only the public API is used (`Shield`, `hide`, `restore`, `leftover`, `lang.get`), so an insurer refactor of the
  internals does not break the service.
- Limits: `Content-Length` required and at most 65 536 bytes; `text` at most 20,000 characters (n8n sends at most 5000);
  `held` at most 200 entries, each key shaped `[label X]`, each value at most 2000 characters; `values` only
  `summary` and `reply_draft`, strings. Anything else gets a fixed error code (400, 404, 405, 411, 413 or 415),
  never an echo of the input.
- **No logging of bodies.** `log_message` writes one line, method, path, status, bytes and ms, and never a query or
  a body. That keeps Docker's json-file logs free of message text.
- **Binding:** `--host` defaults to 127.0.0.1, and the service refuses any other address unless `--container` is
  given. `--container` binds 0.0.0.0 inside the container only. It has no published port (4.9).
- **At start:** it hashes its vendored files (LF), compares the hash with `SOURCE.json` and refuses to start on a
  mismatch. Then it runs one hide as a warm-up, so the first lead does not pay the 57 ms import.
- **Watchdog:** a thread ends the process (`os._exit(70)`) if one request runs over 10 s. Docker restarts it; locally
  `scripts/shield.js` restarts it once. The regexes are written possessive against runaway backtracking. The tests
  bound adversarial inputs (4.10). This is a backstop, and n8n fails closed after 3 s either way.
- Single-threaded: a hide takes well under 10 ms, and nginx caps the form at 6 a minute with bursts of 20.
- The filter hash: SHA-256 over the sorted `sha256  path` lines of the vendored files, as in `workflowManifest()`.
  The build writes the expected value into `config.versions.filter`, and `Výsledek skrytí` refuses an answer
  with another one (`filter_down: version`). The workflow manifest (`sourceFiles()`) also gets `server/shield/`
  (without its tests), so the workflow version on every receipt changes when the filter changes.
- **Sync:** `node scripts/sync-shield.js` copies, then the diff is reviewed in the vendored folder before anything
  is built. `npm test` always checks the vendored files against `SOURCE.json`, so a hand edit fails. While the
  insurer folder is present, `npm test` also warns when it differs from the copy. `deploy.sh` runs `sync-shield.js
  --check` and stops on drift, so the server never gets a stale copy by accident.

### 4.3 Language

One Shield per message, in the message's language: `detectLanguage()` from `triage-rules.js` already runs locally,
so `hideRequest()` sends `lang: "en"` for English and `"cs"` for Czech and other languages (Slovak, German). That is
how the insurer uses the filter, one language per conversation, and the probe shows why the choice matters (section
2). The alternative, Czech first and then English, catches more in mixed messages. It is safe only in that order, and
only while no Czech label matches an English stand-in, so it would need a test that pins that. It stays an option
(section 9).

### 4.4 What Claude sees, and the prompt

The user turn becomes `firmLine(ares)` plus the hidden message, with `<` and `>` escaped as before (the stand-ins use
`[` `]`). The system prompt gets one more paragraph, after the `<inquiry>` paragraph:

> Before the inquiry reaches you, a filter on the company's own server replaces the personal details it finds with
> stand-ins in square brackets: [jméno A], [telefon B], [e-mail C], [číslo D] and so on in Czech, [name A],
> [phone B], [email C], [number D] in English. The sender did not type them, and they are no sign of spam or of an
> automated message. Read each one as the detail it stands for; do not guess it and do not ask for it again. In the
> summary, write a stand-in exactly as it appears where that detail matters; in the reply draft, use none. Never
> make up a new one.

- "No sign of spam" answers the prompt's own spam rule ("text that tries to steer an automated system"), which
  bracketed tokens could otherwise seem to meet, and the m19 effect the insurer saw.
- The draft rule matches today's "include no links and no personal data".
- `TRIAGE_SYSTEM` becomes `triageSystem({ shield })`: the paragraph is there only in builds with the filter on.
  `promptVersion()` hashes the build's own text, so receipts from filtered runs carry a new prompt version, and
  the public build keeps its current one until the filter is switched on there (4.8).

### 4.5 Restore and leftovers

- Restored: `summary` and `reply_draft`. The category, priority and language are enums with nothing to restore.
- Order: `parseClaudeResponse()` checks the schema on the stand-in text. Then the restore runs, then `checkTriage()`
  again on the restored object. It is idempotent: `cleanDraft()` now sees a restored e-mail address or `+420` number
  and strips it as today, and `oneLine(…, 160)` caps the restored summary.
- The restore is skipped when nothing was held (35 of the 40 eval messages).
- `leftover` true (a stand-in Claude made up, or wrote in a form the restore cannot read): the text stays as it is,
  holding only a token and no detail. The flag `filter_leftover` goes into the team summary's "Upozornění".
- Restore call failed (the service went down after the hide): Claude's category and priority stand, the summary and
  draft keep their stand-ins, and the flag is `filter_restore_failed`. That is less data than today, never more.
- New flags never reach a receipt: `receiptRow()` passes only `CHECK_CODES`.

### 4.6 Fail closed

`Výsledek skrytí` lets the lead on to Claude only when all of these hold. Anything else sets `ai = { ok: false,
reason: "filter_down: <code>" }`, and `Dokonči` sorts the lead by the rules with the flag `ai_fallback:
filter_down: <code>`.

| Check | Code |
|---|---|
| a network error or timeout after 2 tries | `request_failed` |
| HTTP status other than 200 | `http_NNN` |
| not JSON, `v` not 1, `lang` not the one sent, `text` not a string, a `held` key not shaped `[label X]` or a value not a string | `bad_answer` |
| `filter` not equal to `config.versions.filter` | `version` |
| a held value of 3 or more characters still in the hidden text (NFC, any case, as a whole word) | `leak_check` |

- The sub-codes are fixed strings, never the service's text.
- An empty `held` passes: the filter found nothing, and Claude gets the text as typed. That is the filter's
  judgement, not a failure.
- **Receipt reason.** Today, "the prompt version is there exactly when a Messages API request was sent" (receipts
  4.3 and `checkReceipt`). No existing code fits a lead that never reached Claude: `other` and `request_failed`
  would record a prompt that was never sent, and `ai_off` would be untrue. So a new code goes in:

  | Code | When | CS | EN |
  |---|---|---|---|
  | `filter_down` | the personal-data filter did not answer, answered in the wrong shape or with another filter version; no request to Claude was sent | filtr osobních údajů neodpověděl | the personal-data filter did not answer |

  `reasonCode()` maps `ai.reason` starting with `filter_down` to it, before the other checks. Like `ai_off` and
  `daily_cap`, it counts as not sent: `prompt` is `""`. It touches `src/logic/receipts.js` (`REASON_CODES`,
  `REASON_LABELS`, the `sent` rule), `src/logic/receipt.js`, the browser copy `server/www/overeni-core.js`
  (and `overeni.js` if it lists labels), `server/overeni/demo-seal.py` (`REASON_RE` and `needs_prompt`),
  DESIGN-RECEIPTS.md 4.3 and README's reason list. Old receipts stay valid. The verifier, `demo-seal.py` and
  the workflows deploy together, so the server never sees the new code before it can check it.

### 4.7 What is stored where

| Place | Today | With the filter |
|---|---|---|
| Anthropic (the request) | firm line + raw message | firm line + hidden message (minus what the filter misses) |
| `poptavky` (Data Table) | `shrnuti`: Claude's summary, or the message's first sentence on the rules path | the same, after the restore |
| `odchozi_posta` | team e-mail with the whole message, summary and draft | the same, restored, plus the new flags; when the filter failed, one `chyba` alert row with the receipt number and the failure code only |
| `uctenky` and the sealed day files | path, reason, … no text | the same; `reason` can be `filter_down` |
| `ai_volani` | the date | unchanged |
| Private Google Sheet | local: the row with `Shrnutí`; public: no summary, no contact columns | unchanged |
| Public Google Sheet and `/overeni` | receipt values only | unchanged, except one more possible reason value ("filtr osobních údajů neodpověděl") |
| Salesforce (local only) | no name, e-mail, text or summary | unchanged |
| n8n run records | raw message in failed runs (up to 7 days on the server); successful runs keep no data | the same, plus the hidden text and the held map, both made from the raw message |
| The shield service | does not exist | stores nothing, logs no bodies |
| Visitor's result page (public) | Claude's summary and draft | the same, restored: the visitor sees what they typed |

So nothing new goes public. The one visible difference is the new reason value when the filter is down.

### 4.8 Settings, build flags and the validate gate

- New settings: `shield: true` in `DEFAULTS` and `shieldUrl: "http://127.0.0.1:8077"`. In `PUBLIC_SETTINGS`:
  `shieldUrl: "http://shield:8077"` and `shield: false` until the owner's yes. The flag follows the Google Sheets
  copy's pattern: validate checks that `server/www/soukromi.html` describes the filter exactly when the public
  build has it on, and switching it on means flipping the setting, adding the notice passage (section 7) and
  deploying. Until then the public build has no filter nodes and behaves as now, with the same prompt version (its
  workflow version changes, as with any build change). The local and test builds always have the filter. There is no setting that sends raw text to Claude in
  them, and AI off (`aiEnabled: false`) is still rules only.
- The shield URL is written into the two HTTP nodes at build time, not read from the config at run time, so validate
  can check it and an edit of "Nastavení" in the editor cannot redirect it.
- Test-only flags (with `--test`; validate refuses their output in `workflows/` and `server/workflows/`, like
  `--sheets-fail`):
  - `--claude-stub <port>`: the Claude node posts to `http://127.0.0.1:<port>/v1/messages` with `authentication:
    none`, so no API key leaves n8n. It is free.
  - `--shield-down`: `shieldUrl` points at `http://127.0.0.1:9` (a closed port), to test failing closed.
  - With `--public`, `--shield-local` builds the public variant with the filter on and the loopback URL, to try it
    locally. Rebuild plain `--public` afterwards.
- New `scripts/shield-gate.js`, called by `validate.js` for every build with the filter on:
  - `Claude` gets input only from `Skryto?` (true output) and `Počkej`;
  - `Počkej` gets input only from `Znovu?`;
  - `Skryto?` gets input only from `Výsledek skrytí`, and that only from `Skryj osobní údaje`;
  - none of these is disabled or set to continue on error, except the HTTP node, whose error item `Výsledek
    skrytí` handles (a disabled IF passes its item to the true output, the same trap as the Sheets gate);
  - `Claude`'s `jsonBody` is exactly `={{ JSON.stringify($json.anthropicRequest) }}`;
  - its URL is `https://api.anthropic.com/v1/messages` in every build that gets published;
  - the shield URL is the variant's own (public `http://shield:8077`, else `http://127.0.0.1:8077`).

  For `server/docker-compose.yml` and `server/n8n.env`, it checks as text:
  - the `shield` service has no `ports:`, is only on the `shield` network, and is `read_only` with `cap_drop: [ALL]`;
  - that network is `internal: true`;
  - `n8n.env` has `N8N_SSRF_ALLOWED_HOSTNAMES=shield` and no `N8N_SSRF_ALLOWED_IP_RANGES`.

### 4.9 The server part

`docker-compose.yml`:

```yaml
  n8n:
    # ... as now, plus:
    networks: [default, shield]   # default must stay listed: the runners reach n8n over it

  shield:
    image: python:<exact 3.14 alpine tag>@sha256:<digest>   # picked and pinned at implementation, checked on Docker Hub
    restart: unless-stopped
    command: ["python", "-X", "utf8", "-B", "-I", "/shield/server.py", "--container", "--port", "8077"]
    volumes: ["./shield:/shield:ro"]
    networks: [shield]
    user: "65534:65534"
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    mem_limit: 128m
    pids_limit: 16
    logging: { driver: json-file, options: { max-size: 1m, max-file: "2" } }

networks:
  shield:
    internal: true                # no route out: the filter cannot reach the internet, and nothing outside reaches it
```

- **SSRF:** the server's n8n runs with `N8N_SSRF_PROTECTION_ENABLED=true`. In n8n 2.45.7 the default blocked ranges
  include 172.16.0.0/12, the Docker network, so the call to `shield` would be refused. `n8n.env` gets
  `N8N_SSRF_ALLOWED_HOSTNAMES=shield`: an exact match (`@n8n/backend-network`, `HostnameMatcher`), which skips the IP
  check for that one name only. The runners container does not need it (the HTTP Request node runs in the n8n
  container). Locally SSRF protection is off (`scripts/env.js`), so 127.0.0.1 works as it is.
- **The deploy kit:**
  - `deploy.sh` runs the shield's Python tests (system `python`) and `sync-shield.js --check`, and adds `shield` to
    the tar (without `tests/`).
  - `remote-deploy.sh` adds `shield` to `replace_dir`, and after `up -d` checks four things:
    - from inside the n8n container, `node -e` fetches `http://shield:8077/v1/health` and compares `filter` with
      `SOURCE.json`;
    - a hide of a made-up sentence returns a stand-in;
    - from the host, `curl --max-time 2 http://127.0.0.1:8077/` fails, and `docker compose port shield 8077` is
      empty;
    - from inside the shield, a connection to 1.1.1.1:443 fails.
  - The image pull is about 20 MB, on the server.
  - Nothing to back up: the service has no state.
- nginx does not change: the service is not on any path nginx serves.

### 4.10 Tests

Unit tests in Node (`npm test`, both time zones):
- `test/unit/shield.test.js`:
  - `checkHidden()` accepts the good shape and rejects each bad one in 4.6 with its code;
  - `checkRestored()` works the same way;
  - `hideRequest()` picks the language;
  - `reasonCode("filter_down: …")` gives `filter_down`, and `receiptRow()` gives it `prompt: ""`;
  - `checkReceipt()` accepts `filter_down` without a prompt and rejects it with one;
  - the vendored files match `SOURCE.json`.
- **Plumbing leak test** (the same file): it starts the real `server.py` on a free port on 127.0.0.1. It first
  checks that the service hides each made-up detail on its own; a miss there is reported as a recall change, not a
  leak. Then it builds the whole Claude request through `processLead()` with that service and asserts:
  - the body holds no word or number of three signs or more from any detail (the insurer's `still_there` rule);
  - the user turn is exactly the firm line plus the service's hidden text, so nothing else got added.

  Details used: Czech and English names, a `+420` and a domestic phone, an e-mail, an account `…/0100`, a street and
  postcode, and a health phrase, all fictional.
- `test/unit/sandbox.test.js`: runs the built `Vyhodnoť AI` node in the runner's vm with a 429 result and a
  beta-refused result, and checks that the rebuilt request carries the hidden text and not the raw one. This is the
  retry path from section 1.
- `claude.test.js` and `build.test.js`:
  - the paragraph is in `triageSystem({ shield: true })` and not in the public build's text;
  - the prompt version differs;
  - the manifest lists `server/shield/` files;
  - `checkTriage()` after a restore strips a restored e-mail from the draft.
- `validate` gets its own negative cases, as the Google and Salesforce gates have, for instance a disabled
  `Skryto?` or a second input into `Claude`.

Unit tests in Python (`server/shield/tests/test_server.py`, stdlib `unittest`, run by `test/run-unit.js` with
`python -X utf8 -B` and by `deploy.sh`):
- hide and restore round trip;
- the exact JSON shapes, and every error code;
- no body text in the log lines (stderr captured);
- a non-loopback host refused without `--container`;
- the start-up hash check;
- the watchdog;
- adversarial 5000-character inputs (long runs of spaces, digits, letters, brackets, "@" and "/") each under 0.5 s.

End to end, on the local test build (n8n running, `npm run shield` running, then `npm run load` at the end). The
existing `npm run e2e` is rules only and never calls the filter, so it is unchanged.
- `node test/e2e.js --shield` on `npm run build -- --test --claude-stub 8091` (then `node scripts/load.js --test`),
  free. The test runs a stub on 8091 that records every request body. It answers 429 with `retry-after: 1` once,
  then a valid triage whose summary repeats the first stand-in it received, plus an invented `[jméno Z]` for one
  lead. Leads with made-up details go through `lead-test` with `{"ai": true}` and through the real form. It checks:
  - **(1) the leak test:** every recorded body, retries included, holds none of the details;
  - (2) each body's `<inquiry>` equals what the service returns for that message;
  - (3) the webhook result's summary has the details back;
  - (4) the stored `poptavky` row and the team e-mail in `odchozi_posta` are restored, and the draft holds no e-mail;
  - (5) the lead with `[jméno Z]` has the flag `filter_leftover`;
  - (6) the receipts have `path: "claude"` and the new prompt version.
- `node test/e2e.js --shield-down` on `--test --claude-stub 8091 --shield-down`: every AI lead is sorted by the
  rules with reason `filter_down`, the receipt has `prompt: ""`, and **the stub received no request at all**.
- The public variant, locally: `node scripts/build.js --public --shield-local`, `node scripts/load.js --public`,
  `node test/public-form.js http://127.0.0.1:5678`. The result page shows the restored summary, and the decision box
  shows `filter_down` when the service is stopped. With AI on and the key set this calls Haiku (billed, a fraction of
  a cent), so the owner's OK comes first. Then plain `--public` again, and `npm run load`.

Not testable here: the container itself, the internal network, the SSRF allowlist and the image pull. Docker is not
installed on this PC. The first real run of those is the deploy's smoke checks (4.9), after the owner's yes.

## 5. Eval with the filter

- Run, with the owner's OK (billed): `npm run shield`; `node scripts/build.js --test --haiku`; `node scripts/load.js
  --test`; `node test/eval/run.js`; `npm run load`. About $0.009 to $0.01: 40 Haiku calls at the measured $0.00022
  each, plus about 120 more input tokens per call for the new paragraph. `--rules-only` stays free.
- `test-result.js` returns `shield: { called, ok, reason, kinds, count }`, with kinds and no values. `run.js`
  records it, and the report gets:
  - a "filter" column per message (the kinds hidden);
  - a line "the filter changed N of 40 messages (ids)";
  - the prompt version;
  - `--compare <earlier eval json>`, which lists per message where Claude's category or priority changed against
    the 5 Nov run and whether the filter touched that message.
- What to expect:
  - **The rules stay exactly 24/40 and 28/40.** They never see the filter, so a different rules number would mean a
    bug.
  - Claude's input changes only for r01, r02, r05, d10 and s06 (the probe), plus the new paragraph for all 40.
  - A change on one of those five can come from the stand-in. A change elsewhere comes from the paragraph or from
    Haiku's own variation, which one run cannot tell apart.
  - d10 (an order number, labelled `vysoka`) was already a priority miss.
  - The table lists what changed and makes no claim beyond it.
  - An optional second run (another $0.01) would show Haiku's own variation (section 9).

## 6. Tonight and later

- **Tonight (local only):** every step of section 8, the server kit included. It ends with `npm test`, `npm run
  validate`, the e2e runs and `npm run load`. Step 8's billed eval run waits for the owner's OK for the cent.
  - The server part is written and checked locally: `server.py` and the vendored filter run under the same Python
    minor version as the image, and compose and `n8n.env` pass validate's static checks.
  - `PUBLIC_SETTINGS.shield` stays false, so the public build and the server behave as now.
- **Needs the owner's yes:**
  - switching the filter on for the public build, together with the notice passage (section 7) and a deploy;
  - the deploy itself (`bash server/deploy.sh <ip>`);
  - any push or public repo;
  - a change to the portfolio case study in WEB FINAL. `src/content/projects/lead-intake.json` describes the old
    flow, and its "Please leave out personal data" line stays true.
- Each step in section 8 leaves `npm test` green, so a stop midway leaves the repo consistent.

## 7. Privacy notice and page texts (draft, not applied)

Applied only after the owner's yes, together with `PUBLIC_SETTINGS.shield: true` and the deploy. In
`server/www/soukromi.html` the Anthropic item under "Komu se údaje předávají / Who receives the data" becomes the
text below, and "Poslední změna / Last changed" becomes the deploy date. Validate will look for "zástupnými značkami"
and "stand-ins" in the page.

> **CS:** <b>Anthropic Ireland, Limited</b> (Irsko), která údaje zpracovává i prostřednictvím Anthropic, PBC v USA:
> služba Claude, která zprávu roztřídí. Dostane jen text zprávy a údaje o firmě z ARES. Před odesláním text projde
> filtrem, který běží na serveru ukázky: osobní údaje, které najde (například jména, e-maily, telefony, čísla účtů a
> adresy), nahradí zástupnými značkami jako [jméno A]. Ve shrnutí, které se vrátí, se značky nahradí zpět původními
> údaji, takže uložený výsledek třídění vypadá jako dosud. Filtr je sada pravidel a seznamů slov, nic neukládá a
> nikam nic neposílá. Všechno ale nenajde, proto zůstává prosba nepsat do zprávy osobní údaje. Když filtr neodpoví,
> k Claude se neodešle nic a zprávu roztřídí pevná pravidla. Předání do USA se řídí dodatkem o zpracování údajů se
> standardními smluvními doložkami EU: <a href="https://www.anthropic.com/legal/data-processing-addendum">anthropic.com/legal/data-processing-addendum</a>.
>
> **EN:** <b>Anthropic Ireland, Limited</b> (Ireland), which also processes the data through Anthropic, PBC in the
> USA: the Claude service, which sorts the message. It receives only the message text and the company data from
> ARES. Before it is sent, the text passes through a filter that runs on the demo server: the personal details it
> finds (for example names, e-mail addresses, phone numbers, account numbers and addresses) are replaced with
> stand-ins such as [name A]. In the summary that comes back, the stand-ins are replaced with the original details
> again, so the stored sorting result looks as before. The filter is a set of rules and word lists; it stores nothing
> and sends nothing anywhere. It does not find everything, so the request not to write personal data in the message
> stays. If the filter does not answer, nothing is sent to Claude and the fixed rules sort the message. The transfer
> to the USA is governed by the data processing addendum with the EU standard contractual clauses:
> <a href="https://www.anthropic.com/legal/data-processing-addendum">anthropic.com/legal/data-processing-addendum</a>.

Optional, same deploy:
- `index.html`, the "Třídění / Sorting" item, second sentence:
  - CS: "Když AI nebo filtr osobních údajů neodpoví nebo je denní limit vyčerpaný, roztřídí zprávu pevná pravidla.
    Osobní údaje, které filtr ve zprávě najde, před odesláním k AI nahradí zástupné značky."
  - EN: "If the AI or the personal-data filter does not answer, or the daily limit is used up, fixed rules sort the
    message. Personal details the filter finds in the message are replaced with stand-ins before it goes to the AI."
- The local build's form text (`build.js`, not public, can change tonight) gets: "Osobní údaje, které v textu
  najdeme, předtím nahradíme zástupnými značkami."
- After any of these pages changes: `node test/lang-switch.mjs --chrome <chrome.exe>`.

## 8. Order of work and effort

| # | Step | Agent hours |
|---|---|---|
| 1 | Vendored copy, `sync-shield.js`, `SOURCE.json`, the hash check in `npm test` | 0.5 |
| 2 | `server.py`, `scripts/shield.js` (and `npm start` starting it too), Python tests, the `run-unit.js` hook | 1.5 |
| 3 | Reason code `filter_down`: receipts.js, receipt.js, overeni-core.js, demo-seal.py, DESIGN-RECEIPTS 4.3, JS and Python tests | 1.0 |
| 4 | `src/logic/shield.js`, the new nodes in `build.js`, the retry fix in `ai-evaluate.js`, `finish.js`, `test-result.js`, `triageSystem()`, settings, `versions.filter`, manifest | 2.0 |
| 5 | `shield-gate.js` in validate, the build flags and their refusals | 1.0 |
| 6 | Node unit tests (shield, plumbing leak test, sandbox retry, claude, build) | 1.0 |
| 7 | `e2e.js --shield` with the stub, `--shield-down`, the public variant tried locally | 1.5 |
| 8 | Eval: the report column, `--compare`, one billed run | 0.5 |
| 9 | Server kit: compose, `n8n.env`, `deploy.sh`, `remote-deploy.sh` smoke checks, server/README | 1.0 |
| 10 | README, CLAUDE.md (below) | 0.75 |
| 11 | Review pass and fixes | 1.0 |
| | **Total** | **about 12 (range 9 to 15)** |

That is well over the 15-minute line: roughly 3 to 5 million tokens processed in the implementing session, most of
them cached re-reads of `build.js`, the README and the tests. Billed API cost: about $0.01 for the eval, plus a
fraction of a cent if the public form is tried with Haiku.

### CLAUDE.md changes (proposed)

- Commands:
  - `npm run shield` runs the personal-data filter on http://127.0.0.1:8077 (server/shield/server.py, system
    `python`). `npm start` starts it with n8n. Without it every AI lead goes to the rules with `filter_down`. Stop
    only a shield you started.
  - `node scripts/sync-shield.js` copies the filter from ../insurer-assistant-demo/assistant; review the diff in
    server/shield/vendor/, then build and load. `--check` only compares (deploy.sh runs it).
  - The eval line: the shield must run; cost about $0.01; the report has a filter column and `--compare`.
  - `--claude-stub <port>` and `--shield-down` (with `--test`) and `node test/e2e.js --shield` / `--shield-down`,
    both free; `--public --shield-local` for a local try of the public variant.
- Rules:
  - Message text never reaches Claude without the filter: every path into the Claude node passes `Skryto?`, and a
    retry reuses the hidden text (validate and sandbox.test.js check both). Any filter failure sorts by the rules.
  - The shield listens on 127.0.0.1 only; on the server it has no published port and sits on an internal network.
    Never widen either.
  - Never edit server/shield/vendor/ by hand: change the filter in the insurer repo, then sync.
  - `PUBLIC_SETTINGS.shield` goes true only with the notice passage in soukromi.html and the owner's yes
    (validate checks the pair).
- n8n gotchas: the server's SSRF protection blocks Docker addresses; `N8N_SSRF_ALLOWED_HOSTNAMES=shield` lets the
  one call through. A disabled IF passes its item to the true output, so the gate nodes must stay enabled.
- Public server rules: the `shield` service is reachable only from the n8n container. remote-deploy.sh checks that
  after every deploy.

### README changes (proposed)

- "What it shows" → AI with guard rails and Data care:
  - before the triage, a local filter (the insurer demo's, vendored) replaces the personal details it finds in the
    message with stand-ins;
  - Claude's summary gets them back afterwards;
  - when the filter fails, the rules sort the lead and nothing goes to Claude;
  - the filter is rules and word lists and misses some details (the insurer's 86.2 % figure, and that this demo's
    messages are not measured).
- The step list: step 4 becomes "Filter, then triage".
- The settings table: `shield` and `shieldUrl`.
- A new section, "Personal-data filter (Filtr osobních údajů)": the service, the API, where it runs, the sync,
  failing closed, the restore, what it cannot do.
- Decision receipts: `filter_down` in the reason list.
- Tests: the new unit, e2e and eval parts.
- Public demo server: the container, the internal network and the SSRF allowlist.
- Layout: `server/shield/`.
- "How it was built" stays as it is.

## 9. Open decisions (recommended default first)

1. **Architecture:** (a) the Python service. The alternatives are (b) the Python Code node and (c) a JavaScript port.
2. **Source of truth:** a vendored copy with `sync-shield.js`, `SOURCE.json` and hash checks. Drift warns in
   `npm test` and fails in `deploy.sh`. Later: a shared package in the insurer repo.
3. **Language:** one Shield per message, from `detectLanguage()` (Czech for Czech and other, English for English).
   The alternative is Czech then English chained: it catches more in mixed messages, works only in that order, and
   needs a label-collision test.
4. **Receipt reason when the filter fails:** a new code `filter_down`, which touches the receipt checker, its Python
   mirror and the verifier copy; old receipts stay valid. The alternative, reusing `other`, would record a prompt
   version for a request that was never sent.
5. **Public build:** `PUBLIC_SETTINGS.shield: false` until the owner's yes, then flip it with the notice passage
   (the Sheets-copy pattern; validate ties page and build). The alternative puts the filter in the public build at
   once and makes only `deploy.sh` refuse until the notice is in.
6. **Restore:** summary and draft in every build, then the usual draft clean-up; a leftover only adds a flag. The
   alternative keeps the stand-ins in the public build's stored summary: less data on the server, and the visitor
   sees what Claude saw.
7. **Eval:** one billed run (about $0.01), after the owner's OK. Optional: a second run (another $0.01) to see
   Haiku's own variation.
8. **Licence:** the vendored filter becomes part of this MIT-licensed repo, which matters if the repo ever goes
   public. Both repos are the owner's own work. Default: fine, noted in `SOURCE.json`; the owner confirms.
9. **Local parity with the server:** SSRF protection stays off locally (turning it on means restarting the owner's
   n8n), and Docker is not installed locally (a large install). Default: neither; the deploy's smoke checks are the
   first container test.

## 10. Not verified in this design

- **Update, 9 Nov evening (phase 1 built, section 0):** run in the local n8n 2.45.7 with the fake Claude, all free:
  `e2e.js --shield` (7 made-up leads: only stand-ins reached the stub, 9 requests 429/400/200x7, retries byte for
  byte, summaries restored by `POLICY`, drafts clean), `e2e.js --shield-down` (the hanging filter: 2 hide tries held
  3002 and 3001 ms, 7.1 s in all; the closed port; 0 requests to the stub), `public-form.js --shield` and
  `--shield-down`, the eval's `--rules-only` on both sets (rules 24/28 of 40 as on 5 Nov) and the probe's `--set pii`.
  Both e2e runs failed only `rules/closed-firm`, because ARES no longer has that firm (404), which is unrelated to
  the filter. Billed eval, the same evening with the owner's OK (Haiku `claude-haiku-5-5`, filter on, prompt
  `afdbb735…`, $0.0147 in all): on the 40 messages Claude scored 40/40 category and 36/40 priority, the same as on
  5 Nov. The filter changed 5 (r01, r02, r05, d10, s06) and failed on none. Claude changed its answer on 2
  messages the filter did not touch (p08 now vysoka, d08 now right), so that is Haiku's own run-to-run variation;
  misses now p08, r08, d07, d10. $0.0095 (about 1256 tokens in and 225 out per call, up from 1065 in, which is the
  filter paragraph). On the 20 messages of the PII set: 20/20 category, 14/20 priority (labels not yet checked by
  the owner); no detail of a kind the restore keeps out appeared in any summary, and no detail in any reply draft;
  $0.0052. Reports in `test/out/eval-report.md` and `eval-pii-report.md`. Still not run: the server container and
  the SSRF allowlist (phase 2), the Linux runners. The points below are the design-time state.
- **Update, 9 Nov late evening (after the gap rules and the filter-down alert):** billed eval again with the owner's
  OK, same model, prompt and vendored filter, workflow `43397f0e…`, $0.0146 in all. On the 40 messages: 40/40
  category and 37/40 priority (36/40 before); the rules did not change. Claude changed its answer only on p08 (back
  to stredni), which the filter does not touch, so that is run-to-run variation; r02, now fully hidden, stayed right.
  On the PII set: 19/20 category (20/20 before), 14/20 priority, and again no kept-out detail in any summary and no
  detail in any draft. The one change is xd01. The new health rule now hides "jdu do nemocnice na operaci srdce",
  which the first run sent to Claude in plain text. Claude, given "V pondělí [zdravotní údaj A]", sorted it as
  poptavka/vysoka instead of dotaz/vysoka; the priority, which sets the reply time, stayed right. Sent five more
  times through the same build's `lead-test` (the owner's OK, $0.0014), xd01 came back dotaz/vysoka every time
  with the clause hidden, so the eval's poptavka was Haiku's run-to-run variation, not the stand-in (1 wrong in 6). The reports' filter version is the vendored filter's hash, so it
  does not show that `server.py`'s own rules changed (the workflow hash does). Runs
  `test/out/eval-2026-11-09T17-50-25-661Z.json` and `eval-pii-2026-11-09T17-51-22-793Z.json`.
- None of the planned code exists, and no test, e2e run or eval has run. The 5-of-40 count and the probe results
  come from calling the insurer filter directly, not through n8n, on its 9 Nov 01:21 state, which was still changing.
- Read from n8n's source, not run:
  - the n8n behaviour (the SSRF allowlist matching, `retryOnFail` with `continueRegularOutput` on the HTTP node, and
    that the HTTP Request node runs in the n8n container and not in the runners);
  - that the Python runner is missing locally.
- The `n8nio/runners` image's Python runner and its sandbox were not checked.
- The python image tag and digest are not chosen yet.
- How Haiku reads the stand-ins and the new paragraph is unmeasured until the eval runs.

## 11. Review, 2026-11-09

An independent agent reviewed this design read-only the same night, before anything was built. How phase 1
handled each point:

| Points | Handled |
|---|---|
| 1, 7, 8, 13, 16 | Built: summary allowlist (narrowed further, section 0), the draft never restored, both languages' label shapes checked, the shape check on every AI answer, spaced and doubled labels accepted, `held` capped at 78. |
| 2 | The insurer repo still has no commits. `SOURCE.json` records the file hashes with `git.commit: null` and a note; `sync-shield.js` refuses untracked or changed files once that repo has commits. Committing it locally stays the owner's call. |
| 3, 4, 6, 14, 15, 20 | Built and tested: guarded node references (`NODE.shield`, a strict `$` in sandbox.test.js), the retry reuses the first request, Unicode word edges, `known=found(…)`, the whole `lang/` set synced, the exact `-I` command line. |
| 5 | The filter runs in a child process that is killed after 2 s, tested with a really slow worker. |
| 9 | `test/eval/messages-pii.json` and the report column are built; the billed run waits for the owner's OK. |
| 10, 24 | The insurer filter was not edited. Order numbers and amounts are decided per kind in `server.py` (`POLICY`, private-number shapes). |
| 11, 12 | Phase 1 only. |
| 17, 22 | Notes for a scan with a private name list and for the server's internal network; nothing to build in phase 1. |
| 18 | Not built: only needed if the demo is shown in a banking context. |
| 19 | `handle_error` and `log_message` are overridden; the log holds no request line, message or detail; a lone surrogate is tested. |
| 21 | `--container` refuses to listen on every interface without `/.dockerenv` or `SHIELD_IN_CONTAINER=1`; the stub binds 127.0.0.1. |
| 23 | Corrected in section 2 (the insurer files are LF). The other facts were already right in this file. |
| 25 | The local form says "Osobní údaje, které v textu najdeme, před odesláním k AI nahradíme zástupnými značkami." |

The review's verdict: the plan holds, but phase 1 alone (local only) is about 11 to 14 agent hours and 6 to 10 million
tokens, and the full plan 18 to 24 hours, so "tonight" was not realistic. The insurer filter settled after
this design was written (review rounds 3 to 5, finished 9 Nov): re-run the probe on the final copy before
building, and quote the insurer figure as "insurer messages, an earlier filter version".

**Blocking**

1. Restoring the summary would bring back secrets and special-category data: a typed password, card,
   birth number, ID document or health detail would land in `poptavky.shrnuti`, the team e-mail in
   `odchozi_posta`, the 07:30 report (src/logic/report.js quotes `shrnuti`; add it to the 4.7 table) and
   the result page. Restore only an allowlist of kinds (name, email, phone, address, reference), keep the
   stand-in for every other kind, and test it with a made-up password, card and health detail.
2. The vendored source has no version history: the insurer repo has no commits. Copy it only once its
   files are committed locally (the owner's call, no push), record the commit or the file hashes in
   SOURCE.json, and make `sync-shield.js` refuse untracked or changed source files.

**Major**

3. The public build would break: shared code naming `$("Výsledek skrytí")` fails with "Referenced node
   doesn't exist" when the node is absent (read in n8n's source, not run). Pass `NODE = { shield }` through
   `nodeCode()` and guard every reference; run sandbox.test.js and test/public-form.js on the public build.
4. The retry must reuse the exact first `anthropicRequest`, dropping only the fallback field and header,
   or it sends another system prompt than the receipt names. Assert it in sandbox.test.js.
5. A watchdog thread cannot interrupt a runaway regex (CPython's `re` holds the GIL). Use
   `signal.setitimer` in the main thread in the container, or hide in a child process killed after 2 s
   (the only option on Windows), and test it with a really slow pattern.
6. `leak_check` with JavaScript `\b` misses values that start or end with a letter such as Š. Use
   `(?<![\p{L}\p{N}])…(?![\p{L}\p{N}])` with the `u` flag and test a value with diacritics at both ends.
7. Never restore `reply_draft`: `cleanDraft()` strips only e-mails, links and "+" phones, so a restored
   account, card, birth number, address or name would stay in a draft the team copies to the customer.
   Replace any stand-in there with a neutral marker and flag `draft_standin_removed`.
8. English stand-ins can turn Czech in the Czech summary (`[name A]` to `[jméno A]`) and then escape both
   restore and `leftover()`. Check against both languages' label shapes and test it with an English lead.
9. The 40-message eval holds almost no personal data. Add a labelled set of 15 to 20 made-up messages
   with names, phones, accounts and health details, run once on the owner's OK (about $0.005).
10. Never edit the insurer filter for this demo's needs (its test split runs once; an edit changes what
    reaches Claude and ElevenLabs there). Handle order numbers and "5000 EUR" by post-processing in
    server.py, and write that rule down.
11. Phase it: phase 1 local only (service, nodes, retry fix, receipts reason, leak tests, eval); phase 2
    (server kit, verifier, `demo-seal.py`, notice) only after the owner's yes to the public switch.
12. Effort as above: 18 to 24 agent hours in all, phase 1 about 11 to 14.

**Minor**

13. Run the stand-in shape check on every AI answer, not only when something was held.
14. Hide with `known=found(text, lang)` so a repeat without its cue is hidden too; an inflected repeat
    ("Novákovy") stays a known gap.
15. Sync and hash the whole `lang/*.toml` set, since every Shield reads all of them.
16. Stand-in shapes have spaces and capitals and double their letters after Z; accept those in
    `checkHidden`, and cap `held` at 78 or fail closed above it.
17. A scan with a private name list would flag a size unit in the vendored `sensitive.py` and one first
    name in the vendored `en.toml`. Fixed in this file (the size limit is written in bytes); allowlist
    `vendor/` with a note if this repo is ever scanned with such a list, and run
    `INSURER_DEMO_PRIVATE_LIST` over `vendor/` too.
18. If the demo is shown in a banking context, add one prompt rule and a `checkTriage` guard first: never
    ask for a PIN, password, card number or code, never promise to block a card or move money, no
    investment advice (the prompt version changes).
19. Logging: override `handle_error` too, test with a lone surrogate, and log only start, stop and errors
    (Docker's json-file logs rotate by size, not after the 7 days the notice states).
20. `-I` removes the script folder from `sys.path`: server.py must add `vendor/` itself; test the exact
    command line.
21. `--container` must also require `/.dockerenv` or an environment marker before binding 0.0.0.0; the
    8091 stub binds 127.0.0.1.
22. The internal network works both ways: the shield container could reach n8n:5678 and the runner
    broker on 5679. Note it in the rule.
23. Facts to correct: the insurer files are LF now; local SSRF protection is off by n8n's default; the
    section 2 signature leaves out `held`; section 4.2 also reads `lang.sensitive.labels`; the eval cost
    was $0.0087, not about $0.02.
24. Order numbers and "5000 EUR" are business data in this demo: decide per kind in server.py and show
    it in the report.
25. Czech copy: write "před odesláním k AI" instead of "předtím nahradíme".
