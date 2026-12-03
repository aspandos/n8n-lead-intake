// @uses ../logic/visitor.js
// Code node "Text pro návštěvníka" (public demo build only): the title and message of the completion page. A lead
// that failed validation never reaches "Dokonči", so its errors come from "Připrav poptávku". A stored lead also has
// its receipt row from "Zapiš účtenku" (with the number and time n8n gave it), shown in the decision box.
const result = $("Dokonči").isExecuted ? $("Dokonči").first().json : $("Připrav poptávku").first().json;
const receipt = $("Zapiš účtenku").isExecuted ? $("Zapiš účtenku").first().json : null;
return [{ json: visitorPage(result, receipt) }];
