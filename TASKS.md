# Tasks

*The dev (Topher) drops notes in here about change requests, questions, things to look into, bugs, etc. and will periodically instruct Claude to go through and process these items.*

---

- Bug: If you have a bullet list and you click and drag to highlight a bunch of the items in it and select them, and then you click in the toolbar on the tasks button, it only converts the first item in the list to a task, whereas if you press Command Enter, all of the items are converted to tasks. So the hotkey works properly, but the toolbar button doesn't. I don't know why that would happen.

### Wishlist / maybe

- I think I want to make the git support more generalizable.
  - It should have full support for listing/viewing dirty files and browsing commit history even if it's read-only.
  - There should probably be a setting for "let MDE commit checkpoints for this folder", so it doesn't need to check for branches etc every single time the app loads, if that setting is enabled it effectively "remembers" MDE's assessment that it can safely commit here.
  - The file explorer sidebar should color files according to their git dirty status, same as VS Code.
