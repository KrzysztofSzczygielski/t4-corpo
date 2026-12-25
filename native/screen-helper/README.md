# Screen helper

`screen_task` runs this small Windows program. It reads the window in front as a list of controls, asks a small Claude model what to do, and then draws hints on the screen or clicks and types.

`src/Hyperglide.*` is copied from [Hyperglide for Windows](https://github.com/CRYVIE-TV/Hyperglide-for-Windows) 0.18.1 (commit `76c6ba4`, MIT), a port of [Hyperglide](https://github.com/Szewowsky/Hyperglide), which is based on [Glide](https://github.com/kendrekaran/glide). See `LICENSE` and `THIRD_PARTY_NOTICES.md`. Voice, phone, avatar and settings are left out. Changed here: notes keep clear of other labels, drawings can follow their controls, hide and carry a countdown, and a large "button" that holds controls is read as a group.

`src/T4.ScreenHelper` is T4 Corpo's own: one JSON request on standard input, one JSON line back. In `show` it then stays with a small floating panel: when the user clicks the marked control, it asks the model for the next step. The model is not asked in between.

Build it before the desktop app:

    dotnet publish native/screen-helper/src/T4.ScreenHelper -c Release --artifacts-path native/screen-helper/.artifacts -o native/screen-helper/dist
