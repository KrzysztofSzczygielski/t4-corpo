import { expect, it } from "vite-plus/test";
import { continueSentence, startSentence } from "./speechPlace.ts";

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

it.each([
  ["żeby było szybciej", "pl", "Żeby było szybciej"],
  ["a potem", undefined, "A potem"],
  ["¿qué hora es?", "es", "¿Qué hora es?"],
  ["istanbul", "tr-TR", "İstanbul"],
  ["Ale", "pl", "Ale"],
  ["iPhone Marka", "pl", "iPhone Marka"],
  ["mp3 z nagraniem", "pl", "mp3 z nagraniem"],
  ["გამარჯობა", "ka", "გამარჯობა"],
  ["", "pl", ""],
])("starts a sentence with %s (%s) as %s", (text, language, expected) => {
  expect(startSentence(text, language)).toBe(expected);
});
