# vtelex

Vietnamese telex typing for Brave/Chrome as a browser extension, so no system input method (ibus, fcitx) has to run and desktop keybindings stay untouched. It only acts on bare letter keys in text inputs, textareas and rich editors; anything with Ctrl, Alt or Super passes through, except Super+Space and Shift+Super+Space (see Use and Pad).

## Install

Download the latest release into `~/.local/share/vtelex` (on the owner's machines, `./lazarus.sh vtelex` from linux-config does the same):

```sh
tag=$(git ls-remote --tags --refs --sort=-v:refname https://github.com/nqminhuit/friendly-broccoli 'vtelex-v*' | head -n 1 | sed 's|.*/||') &&
curl -fsSL -o /tmp/vtelex.zip "https://github.com/nqminhuit/friendly-broccoli/releases/download/${tag:?no release found}/vtelex.zip" &&
rm -rf ~/.local/share/vtelex && unzip -q /tmp/vtelex.zip -d ~/.local/share/vtelex
```

1. Open `brave://extensions` (or `chrome://extensions`), turn on Developer mode, Load unpacked → `~/.local/share/vtelex`.
2. Reload the tabs that were already open: content scripts only reach pages loaded after the extension.

To upgrade, rerun the download, press the extension's reload button and reload open tabs.

## Release

Bump `version` in `manifest.json` and merge to master: `.github/workflows/vtelex.yml` runs the tests and publishes `vtelex-v<version>` with `vtelex.zip`. Changes that keep the version are tested but not released.

## Use

- Each site remembers its own mode, starting in English: Super+Space (in a page) or the toolbar icon switches the current site between Vietnamese and English, and a `VI`/`EN` label flashes in the page corner. The icon's badge shows the current tab's mode.
- The browser can't bind the Super key for commands, so the page handles Super+Space itself. The toggle command has no default key; bind one at `brave://extensions/shortcuts` if wanted. If an older install still toggles on Alt+Space, clear it there. On Windows the OS takes Win+Space, so bind a key at the shortcuts page or use the icon.
- Telex: `s f r x j` tones, `z` clears the tone, `aa ee oo dd` for â ê ô đ, `w` for ă ơ ư (`uow` → ươ, a lone `w` → ư). After `h`, `kh` or `th`, a `uow` that ends the word gives uơ (`thuowr` → `thuở`) and becomes ươ once another letter follows (`thuowng` → `thương`). Pressing a mark key twice undoes it (`ass` → `as`, `ww` → `w`), and the rest of that word stays as typed, so fixing `mẻ` with another `r` and going on gives `merge`.
- Marks may come anywhere in the word: `tieengs`, `tieesng` and `tiengse` all give `tiếng`.
- Repeating a mark cancels it: `dataa` gives `data`. `data` itself is ambiguous, so the extra `a` escapes the Telex mark.
- Tones use the old placement (`hòa`, `thúy`, `khỏe`). For `hoà`, pass `{ modernTone: true }` to `step` in `content.js`.
- An `o` after a final `oa` or `oe` is a third vowel (`ngoaos` → `ngoáo`, `ngoeof` → `ngoèo`).
- Read-only and disabled fields are left alone.
- A word that stops being a Vietnamese syllable reverts to the keys typed (`with`, `windows`, `google` survive), but many short English words convert (`this` → `thí`, `is` → `í`, `was` → `ứa`), as in Unikey. Switch the site to English for those.

## Pad

A small window to type Vietnamese and copy it, for the URL bar and other apps where vtelex can't type. It always starts in VI (Super+Space flips it inside the pad), and the line under the text shows the current mode.

- Shift+Super+Space inside a page opens it, and Alt+Shift+Space opens it from anywhere in the browser (rebind at `brave://extensions/shortcuts`).
- Enter copies the text and closes the pad, Shift+Enter adds a new line, Esc closes without copying. If copying fails, the pad says so and stays open with the text.
- From any app on KDE: System Settings → Keyboard → Shortcuts → Add New → Command or Script, with the command `brave-browser --app=chrome-extension://<id>/pad.html` bound to Meta+Shift+Space. The ID is on the options page or at `brave://extensions`; it depends on the unpacked path, so it stays the same while loaded from `~/.local/share/vtelex`. Don't add a manifest `key` to pin it, since that changes the ID and wipes the stored settings.

## Shortcuts

In VI mode, a shortcut word followed by Space, Enter or any punctuation turns into its text: `ko?` → `không?`, `Ko` → `Không`, `KO` → `KHÔNG`. Edit the list by right-clicking the toolbar icon → Options, one `shortcut = text` per line; it starts with a few (`ko`, `đc`, `nc`, `trc`, `ntn`, ...). Shortcuts are letters only: Save lists any others (`k8`, `c++`) as ignored. Reset to defaults only fills the box, so press Save to keep them; saved unchanged, the defaults follow later versions. Backspace right after an expansion puts the shortcut back (`không ` → `ko `). Shortcuts match the keys as typed, so one like `as` still works even though telex would turn it into `á`. The list lives in that browser only; copy the box to move it.

Works in plain inputs and textareas and in Lexical (the editor behind Messenger and WhatsApp Web), ProseMirror, Quill, Draft.js and CKEditor 5. It can't work in recent Slate editors, which ignore script-made input events, nor in Google Docs and other canvas editors. Password and email fields are skipped.

## Test

```sh
node --test vtelex/telex.test.js vtelex/macros.test.js
node --test vtelex/e2e.test.mjs  # loads the extension into headless Chrome; skips without Chrome
```
