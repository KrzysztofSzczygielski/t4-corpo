import { describe, expect, it } from "@effect/vitest";

import {
  describeView,
  evidenceFor,
  hasConsequence,
  isPasswordField,
  isSearchField,
  mayVisit,
  pageView,
  parseCommands,
} from "./browserLanguage.ts";

const view = (tree: string, url = "https://shop.test/") => pageView({ url, title: "Shop", tree });

const TREE = `- generic [ref=t3-ab-1-e1] [box=0,0,900,800]:
  - link "Home" [ref=t3-ab-1-e2] [cursor=pointer] [box=0,0,50,20]:
    - /url: /home
  - searchbox "Search" [ref=t3-ab-1-e3] [box=60,0,50,20]
  - text: Price 12 zł
  - button "Kup teraz" [ref=t3-ab-1-e4] [box=0,90,50,20]`;

describe("pageView", () => {
  it("keeps what can be read or used and drops the rest", () => {
    const { lines, elements } = view(TREE);
    expect(lines).toEqual([
      ' e2 link "Home":',
      ' e3 searchbox "Search"',
      " text: Price 12 zł",
      ' e4 button "Kup teraz"',
    ]);
    expect(elements.get("e4")).toEqual({
      role: "button",
      label: "Kup teraz",
      ref: "t3-ab-1-e4",
    });
  });

  it("sends only the changes of the same page", () => {
    const filler = Array.from({ length: 30 }, (_, i) => `- text: line ${i} of the page`).join("\n");
    const before = view(`${TREE}\n${filler}`);
    const after = view(
      `${TREE.replace("12 zł", "10 zł").replace(/\n.*"Home".*\n.*url.*/, "")}\n${filler}`,
    );
    expect(describeView(after, before)).toBe(
      "url: https://shop.test/\ntitle: Shop\n(same page; only changes)\n text: Price 10 zł\ngone: e2",
    );
    expect(describeView(before, before)).toContain("(nothing changed)");
    expect(describeView(view(TREE, "https://shop.test/2"), before)).toContain('e2 link "Home"');
  });
});

describe("parseCommands", () => {
  it("reads commands in order and an answer over several lines", () => {
    expect(
      parseCommands(
        'type e3 "red \\"big\\" shoes" enter\nclick e4\nI will look\ndone First\nSecond',
      ),
    ).toEqual({
      commands: [
        { kind: "type", ref: "e3", text: 'red "big" shoes', enter: true },
        { kind: "click", ref: "e4" },
        { kind: "done", text: "First\nSecond" },
      ],
      unknown: ["I will look"],
    });
  });

  it("reads frame references and unquoted text", () => {
    expect(parseCommands("click f1e12\ntype e3 hello there").commands).toEqual([
      { kind: "click", ref: "f1e12" },
      { kind: "type", ref: "e3", text: "hello there", enter: false },
    ]);
  });
});

describe("limits", () => {
  const button = (label: string, role = "button") => ({ role, label, ref: "r" });

  it.each(["Kup teraz", "Wyślij", "USUŃ", "Delete", "Place order", "Zapłać 20 zł", "Accept all"])(
    "leaves %s to the chat",
    (label) => expect(hasConsequence(button(label))).toBe(true),
  );

  it.each(["Dalej", "Search", "Reject all", "Paypal help", "Kupony", "Sender list"])(
    "may click %s",
    (label) => expect(hasConsequence(button(label))).toBe(false),
  );

  it("tells search and password fields apart from others", () => {
    expect(isSearchField(button("Szukaj w sklepie", "textbox"))).toBe(true);
    expect(isSearchField(button("Komentarz", "textbox"))).toBe(false);
    expect(isPasswordField(button("Hasło", "textbox"))).toBe(true);
  });

  it("quotes the page's lines behind an answer, best first and in page order", () => {
    const page = `Menu\nCastrol 5W30\n${"Regulamin\n".repeat(50)}Suma:  320,00 zł\nKontakt`;
    expect(evidenceFor("Suma koszyka 320,00 zł za Castrol", page)).toBe(
      "Castrol 5W30\nSuma: 320,00 zł",
    );
    expect(evidenceFor("suma", "suma suma\n".repeat(500)).length).toBeLessThanOrEqual(900);
    expect(evidenceFor("nic", page)).toBe("");
  });

  it("opens only the current site and those the task names", () => {
    const at = "https://www.shop.test/a";
    expect(mayVisit("https://shop.test/b", at, "find shoes")).toBe(true);
    expect(mayVisit("https://other.test/", at, "compare with other.test")).toBe(true);
    expect(mayVisit("https://other.test/?q=secret", at, "find shoes")).toBe(false);
    expect(mayVisit("https://er.test/", at, "compare with other.test")).toBe(false);
    expect(mayVisit("https://other.test/", at, "see other.test.evil.com")).toBe(false);
    expect(mayVisit("file:///C:/x", at, "file:///C:/x")).toBe(false);
  });
});
