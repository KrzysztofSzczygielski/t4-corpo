import { expect, it } from "vite-plus/test";
import { continueSentence } from "./speechPlace.ts";

it.each([
  ["Jutro rano.", false, "pl", "jutro rano."],
  ["Tomasza.", true, "pl", "Tomasza."],
  ["W Krakowie.", undefined, "pl", "w Krakowie."],
  ["Łódź", undefined, undefined, "łódź"],
  ["PKP jedzie", false, "pl", "PKP jedzie"],
  ["GitHub", false, "pl", "GitHub"],
  ["I think so", undefined, "en", "I think so"],
  ["Haus", undefined, "de-DE", "Haus"],
  ["Gehen", false, "de", "gehen"],
  ["42 palety", undefined, "pl", "42 palety"],
  ["", undefined, "pl", ""],
])("goes on with %s (a name: %s, %s) as %s", (text, startsWithName, language, expected) => {
  expect(continueSentence(text, startsWithName, language)).toBe(expected);
});
