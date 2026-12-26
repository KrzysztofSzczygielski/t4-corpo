# Bundled spelling dictionary

`en-US-10-1.bdic` is Chromium's unmodified en-US Hunspell dictionary. Its notices are in the
"hunspell dictionaries" section of Electron's `LICENSES.chromium.html`, which ships with the app;
the word lists come from SCOWL, copyright 2000-2018 Kevin Atkinson, described in Chromium's
[README_en_US.txt](https://chromium.googlesource.com/chromium/deps/hunspell_dictionaries/+/refs/heads/main/README_en_US.txt).

The file name carries the version Chromium looks for, so an Electron update may need a new file.
Polish is not here: Windows checks it with its own dictionary.
