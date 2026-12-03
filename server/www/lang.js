// The language switch of the demo's own pages (server/www: /, /overeni, /soukromi and the two error pages).
// Every text stands in the page twice, marked lang="cs" and lang="en". This script picks one language and sets it
// as <html data-lang>; each page's CSS then hides the other one. Without the script (JavaScript off, or a page
// shown somewhere it cannot run) there is no data-lang, so the page shows both languages and no switch, as before.
// The language: ?lang=cs or ?lang=en in the address, otherwise the browser's first language (cs or sk: Czech,
// anything else: English). Nothing is stored in the browser: links to the site's other pages carry ?lang= instead, and
// a click on the switch puts ?lang= into the address (only on the site's own pages: the two error pages are also shown
// at the n8n form's addresses, which stay as they are). Loaded in <head> without defer, so the page is never drawn in both languages first. No HTML is ever written as a
// string (the pages require Trusted Types).
//
// Conventions for the pages:
// - <nav class="lang-switch"> holds two links, <a href="?lang=cs" hreflang="cs"> and <a href="?lang=en" hreflang="en">;
//   the active one gets aria-current="true". The CSS shows the switch only when data-lang is set.
// - <html data-title-cs="..." data-title-en="..."> gives the page title in each language.
// - An attribute with words in it (aria-label, title, placeholder) holds the Czech text, and data-en-<name> the
//   English one; this script swaps them, also in elements added later (the verify page renders most of its text).
// - data-lang-keep on an element marked lang="..." keeps it in both languages (an English sample message, say).
(() => {
  "use strict";
  const root = document.documentElement;
  const LANGS = ["cs", "en"];
  const ATTRS = ["aria-label", "title", "placeholder"];
  // The site's own pages: "/", "/soukromi" and "/overeni", with or without a query and a fragment. Every other link
  // (the n8n form, the portfolio, the Google Sheets files) stays as it is.
  const OWN = /^\/(?:soukromi|overeni)?(?:[?#]|$)/;

  const fromAddress = () => {
    const asked = new URLSearchParams(location.search).get("lang");
    return LANGS.includes(asked) ? asked : null;
  };
  const fromBrowser = () => {
    const first = (navigator.languages && navigator.languages[0]) || navigator.language || "";
    return /^(cs|sk)(-|$)/i.test(first) ? "cs" : "en";
  };
  let lang = fromAddress() || fromBrowser();

  // An address of this site with ?lang=<to>, as a path (never another origin). Resolved against the full current
  // address, so an odd one (//, an opaque origin) cannot throw or turn a path into a host.
  const withLang = (href, to = lang) => {
    try {
      const url = new URL(href, location.href);
      url.searchParams.set("lang", to);
      return url.pathname + url.search + url.hash;
    } catch {
      return href;
    }
  };
  const ownPage = () => OWN.test(location.pathname);
  const here = () => location.pathname + location.search + location.hash;

  function localise(el) {
    if (el.matches("a[href]") && !el.closest(".lang-switch") && OWN.test(el.getAttribute("href"))) {
      el.setAttribute("href", withLang(el.getAttribute("href")));
    }
    for (const name of ATTRS) {
      const english = el.getAttribute(`data-en-${name}`);
      if (english === null) continue;
      if (!el.hasAttribute(`data-cs-${name}`)) el.setAttribute(`data-cs-${name}`, el.getAttribute(name) ?? "");
      el.setAttribute(name, lang === "en" ? english : el.getAttribute(`data-cs-${name}`));
    }
  }
  const SELECTOR = `a[href], ${ATTRS.map((name) => `[data-en-${name}]`).join(", ")}`;
  const localiseTree = (node) => {
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if (node.matches(SELECTOR)) localise(node);
    for (const el of node.querySelectorAll(SELECTOR)) localise(el);
  };

  function apply() {
    root.dataset.lang = lang;
    root.lang = lang;
    const title = root.getAttribute(`data-title-${lang}`);
    if (title) document.title = title;
    if (!document.body) return;
    localiseTree(document.body);
    switchLinks();
  }
  // Each switch link points at this very address in its language, so a link opened in a new tab keeps the rest of
  // the address (a #u- receipt, say). On an n8n address it is the address itself, unchanged.
  function switchLinks() {
    for (const a of document.querySelectorAll(".lang-switch a[hreflang]")) {
      a.setAttribute("aria-current", a.hreflang === lang ? "true" : "false");
      if (LANGS.includes(a.hreflang)) a.setAttribute("href", ownPage() ? withLang(here(), a.hreflang) : here());
    }
  }

  apply();
  document.addEventListener("DOMContentLoaded", () => {
    apply();
    // The verify page renders its text after loading its data: localise what it adds.
    new MutationObserver((changes) => {
      for (const change of changes) for (const node of change.addedNodes) localiseTree(node);
    }).observe(document.body, { childList: true, subtree: true });
    window.addEventListener("hashchange", switchLinks);
    document.addEventListener("click", (event) => {
      const a = event.target instanceof Element ? event.target.closest(".lang-switch a[hreflang]") : null;
      if (!a || !LANGS.includes(a.hreflang) || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (a.hreflang === lang) return;
      lang = a.hreflang;
      if (ownPage()) history.replaceState(history.state, "", withLang(here()));
      apply();
    });
  });
})();
