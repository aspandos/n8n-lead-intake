# Lead intake on autopilot (n8n)

A small, real business automation for a Czech company: an inquiry form feeds a checked, sorted lead into a
shared sheet, the customer gets a confirmation, the team gets a summary with a reply draft, and every morning
the team gets yesterday's overview. It exists to show, with working files, everyday business
automation work (n8n/Make/Zapier, APIs, AI tools, e-mail, a sheet as a CRM).

## Flow 1: Poptávka (lead intake)

1. **Form** (n8n Form Trigger, Czech): Jméno a příjmení, E-mail, IČO (optional), Zpráva, consent checkbox.
2. **Clean and validate** (Code): trim, e-mail format, IČO = 8 digits with the Czech mod-11 checksum.
3. **ARES** (HTTP Request, `GET https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/{ico}`, no key):
   official name (`obchodniJmeno`), seat (`sidlo.textovaAdresa`), founding date, and `datumZaniku` (company
   closed). 404 = `NENALEZENO`. A wrong or missing IČO never stops the lead; it is flagged.
4. **Triage**: category (poptávka / reklamace / dotaz / spam), priority (vysoká / střední / nízká), one-line
   summary, language, and a reply draft in the customer's language. AI step (provider to be chosen by the owner:
   Claude API or a local model via Ollama) with a rule-based fallback in a Code node, so the flow still runs with no
   AI key and when the AI call fails.
5. **Route**: spam is stored but gets no e-mails.
6. **Sheet** (Google Sheets, append): received at, name, e-mail, IČO, firm, seat, ARES status, category, priority,
   summary, status `nová`.
7. **E-mails** (Gmail): a fixed Czech/English confirmation to the customer (never the AI draft), and a team
   notification with the summary, ARES data and the AI reply draft to review.
8. **Errors**: an error workflow e-mails the team the failed execution's link.

## Flow 2: Ranní přehled (morning report)

Schedule trigger, 07:30 Europe/Prague: read the sheet, keep the last 24 hours, count by category and priority,
list the high-priority leads, e-mail the team. Nothing new: a short "no new leads" line.

## Testing

- The logic (validation, ARES, triage, routing, templates) is testable without any accounts: a test entry point
  runs the same steps on sample leads and returns the result as JSON. `test/leads.json` holds the cases (valid
  firm, invalid checksum, unknown IČO, closed firm, no IČO, spam, complaint, English inquiry, empty message).
- Sheets and Gmail need the owner's Google account (a separate demo account is best). The owner connects it in
  n8n; Claude never types passwords or keys.

## Rules

- Exported workflows hold no secrets: credentials stay in the local n8n (`.n8n/`, git-ignored) and the exports
  carry only credential names.
- n8n runs locally with `N8N_USER_FOLDER=./.n8n`, pinned to n8n 2.45.7 (Sustainable Use License: fine for this
  personal, non-commercial demo).
- AI coding agents build the workflows and scripts under the owner's direction; the README says so.
